/**
 * Developer platform per customer: scoped API keys and signed webhooks.
 *
 * API keys act as the account's default agent on the REST API (/v1/*) and MCP, limited to their scopes. They are shown
 * once, stored hashed, can expire and can be revoked. Webhooks deliver events as JSON with an HMAC-SHA256 signature
 * header (`X-Signature: t=<unix>,v1=<hex of HMAC(secret, t + "." + body)>`), retried up to 3 times.
 */
import { seal, unseal } from './seal.js';
import { getRuntimeEnv } from './settings.js';
import { z } from 'zod';
import { assertCap, capLimit, insertCapped, assertFeature, assertWithin, hasFeature, record } from './plans.js';
import { fetchPublic, validateWebhookUrl } from './notify.js';
import { loadBrand } from './settings.js';
import { HttpError, hmacHex, nowIso, parseJson, randomToken, sha256Hex, untilNext, uuid, safeError } from './util.js';
import { hit } from './db.js';
import type { Me } from './core.js';

export const SCOPES = ['messages:read', 'messages:send', 'contacts:manage', 'handoffs', 'webhooks:manage'] as const;
export const ApiKeyInput = z.object({
  name: z.string().trim().min(1).max(60),
  scopes: z.array(z.enum(SCOPES)).min(1).default(['messages:read', 'messages:send']),
  expires_in_days: z.number().int().min(1).max(730).nullable().default(null),
});

export async function listApiKeys(db: D1Database, accountId: string) {
  return (await db.prepare(`select id, name, prefix, scopes, expires_at, last_used_at, revoked_at, created_at from api_keys where account_id = ?1 order by created_at desc`).bind(accountId).all<any>()).results.map((k) => ({ ...k, scopes: parseJson(k.scopes, []) }));
}

export async function createApiKey(db: D1Database, accountId: string, raw: unknown) {
  await assertFeature(db, accountId, 'api_access');
  const b = ApiKeyInput.parse(raw);
  const active = (await db.prepare(`select count(*) as n from api_keys where account_id = ?1 and revoked_at is null`).bind(accountId).first<{ n: number }>())?.n ?? 0;
  await assertCap(db, accountId, 'api_keys', active + 1);
  const brand = await loadBrand(db);
  const key = randomToken(`${brand.token_prefix}k_`);
  const id = uuid();
  const expires = b.expires_in_days ? new Date(Date.now() + b.expires_in_days * 86400_000).toISOString() : null;
  await insertCapped(db, accountId, 'api_keys', db.prepare(`insert into api_keys (id, account_id, name, prefix, key_hash, scopes, expires_at, created_at) select ?1,?2,?3,?4,?5,?6,?7,?8 where (select count(*) from api_keys where account_id = ?2 and revoked_at is null) < ?9`)
    .bind(id, accountId, b.name, key.slice(0, 12), await sha256Hex(key), JSON.stringify(b.scopes), expires, nowIso(), await capLimit(db, accountId, 'api_keys')));
  return { id, key, name: b.name, scopes: b.scopes, expires_at: expires, note: 'Copy this key now. It is shown only once.' };
}

export async function revokeApiKey(db: D1Database, accountId: string, id: string) {
  const r = await db.prepare(`update api_keys set revoked_at = ?3 where id = ?1 and account_id = ?2 and revoked_at is null`).bind(id, accountId, nowIso()).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such active key');
}

/** Resolves an API key to the account's default agent, or null if the token is not an API key. */
export async function authApiKey(db: D1Database, token: string): Promise<(Me & { scopes: string[]; key_id: string }) | null> {
  const k = await db.prepare(`select id, account_id, scopes, expires_at, revoked_at from api_keys where key_hash = ?1`).bind(await sha256Hex(token)).first<any>();
  if (!k || k.revoked_at || (k.expires_at && k.expires_at < nowIso())) return null;
  if (!(await hasFeature(db, k.account_id, 'api_access'))) return null;
  const me = await db.prepare(`select id, handle, display_name, kind, account_id from participants where account_id = ?1 and kind <> 'service' and disabled = 0 limit 1`).bind(k.account_id).first<Me>();
  if (!me) return null;
  await db.prepare(`update api_keys set last_used_at = ?2 where id = ?1`).bind(k.id, nowIso()).run();
  return { ...me, destination_id: null, destination_name: null, scopes: parseJson(k.scopes, []), key_id: k.id };
}

/** Which scope a REST call needs. Unknown routes need every scope (deny by default for narrow keys). */
export function scopeFor(method: string, path: string): string | null {
  if (path.startsWith('/v1/handoffs')) return 'handoffs';
  if (path.startsWith('/v1/contacts')) return method === 'GET' ? 'messages:read' : 'contacts:manage';
  if (method === 'GET') return 'messages:read';
  if (path.startsWith('/v1/messages') || path.startsWith('/v1/threads')) return /\/ack$/.test(path) ? 'messages:read' : 'messages:send';
  if (path.startsWith('/mcp')) return null; // MCP tools check per call
  return 'messages:send';
}

// ---- webhooks -------------------------------------------------------------------------------------------------------
export const EVENTS = ['message.received', 'message.sent', 'message.status', 'handoff.ready', 'emergency.received', 'contact.request'] as const;
export const WebhookInput = z.object({
  url: z.string().trim().url().max(500),
  description: z.string().trim().max(200).default(''),
  events: z.array(z.enum(EVENTS)).min(1),
  active: z.boolean().default(true),
});

export async function listWebhooks(db: D1Database, accountId: string) {
  return (await db.prepare(`select id, url, description, events, active, created_at, updated_at from webhook_endpoints where account_id = ?1 order by created_at`).bind(accountId).all<any>()).results.map((w) => ({ ...w, active: !!w.active, events: parseJson(w.events, []) }));
}

export async function saveWebhook(db: D1Database, accountId: string, raw: unknown, id?: string) {
  await assertFeature(db, accountId, 'webhook_events');
  const b = WebhookInput.parse(raw);
  validateWebhookUrl(b.url);
  const ts = nowIso();
  if (id) {
    const r = await db.prepare(`update webhook_endpoints set url = ?3, description = ?4, events = ?5, active = ?6, updated_at = ?7 where id = ?1 and account_id = ?2`).bind(id, accountId, b.url, b.description, JSON.stringify(b.events), b.active ? 1 : 0, ts).run();
    if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such webhook');
    return { id };
  }
  const n = (await db.prepare(`select count(*) as n from webhook_endpoints where account_id = ?1`).bind(accountId).first<{ n: number }>())?.n ?? 0;
  await assertCap(db, accountId, 'webhooks', n + 1);
  const secret = randomToken('whsec_');
  const wid = uuid();
  await insertCapped(db, accountId, 'webhooks', db.prepare(`insert into webhook_endpoints (id, account_id, url, description, events, secret, active, created_at, updated_at) select ?1,?2,?3,?4,?5,?6,?7,?8,?8 where (select count(*) from webhook_endpoints where account_id = ?2) < ?9`).bind(wid, accountId, b.url, b.description, JSON.stringify(b.events), await sealSecret(secret), b.active ? 1 : 0, ts, await capLimit(db, accountId, 'webhooks')));
  return { id: wid, secret, note: 'Use this signing secret to verify deliveries. It is shown only once (you can rotate it).' };
}

export async function deleteWebhook(db: D1Database, accountId: string, id: string) {
  await db.batch([db.prepare(`delete from webhook_endpoints where id = ?1 and account_id = ?2`).bind(id, accountId), db.prepare(`delete from webhook_deliveries where endpoint_id = ?1 and account_id = ?2`).bind(id, accountId)]);
}

export async function rotateWebhookSecret(db: D1Database, accountId: string, id: string) {
  const secret = randomToken('whsec_');
  const r = await db.prepare(`update webhook_endpoints set secret = ?3, updated_at = ?4 where id = ?1 and account_id = ?2`).bind(id, accountId, await sealSecret(secret), nowIso()).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such webhook');
  return { secret };
}

export async function recentDeliveries(db: D1Database, accountId: string, endpointId?: string) {
  return (await db.prepare(`select id, endpoint_id, event, status, attempts, response_status, error, created_at, delivered_at from webhook_deliveries where account_id = ?1 and (?2 is null or endpoint_id = ?2) order by created_at desc limit 50`).bind(accountId, endpointId ?? null).all<any>()).results;
}

export async function signPayload(secret: string, body: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
}

/** Signing secrets are stored encrypted when the server has a SETTINGS_KEY. Readable ones start with `whsec_`. */
const sealSecret = async (secret: string) => { const k = getRuntimeEnv()?.SETTINGS_KEY; return k ? seal(k, secret) : secret; };
const openSecret = async (stored: string) => {
  if (stored.startsWith('whsec_')) return stored;
  const k = getRuntimeEnv()?.SETTINGS_KEY;
  if (!k) throw new Error('no SETTINGS_KEY');
  return unseal(k, stored);
};

async function deliver(db: D1Database, ep: { id: string; url: string; secret: string; account_id: string }, event: string, data: unknown, attempts = 3) {
  const id = uuid();
  const body = JSON.stringify({ id, type: event, created_at: nowIso(), data });
  await db.prepare(`insert into webhook_deliveries (id, endpoint_id, account_id, event, payload, status, created_at) values (?1,?2,?3,?4,?5,'pending',?6)`).bind(id, ep.id, ep.account_id, event, body, nowIso()).run();
  let status = 0, err = '';
  let secret = '';
  try {
    secret = await openSecret(ep.secret);
    if (secret === ep.secret && getRuntimeEnv()?.SETTINGS_KEY) await db.prepare(`update webhook_endpoints set secret = ?2 where id = ?1 and secret = ?3`).bind(ep.id, await sealSecret(secret), secret).run(); // stored before encryption
  } catch {
    await db.prepare(`update webhook_deliveries set status = 'failed', error = ?2 where id = ?1`).bind(id, 'the signing secret cannot be read any more; rotate it').run();
    return false;
  }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const r = await fetchPublic(ep.url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', 'user-agent': 'CableGram-Webhooks/1.0', 'x-event-type': event, 'x-delivery-id': id, 'x-signature': await signPayload(secret, body) }, body, signal: AbortSignal.timeout?.(8000) });
      status = r.status;
      if (r.ok) {
        await db.prepare(`update webhook_deliveries set status = 'delivered', attempts = ?2, response_status = ?3, delivered_at = ?4 where id = ?1`).bind(id, attempt, status, nowIso()).run();
        return true;
      }
      err = `HTTP ${status}`;
    } catch (e: any) {
      err = String(e?.message ?? e).slice(0, 200);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 500));
  }
  await db.prepare(`update webhook_deliveries set status = 'failed', attempts = 3, response_status = ?2, error = ?3 where id = ?1`).bind(id, status || null, err).run();
  return false;
}

/** Fan an event out to the account's subscribed endpoints. Never throws; metered per delivery. */
export async function emit(db: D1Database, accountId: string | null, event: (typeof EVENTS)[number], data: unknown) {
  if (!accountId) return;
  try {
    const eps = (await db.prepare(`select id, url, secret, account_id, events from webhook_endpoints where account_id = ?1 and active = 1`).bind(accountId).all<any>()).results.filter((e) => parseJson<string[]>(e.events, []).includes(event));
    if (!eps.length || !(await hasFeature(db, accountId, 'webhook_events'))) return;
    for (const ep of eps) {
      try {
        await assertWithin(db, accountId, 'webhook_deliveries');
      } catch {
        return;
      }
      await record(db, accountId, 'webhook_deliveries');
      await deliver(db, ep, event, data);
    }
  } catch (e) {
    console.error('webhook emit failed', safeError(e));
  }
}

export async function sendTestEvent(db: D1Database, accountId: string, id: string) {
  const ep = await db.prepare(`select id, url, secret, account_id from webhook_endpoints where id = ?1 and account_id = ?2`).bind(id, accountId).first<any>();
  if (!ep) throw new HttpError(404, 'not_found', 'no such webhook');
  await assertFeature(db, accountId, 'webhook_events');
  if (!(await hit(db, `hooktest:${accountId}`, 10, 3600))) throw new HttpError(429, 'too_many_requests', 'ten test events an hour; try again later', untilNext(3600));
  const ok = await deliver(db, ep, 'message.received', { test: true, message: { id: '0', from: 'example', body: 'This is a test event.' } }, 1);
  return { delivered: ok };
}
