/**
 * Sign in with Google and GitHub (OAuth 2.0 authorization code with PKCE; free at both).
 *
 * A provider only ever proves an identity. Who that is here is decided in this order:
 *   1. the identity is already connected to an account: sign in;
 *   2. an account with the same email exists, and that account has confirmed the email: connect it and sign in;
 *   3. an account with the same email exists but never confirmed it: ask for its password first. Whoever registered an
 *      address without confirming it may not be its owner, and joining the two would let one person into the other's account;
 *   4. nobody has the email: ask for a username and consent, then create the account.
 * Emails the provider has not confirmed itself are refused.
 */
import { fromOurPages } from './legacy.js';
import { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Env, Vars } from './env.js';
import { safeBaseUrl } from './env.js';
import { clientIp, sessionCookie, type AppCtx } from './auth.js';
import { hit } from './db.js';
import { logActivity } from './core.js';
import { notifyAccount } from './notify.js';
import { guardianHolds } from './guardian.js';
import { HttpError, b64url, nowIso, parseJson, randomToken, safeEqual, sha256Hex, untilNext } from './util.js';

export const PROVIDERS = ['google', 'github'] as const;
export type Provider = (typeof PROVIDERS)[number];
const LABEL: Record<Provider, string> = { google: 'Google', github: 'GitHub' };
const PENDING_MINUTES = 20;

const keys = (env: Partial<Env>, p: Provider) => (p === 'google' ? { id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET } : { id: env.GITHUB_CLIENT_ID, secret: env.GITHUB_CLIENT_SECRET });
export const socialProviders = (env: Partial<Env>): Provider[] => PROVIDERS.filter((p) => keys(env, p).id && keys(env, p).secret);
export const callbackUrl = (base: string, p: Provider) => `${base}/auth/${p}/callback`;
const provider = (env: Partial<Env>, raw: string): Provider => { const p = socialProviders(env).find((x) => x === raw); if (!p) throw new HttpError(404, 'not_found', 'this sign-in method is not available'); return p; };

interface Identity { subject: string; email: string; name: string }
interface Flow { p: Provider; state: string; verifier: string; /** Only a hint for where to go back to. What counts is the note in the database. */ link?: boolean; next?: string; plan?: string; ref?: string }

const s256 = async (v: string) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))));
/** The flow lives in a short-lived cookie of this browser, so an answer started elsewhere is refused. */
const flowCookie = (c: AppCtx) => { const { secure } = sessionCookie(c); return { name: secure ? '__Host-app_social' : 'app_social', secure }; };

/** Not the shape of a token hash, so it can never be used to finish a sign-up. */
const linkNote = async (state: string) => `link:${await sha256Hex(state)}`;

async function begin(c: AppCtx, p: Provider, extra: Pick<Flow, 'next' | 'plan' | 'ref'>, linkTo?: string): Promise<string> {
  const flow: Flow = { p, state: randomToken('st_'), verifier: randomToken('cv_'), ...extra, ...(linkTo ? { link: true } : {}) };
  // Written down here and not in the cookie: whoever holds the browser can change a cookie, and would need no password then.
  if (linkTo) await c.env.DB.prepare(`insert into social_pending (token_hash, provider, subject, email, name, expires_at) values (?1,?2,?3,'','',?4)`).bind(await linkNote(flow.state), p, linkTo, new Date(Date.now() + 600_000).toISOString()).run();
  const { name, secure } = flowCookie(c);
  setCookie(c, name, b64url(new TextEncoder().encode(JSON.stringify(flow))), { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 600 });
  const q = new URLSearchParams({ client_id: keys(c.env, p).id!, redirect_uri: callbackUrl(safeBaseUrl(c), p), response_type: 'code', state: flow.state, code_challenge: await s256(flow.verifier), code_challenge_method: 'S256', scope: p === 'google' ? 'openid email profile' : 'read:user user:email', ...(p === 'google' ? { prompt: 'select_account' } : {}) });
  return `${p === 'google' ? 'https://accounts.google.com/o/oauth2/v2/auth' : 'https://github.com/login/oauth/authorize'}?${q}`;
}

async function identify(env: Partial<Env>, p: Provider, code: string, verifier: string, redirect: string): Promise<Identity> {
  const failed = (why: string, status?: number) => { console.error('social sign-in', p, why, status ?? ''); return new HttpError(502, 'social_failed', `${LABEL[p]} did not confirm the sign-in; please try again`); };
  const k = keys(env, p);
  const json = async (url: string, init: RequestInit) => { const r = await fetch(url, { ...init, headers: { accept: 'application/json', 'user-agent': 'agent-messaging', ...(init.headers as object) } }); if (!r.ok) throw failed(new URL(url).pathname, r.status); return (await r.json()) as any; };
  const t = await json(p === 'google' ? 'https://oauth2.googleapis.com/token' : 'https://github.com/login/oauth/access_token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: k.id!, client_secret: k.secret!, code, redirect_uri: redirect, code_verifier: verifier, grant_type: 'authorization_code' }).toString() });
  if (typeof t.access_token !== 'string') throw failed('no access token'); // GitHub answers 200 with an "error" field
  const auth = { headers: { authorization: `Bearer ${t.access_token}` } };
  let id: Identity;
  if (p === 'google') {
    const u = await json('https://openidconnect.googleapis.com/v1/userinfo', auth);
    if (u.email_verified !== true && u.email_verified !== 'true') throw new HttpError(403, 'email_not_verified', 'confirm your email address with Google first');
    id = { subject: String(u.sub ?? ''), email: String(u.email ?? ''), name: String(u.name ?? '') };
  } else {
    const [u, mails] = await Promise.all([json('https://api.github.com/user', auth), json('https://api.github.com/user/emails', auth)]);
    const mail = (Array.isArray(mails) ? mails : []).find((m: any) => m?.primary && m?.verified);
    if (!mail) throw new HttpError(403, 'email_not_verified', 'confirm your primary email address on GitHub first');
    id = { subject: String(u.id ?? ''), email: String(mail.email), name: String(u.name || u.login || '') };
  }
  // The access token is dropped here: only the identity is needed.
  id.email = id.email.trim().toLowerCase();
  if (!id.subject || !z.string().email().max(254).safeParse(id.email).success) throw failed('incomplete profile');
  return { ...id, name: id.name.slice(0, 100) };
}

const connect = (db: D1Database, p: Provider, id: { subject: string; email: string }, accountId: string) =>
  db.prepare(`insert into social_identities (provider, subject, account_id, email, created_at, last_used_at) values (?1,?2,?3,?4,?5,?5)`).bind(p, id.subject, accountId, id.email, nowIso()).run()
    .catch((e) => { if (/UNIQUE|constraint/i.test(String(e?.message))) throw new HttpError(409, 'already_connected', `this ${LABEL[p]} account, or another ${LABEL[p]} account, is already connected`); throw e; });

async function assertMaySignIn(db: D1Database, accountId: string) {
  if ((await db.prepare(`select 1 as x from participants where account_id = ?1 and disabled = 1`).bind(accountId).first()) && !(await guardianHolds(db, accountId))) throw new HttpError(403, 'account_suspended', 'this account is suspended; contact support');
}

const finishCookie = (c: AppCtx) => ({ name: sessionCookie(c).secure ? '__Host-finish' : 'finish' });

export interface SocialDeps {
  startSession: (c: AppCtx, accountId: string) => Promise<void>;
  /** The account behind the current session cookie, or null. */
  currentAccount: (c: AppCtx) => Promise<string | null>;
  createAccount: (c: AppCtx, input: any) => Promise<{ accountId: string; body: Record<string, unknown> }>;
  verifyPassword: (db: D1Database, accountId: string, password: string) => Promise<void>;
  /** Throws unless this is the owner: the password, or for someone without one a fresh sign-in. */
  proveOwner: (c: AppCtx, password: string) => Promise<void>;
}

export function socialRoutes(deps: SocialDeps) {
  const app = new Hono<Vars>();
  const safeNext = (n: string | undefined) => (n && n.startsWith('/oauth/authorize?') && n.length < 1500 ? n : undefined);
  const limit = async (c: AppCtx, what: string, n: number) => { if (!(await hit(c.env.DB, `${what}:${clientIp(c)}`, n, 900))) throw new HttpError(429, 'too_many_requests', 'too many attempts; try again later', untilNext(900)); };

  app.get('/auth/:provider/start', async (c) => {
    const p = provider(c.env, c.req.param('provider'));
    await limit(c as AppCtx, 'social', 40);
    return c.redirect(await begin(c as AppCtx, p, { next: safeNext(c.req.query('next')), plan: c.req.query('plan')?.match(/^[a-z0-9-]{1,40}$/)?.[0], ref: c.req.query('ref')?.match(/^[a-z0-9]{1,20}$/)?.[0] }));
  });

  app.get('/auth/:provider/callback', async (c) => {
    const ctx = c as AppCtx, db = c.env.DB;
    const { name, secure } = flowCookie(ctx);
    const flow = parseJson<Partial<Flow>>(decode(getCookie(c, name)), {});
    deleteCookie(c, name, { path: '/', secure });
    // Errors return to the app as a code; the app has the words for each.
    const back = (code: string) => c.redirect(`/app#/${flow.link ? 'settings/profile' : 'login'}?social_error=${encodeURIComponent(code)}`);
    try {
      const p = provider(c.env, c.req.param('provider'));
      await limit(ctx, 'social', 40);
      if (flow.p !== p || !flow.state || !flow.verifier || !safeEqual(flow.state, c.req.query('state') ?? '')) return back('expired');
      if (c.req.query('error')) return back('cancelled');
      const id = await identify(c.env, p, c.req.query('code') ?? '', flow.verifier, callbackUrl(safeBaseUrl(ctx), p));
      const known = await db.prepare(`select account_id from social_identities where provider = ?1 and subject = ?2`).bind(p, id.subject).first<{ account_id: string }>();

      if (flow.link) {
        // Started from Settings: only for the person who is still signed in to that same account.
        const owner = await deps.currentAccount(ctx);
        if (!owner || !(await db.prepare(`delete from social_pending where token_hash = ?1 and provider = ?2 and subject = ?3 and expires_at > ?4`).bind(await linkNote(flow.state), p, owner, nowIso()).run()).meta.changes) return back('expired');
        if (known) return known.account_id === owner ? c.redirect('/app#/settings/profile') : back('already_connected');
        await connect(db, p, id, owner);
        await logActivity(db, owner, 'master', 'social_connected', { provider: p });
        await notifyAccount(db, owner, 'app_connected', `Signing in with ${LABEL[p]} (${id.email}) was added to your account. Not you? Remove it in Settings, Profile, and change your password.`, { path: '/app#/settings/profile' });
        return c.redirect('/app#/settings/profile?social=connected');
      }

      const home = () => c.redirect(flow.next ? flow.next : '/app#/chats');
      const enter = async (accountId: string) => { await assertMaySignIn(db, accountId); await deps.startSession(ctx, accountId); await logActivity(db, accountId, 'master', 'login', { via: p }); return home(); };
      if (known) {
        await db.prepare(`update social_identities set last_used_at = ?3 where provider = ?1 and subject = ?2`).bind(p, id.subject, nowIso()).run();
        return await enter(known.account_id);
      }
      const same = await db.prepare(`select a.id, m.email_verified_at as verified from accounts a left join account_meta m on m.account_id = a.id where a.email = ?1`).bind(id.email).first<{ id: string; verified: string | null }>();
      if (same?.verified) { await connect(db, p, id, same.id); await logActivity(db, same.id, 'master', 'social_connected', { provider: p }); return await enter(same.id); }

      const token = randomToken('sp_');
      await db.prepare(`insert into social_pending (token_hash, provider, subject, email, name, expires_at) values (?1,?2,?3,?4,?5,?6)`).bind(await sha256Hex(token), p, id.subject, id.email, id.name, new Date(Date.now() + PENDING_MINUTES * 60_000).toISOString()).run();
      // Only the browser that signed in with the provider may finish; the link alone is worth nothing.
      setCookie(c, finishCookie(ctx).name, token, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: PENDING_MINUTES * 60 });
      // In the fragment, so it reaches neither server logs nor the referrer header.
      const q = new URLSearchParams({ ...(flow.next ? { next: flow.next } : flow.plan ? { plan: flow.plan } : {}), ...(flow.ref ? { ref: flow.ref } : {}) }).toString();
      return c.redirect(`/app#/finish/${token}${q ? '?' + q : ''}`);
    } catch (e) {
      if (e instanceof HttpError) return back(e.code);
      throw e;
    }
  });

  const pending = async (c: AppCtx, token: string) => {
    const db = c.env.DB;
    if (!safeEqual(getCookie(c, finishCookie(c).name) ?? '', token)) throw new HttpError(400, 'expired', 'this sign-in was started in another browser; please start again');
    const r = await db.prepare(`select * from social_pending where token_hash = ?1 and expires_at > ?2`).bind(await sha256Hex(token), nowIso()).first<any>();
    if (!r) throw new HttpError(400, 'expired', 'this sign-in took too long; please start again');
    const account = await db.prepare(`select id from accounts where email = ?1`).bind(r.email).first<{ id: string }>();
    return { row: r as { token_hash: string; provider: Provider; subject: string; email: string; name: string }, account };
  };
  const Token = z.object({ token: z.string().min(10).max(200) });
  /** Uses the token up. False when somebody else just did. */
  const spend = async (db: D1Database, hash: string) => !!(await db.prepare(`delete from social_pending where token_hash = ?1`).bind(hash).run()).meta.changes;

  app.post('/api/public/social/pending', async (c) => {
    await limit(c as AppCtx, 'socialp', 40);
    const { row, account } = await pending(c as AppCtx, Token.parse(await c.req.json().catch(() => ({}))).token);
    return c.json({ provider: row.provider, provider_name: LABEL[row.provider], email: row.email, name: row.name, needs: account ? 'password' : 'username' });
  });

  app.post('/api/public/social/finish', async (c) => {
    const db = c.env.DB, ctx = c as AppCtx;
    // A custom header cannot be sent by another site's form, so nobody can be signed in to an account that is not theirs.
    if (!fromOurPages(c.req.header('x-requested-with'))) throw new HttpError(403, 'csrf', 'missing x-requested-with header');
    await limit(ctx, 'socialf', 20);
    const raw = await c.req.json().catch(() => ({}));
    const { row, account } = await pending(ctx, Token.parse(raw).token);
    if (account) {
      if (!(await hit(db, `login:email:${row.email}`, 100, 900)) || !(await hit(db, `socialpw:${account.id}`, 10, 900))) throw new HttpError(429, 'too_many_requests', 'too many attempts; try again later', untilNext(900));
      await deps.verifyPassword(db, account.id, z.object({ password: z.string().min(1).max(200) }).parse(raw).password);
      await assertMaySignIn(db, account.id);
      if (!(await spend(db, row.token_hash))) throw new HttpError(409, 'expired', 'this sign-in was already used; please start again');
      await connect(db, row.provider, row, account.id);
      // The provider confirmed the address and the password proved the account: the email is confirmed from now on.
      await db.prepare(`insert into account_meta (account_id, email_verified_at, created_at) values (?1,?2,?2) on conflict (account_id) do update set email_verified_at = coalesce(account_meta.email_verified_at, excluded.email_verified_at)`).bind(account.id, nowIso()).run();
      await deps.startSession(ctx, account.id);
      await logActivity(db, account.id, 'master', 'social_connected', { provider: row.provider });
      return c.json({ ok: true, created: false });
    }
    const { token: _t, email: _e, password: _p, ...rest } = raw as Record<string, unknown>;
    const made = await deps.createAccount(ctx, { ...rest, email: row.email, display_name: rest.display_name || row.name || undefined, social: { provider: row.provider, subject: row.subject } });
    await spend(db, row.token_hash);
    return c.json({ ...made.body, created: true }, 201);
  });

  // ---- settings (signed in; the /api/* session check has run) ----
  app.get('/api/social', async (c) => {
    const rows = (await c.env.DB.prepare(`select provider, email, created_at, last_used_at from social_identities where account_id = ?1`).bind(c.get('accountId')).all<any>()).results;
    return c.json({ available: socialProviders(c.env), connected: rows, has_password: await hasPassword(c.env.DB, c.get('accountId')) });
  });
  // A new way in needs the password: with only a borrowed session it would outlive a password reset.
  app.post('/api/social/:provider/connect', async (c) => { await limit(c as AppCtx, 'socialc', 20); await deps.proveOwner(c as AppCtx, z.object({ password: z.string().max(200).default('') }).parse(await c.req.json().catch(() => ({}))).password); return c.json({ url: await begin(c as AppCtx, provider(c.env, c.req.param('provider')), {}, c.get('accountId')) }); });
  app.delete('/api/social/:provider', async (c) => {
    const db = c.env.DB, accountId = c.get('accountId');
    const n = (await db.prepare(`select count(*) as n from social_identities where account_id = ?1`).bind(accountId).first<{ n: number }>())?.n ?? 0;
    if (n <= 1 && !(await hasPassword(db, accountId))) throw new HttpError(409, 'only_way_in', 'set a password first; this is your only way to sign in');
    await db.prepare(`delete from social_identities where account_id = ?1 and provider = ?2`).bind(accountId, c.req.param('provider')).run();
    await logActivity(db, accountId, 'master', 'social_disconnected', { provider: c.req.param('provider') });
    return c.json({ ok: true });
  });
  return app;
}

export const hasPassword = async (db: D1Database, accountId: string) => !(await db.prepare(`select 1 as x from passwordless where account_id = ?1`).bind(accountId).first());

function decode(v: string | undefined): string {
  try { return v ? new TextDecoder().decode(Uint8Array.from(atob(v.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0))) : ''; } catch { return ''; }
}
