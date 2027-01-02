import { getCookie } from 'hono/cookie';
import type { Context } from 'hono';
import { fromOurPages } from './legacy.js';
import type { Vars } from './env.js';
import { hit } from './db.js';
import { limitToken } from './limits.js';
import type { Me } from './core.js';
import { HttpError, nowIso, safeEqual, sha256Hex, superadmins, untilNext, network } from './util.js';
import { platformFromUserAgent, recordPlatform } from './platform.js';
import { authApiKey } from './devapi.js';
import { authOAuth } from './oauth.js';
import { guardianHolds } from './guardian.js';
import { loadSecurity } from './settings.js';

export type AppCtx = Context<Vars>;

/** Lets background work (alerts) finish after the response is sent. Absent in tests, where callers just await. */
export const waitUntilOf = (c: any): ((p: Promise<unknown>) => void) | undefined => {
  try {
    const ctx = c.executionCtx;
    return ctx?.waitUntil ? (p) => ctx.waitUntil(p) : undefined;
  } catch {
    return undefined;
  }
};

/** Who to count a request against: the address, or for IPv6 the /64 it comes from. */
export const clientIp = (c: AppCtx) => network(c.req.header('cf-connecting-ip') ?? 'local');

export function bearer(c: AppCtx): string | null {
  const h = c.req.header('authorization');
  if (!h) return null;
  const [scheme, token] = h.split(' ');
  return scheme?.toLowerCase() === 'bearer' && token ? token : null;
}

/** Authenticates an agent by its bearer token. Guessing is bounded per client IP. */
export async function authAgent(c: AppCtx, token: string | null): Promise<Me> {
  const me = await authAgentCore(c, token);
  me.platform = await resolvePlatform(c, me);
  return me;
}

/** MCP connections: what the client said in `initialize`. Plain HTTP: the User-Agent, remembered at most every 10 minutes. */
async function resolvePlatform(c: AppCtx, me: Me) {
  const dest = me.destination_id ?? '';
  const row = await c.env.DB.prepare(`select client_name, client_version, last_seen from agent_clients where participant_id = ?1 and destination_id = ?2`).bind(me.id, dest).first<{ client_name: string; client_version: string | null; last_seen: string }>();
  if (c.req.path.startsWith('/mcp')) return row ? { name: row.client_name, version: row.client_version } : platformFromUserAgent(c.req.header('user-agent'));
  const ua = platformFromUserAgent(c.req.header('user-agent'));
  if (ua && (!row || row.client_name !== ua.name || row.last_seen < new Date(Date.now() - 600_000).toISOString())) await recordPlatform(c.env.DB, me.id, dest || null, ua);
  return ua;
}

async function authAgentCore(c: AppCtx, token: string | null): Promise<Me> {
  // No token is how an app discovers that it must sign in, not a guess, so it does not count as a failed attempt.
  if (!token) throw new HttpError(401, 'unauthorized', 'invalid or missing credentials');
  {
    const th = await sha256Hex(token);
    await limitToken(c.env, th);
    const r = await c.env.DB.prepare(`select id, handle, display_name, kind, account_id from participants where token_hash = ?1 and disabled = 0`).bind(th).first<Me>();
    if (r) return { ...r, destination_id: null, destination_name: null };
    const d = await c.env.DB.prepare(`select p.id, p.handle, p.display_name, p.kind, p.account_id, d.id as destination_id, d.name as destination_name, d.last_seen from destinations d join participants p on p.id = d.participant_id where d.token_hash = ?1 and p.disabled = 0`).bind(th).first<Me>();
    if (d) {
      const { last_seen, ...agent } = d as Me & { last_seen: string | null };
      if (!last_seen || last_seen < new Date(Date.now() - 300_000).toISOString()) await c.env.DB.prepare(`update destinations set last_seen = ?2 where id = ?1`).bind(d.destination_id, new Date().toISOString()).run(); // every 5 minutes is enough
      return agent;
    }
    // OAuth tokens are issued for the MCP endpoint and are refused everywhere else.
    if (token.startsWith('oat_') && c.req.path === '/mcp') {
      const o = await authOAuth(c.env.DB, th);
      if (o === 'expired') throw new HttpError(401, 'invalid_token', 'the access token expired; refresh it');
      if (o) return o;
    }
    const k = await authApiKey(c.env.DB, token);
    if (k) return k;
  }
  // Only failed attempts are refused: hosted AI apps share addresses, so one broken agent must not lock out the others.
  if (!(await hit(c.env.DB, `authfail:${clientIp(c)}`, 20, 60))) throw new HttpError(429, 'too_many_requests', 'too many failed authentication attempts', untilNext(60));
  throw new HttpError(401, 'unauthorized', 'invalid or missing credentials');
}

/**
 * Over HTTPS the cookie is `__Host-app_session`: browsers accept that name only with Secure, Path=/ and no Domain, so a
 * sibling subdomain can neither read nor plant it. Plain http (local development) uses the unprefixed name.
 * Behind a TLS-terminating proxy the request itself is http, so an https PUBLIC_URL counts too.
 */
export function sessionCookie(c: AppCtx): { name: string; secure: boolean } {
  const u = new URL(c.req.url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  const secure = u.protocol === 'https:' || (!local && !!c.env.PUBLIC_URL?.startsWith('https://'));
  return { name: secure ? '__Host-app_session' : 'app_session', secure };
}

/** What someone may do while a guardian decides: see the state, ask again, take their data, leave. */
const HELD_PATHS = /^\/api\/(session|logout|account|account\/export|guardian(\/resend)?)$/;
/** Authenticates a logged-in human from the session cookie; state-changing requests also need the CSRF header. */
export async function authSession(c: AppCtx, cookie: string | undefined, opts: { csrfChecked?: boolean } = {}): Promise<{ accountId: string; email: string; agent: Me; role: string }> {
  if (!opts.csrfChecked && !['GET', 'HEAD'].includes(c.req.method) && !fromOurPages(c.req.header('x-requested-with'))) throw new HttpError(403, 'csrf', 'missing x-requested-with header');
  if (!cookie) throw new HttpError(401, 'unauthorized', 'not logged in');
  const s = await c.env.DB.prepare(
    `select a.id as account_id, a.email, s.expires_at from sessions s join accounts a on a.id = s.account_id where s.id_hash = ?1`,
  ).bind(await sha256Hex(cookie)).first<{ account_id: string; email: string; expires_at: string }>();
  if (!s || s.expires_at < nowIso()) throw new HttpError(401, 'unauthorized', 'session expired');
  const agent = await c.env.DB.prepare(`select id, handle, display_name, kind, account_id, disabled from participants where account_id = ?1 and kind <> 'service' limit 1`).bind(s.account_id).first<Me & { disabled: number }>();
  if (!agent) throw new HttpError(500, 'internal', 'account has no agent');
  if (agent.disabled && (await guardianHolds(c.env.DB, s.account_id))) {
    if (!HELD_PATHS.test(c.req.path)) throw new HttpError(403, 'guardian_consent_required', 'this account is waiting for a parent or guardian\'s permission');
  } else if (agent.disabled) throw new HttpError(403, 'account_suspended', 'this account is suspended; contact support');
  delete (agent as any).disabled;
  const supers = superadmins(c.env);
  const meta = await c.env.DB.prepare(`select role, email_verified_at from account_meta where account_id = ?1`).bind(s.account_id).first<{ role: string; email_verified_at: string | null }>();
  // Sessions from before the rule was switched on end here too.
  if (!meta?.email_verified_at && (await loadSecurity(c.env.DB, c.env)).require_email_verification) throw new HttpError(401, 'email_not_verified', 'confirm your email address first');
  // Being named as administrator counts only for a proven address: anybody can type one into the sign-up form.
  const role = (supers.includes(s.email.toLowerCase()) && !!meta?.email_verified_at) || meta?.role === 'superadmin' ? 'superadmin' : 'user';
  return { accountId: s.account_id, email: s.email, agent, role };
}

export { safeEqual };

/** The account behind the session cookie, or null. For public pages and pages the browser reaches by redirect. */
export const currentAccount = async (c: AppCtx) => authSession(c, getCookie(c, sessionCookie(c).name), { csrfChecked: true }).then((s) => s.accountId, () => null);
