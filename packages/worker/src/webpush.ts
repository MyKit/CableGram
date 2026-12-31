/**
 * Notifications straight to a browser or the installed app: Web Push (RFC 8030) with VAPID (RFC 8292) and an encrypted
 * payload (RFC 8291). No third-party service and no app to install. The key pair is made by the server on first use; the
 * private half is stored encrypted with SETTINGS_KEY. As with every alert, the text never contains what people wrote.
 */
import { z } from 'zod';
import type { Env } from './env.js';
import { getRuntimeEnv, readSetting, saveSetting } from './settings.js';
import { seal, unseal } from './seal.js';
import { HttpError, b64url, nowIso, safeError, sha256Hex } from './util.js';

const MAX_DEVICES = 10;
const enc = new TextEncoder();
type Bytes = Uint8Array<ArrayBuffer>;
const unb64 = (s: string): Bytes => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const join = (...parts: Uint8Array[]): Bytes => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };

/** The browsers' own push services. Anything else is refused, so a subscription cannot make the server call other addresses. */
const SERVICES = [/^fcm\.googleapis\.com$/, /^(.+\.)?push\.services\.mozilla\.com$/, /^(.+\.)?push\.apple\.com$/, /^(.+\.)?notify\.windows\.com$/];
export function isPushService(raw: string) { try { const u = new URL(raw); return u.protocol === 'https:' && !u.port && !u.username && SERVICES.some((re) => re.test(u.hostname)); } catch { return false; } }

export const Subscription = z.object({
  endpoint: z.string().max(1000).refine(isPushService, 'this browser\'s notification service is not supported'),
  keys: z.object({ p256dh: z.string().regex(/^[\w-]{87}=?$/), auth: z.string().regex(/^[\w-]{22}(==)?$/) }),
  device: z.string().trim().max(60).default(''),
});

// ---- the server's key pair ------------------------------------------------------------------------------------------------
interface Vapid { pub: string; key: JsonWebKey }
let known: { db: object; v: Vapid } | null = null;
export async function vapid(db: D1Database, env: Partial<Env> = getRuntimeEnv() ?? {}): Promise<Vapid> {
  const at = (db as any).__base ?? db;
  if (known?.db === at) return known!.v;
  let s = (await readSetting(db, 'vapid')) as { pub: string; key: string; sealed: boolean } | null;
  if (!s) {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const jwk = JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey)), pub = b64url(new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer));
    await saveSetting(db, 'vapid', { pub, sealed: !!env.SETTINGS_KEY, key: env.SETTINGS_KEY ? await seal(env.SETTINGS_KEY, jwk) : jwk }, true);
    s = (await readSetting(db, 'vapid', true)) as typeof s; // another request may have been first
  }
  if (s!.sealed && !env.SETTINGS_KEY) throw new Error('no SETTINGS_KEY');
  known = { db: at, v: { pub: s!.pub, key: JSON.parse(s!.sealed ? await unseal(env.SETTINGS_KEY!, s!.key) : s!.key) } };
  return known.v;
}
export async function authorization(v: Vapid, endpoint: string, subject: string) {
  const part = (o: object) => b64url(enc.encode(JSON.stringify(o)));
  const head = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: v.key.x, y: v.key.y, d: v.key.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return `vapid t=${head}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head))))}, k=${v.pub}`;
}

// ---- encryption (aes128gcm, one record) -------------------------------------------------------------------------------------
async function hkdf(secret: Bytes, salt: Bytes, info: Bytes, bytes: number) {
  const k = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}
/** `given` fixes the random parts, for the test vector of the standard. */
export async function encrypt(text: string, keys: { p256dh: string; auth: string }, given?: { salt: Bytes; pair: CryptoKeyPair }): Promise<Bytes> {
  const ua = unb64(keys.p256dh), auth = unb64(keys.auth), salt = given?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const pair = given?.pair ?? ((await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair);
  const mine = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const theirs = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs } as any, pair.privateKey, 256));
  const ikm = await hkdf(shared, auth, join(enc.encode('WebPush: info\0'), ua, mine), 32);
  const cek = await hkdf(ikm, salt, enc.encode('Content-Encoding: aes128gcm\0') as Bytes, 16), nonce = await hkdf(ikm, salt, enc.encode('Content-Encoding: nonce\0') as Bytes, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, join(enc.encode(text), new Uint8Array([2]))));
  return join(salt, new Uint8Array([0, 0, 16, 0, mine.length]), mine, data);
}

// ---- devices ------------------------------------------------------------------------------------------------------------------
export async function addDevice(db: D1Database, accountId: string, raw: unknown) {
  const s = Subscription.parse(raw), id = await sha256Hex(s.endpoint), ts = nowIso();
  try { await encrypt('', s.keys); } catch { throw new HttpError(422, 'invalid_subscription', 'the browser gave an unusable key; turn notifications off and on again'); }
  // A browser belongs to whoever signed in to it last. Its keys prove that it is the same browser.
  const r = await db.prepare(`insert into push_subscriptions (id, account_id, endpoint, p256dh, auth, device, created_at) values (?1,?2,?3,?4,?5,?6,?7) on conflict (id) do update set account_id = excluded.account_id, p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device, failures = 0 where push_subscriptions.account_id = excluded.account_id or (push_subscriptions.p256dh = excluded.p256dh and push_subscriptions.auth = excluded.auth)`).bind(id, accountId, s.endpoint, s.keys.p256dh, s.keys.auth, s.device, ts).run();
  if (!r.meta.changes) throw new HttpError(409, 'device_in_use', 'turn notifications off in this browser and on again'); // same address, other keys: not this browser
  await db.prepare(`delete from push_subscriptions where account_id = ?1 and id not in (select id from push_subscriptions where account_id = ?1 order by coalesce(last_ok_at, created_at) desc, created_at desc limit ${MAX_DEVICES})`).bind(accountId).run();
  return { id };
}
export const listDevices = async (db: D1Database, accountId: string) => (await db.prepare(`select id, device, created_at, last_ok_at from push_subscriptions where account_id = ?1 order by created_at desc`).bind(accountId).all<{ id: string; device: string; created_at: string; last_ok_at: string | null }>()).results;
export const removeDevice = (db: D1Database, accountId: string, id: string) => db.prepare(`delete from push_subscriptions where account_id = ?1 and id = ?2`).bind(accountId, id).run();

export interface Alert { title: string; body: string; path?: string; tag?: string; urgent?: boolean; /** A connection request that can be decided from the notification. */ request?: string; from?: string }
/** Sends to every device of the account and forgets devices that are gone. Returns how many accepted it. Never throws. */
export async function pushToDevices(db: D1Database, accountId: string, a: Alert): Promise<{ devices: number; sent: number }> {
  const rows = (await db.prepare(`select id, endpoint, p256dh, auth from push_subscriptions where account_id = ?1 limit ${MAX_DEVICES}`).bind(accountId).all<{ id: string; endpoint: string; p256dh: string; auth: string }>()).results;
  if (!rows.length) return { devices: 0, sent: 0 };
  let sent = 0;
  try {
    const env = getRuntimeEnv() ?? {}, v = await vapid(db, env), subject = env.SUPPORT_EMAIL ? `mailto:${env.SUPPORT_EMAIL}` : env.PUBLIC_URL || 'https://cablegram.in';
    const text = JSON.stringify({ title: a.title, body: a.body, path: a.path ?? '/app#/chats', tag: a.tag, request: a.request, from: a.from });
    await Promise.all(rows.map(async (r) => {
      try {
        const res = await fetch(r.endpoint, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(6000), headers: { authorization: await authorization(v, r.endpoint, subject), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: a.urgent ? 'high' : 'normal' }, body: await encrypt(text, { p256dh: r.p256dh, auth: r.auth }) });
        if (res.ok) { sent++; await db.prepare(`update push_subscriptions set last_ok_at = ?2, failures = 0 where id = ?1`).bind(r.id, nowIso()).run(); }
        else if (res.status === 404 || res.status === 410) await db.prepare(`delete from push_subscriptions where id = ?1`).bind(r.id).run(); // the person removed it in the browser
        else { console.error('web push refused', new URL(r.endpoint).hostname, res.status); await db.prepare(`update push_subscriptions set failures = failures + 1 where id = ?1`).bind(r.id).run(); }
      } catch (e) { console.error('web push failed', safeError(e)); }
    }));
  } catch (e) { console.error('web push failed', safeError(e)); }
  return { devices: rows.length, sent };
}
