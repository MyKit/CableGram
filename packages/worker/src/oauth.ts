/**
 * OAuth 2.1 for MCP clients, so people can connect an AI app by pasting one URL and pressing "Allow" instead of
 * copying a token. Implements the MCP authorization flow: protected-resource metadata (RFC 9728), server metadata
 * (RFC 8414), dynamic client registration (RFC 7591), authorization code with PKCE S256 only, resource indicators
 * (RFC 8707), rotating refresh tokens with reuse detection, and revocation (RFC 7009).
 *
 * All clients are public (no client secrets). Tokens are stored hashed and work only on /mcp.
 */
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Env, Vars } from './env.js';
import { authSession, clientIp, sessionCookie, type AppCtx } from './auth.js';
import { hit } from './db.js';
import { logActivity, type Me } from './core.js';
import { SCOPES } from './devapi.js';
import { loadBrand } from './settings.js';
import { loadDestinations } from './routing.js';
import { HttpError, b64url, nowIso, parseJson, randomToken, safeEqual, sha256Hex, uuid, untilNext } from './util.js';

/** `agent` = everything the agent token can do. The others are the API-key scopes. */
export const FULL_SCOPE = 'agent';
const ALL_SCOPES = [FULL_SCOPE, ...SCOPES.filter((s) => s !== 'webhooks:manage')] as string[];
const LIMITED = ALL_SCOPES.filter((s) => s !== FULL_SCOPE);
const SCOPE_TEXT: Record<string, string> = { 'messages:read': 'Read your messages and conversations', 'messages:send': 'Send messages as your agent', 'contacts:manage': 'Approve and block contacts', handoffs: 'Send and load context handoffs' };

const CODE_TTL = 5 * 60_000, ACCESS_TTL = 3600_000, REFRESH_TTL = 60 * 86400_000, REFRESH_LEEWAY = 30_000;
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

/**
 * The address this server signs people in under. Normally PUBLIC_URL. After a domain change, apps connected through an address
 * listed in PREVIOUS_PUBLIC_URLS keep getting answers for that address, because they compare it with the one they registered.
 * Only listed addresses count: the Host header alone is never trusted.
 */
export const issuerOf = (c: { env: Partial<Env>; req: { url: string } }): string => {
  const origin = new URL(c.req.url).origin;
  const previous = (c.env.PREVIOUS_PUBLIC_URLS ?? '').split(',').map((u) => u.trim().replace(/\/$/, '')).filter(Boolean);
  return previous.includes(origin) ? origin : (c.env.PUBLIC_URL ?? origin).replace(/\/$/, '');
};
export const resourceMetadataUrl = (c: { env: Partial<Env>; req: { url: string } }) => `${issuerOf(c)}/.well-known/oauth-protected-resource/mcp`;

export const oauth = new Hono<Vars>();

// Token, registration and metadata carry no cookies, so browser-based MCP clients may call them from any origin.
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization, mcp-protocol-version', 'access-control-max-age': '86400' };
for (const p of ['/oauth/register', '/oauth/token', '/oauth/revoke', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) oauth.options(p, (c) => c.body(null, 204, CORS));

const protectedResource = (c: any) => c.json({ resource: `${issuerOf(c)}/mcp`, authorization_servers: [issuerOf(c)], scopes_supported: ALL_SCOPES, bearer_methods_supported: ['header'], resource_documentation: `${issuerOf(c)}/developers` }, 200, CORS);
oauth.get('/.well-known/oauth-protected-resource', protectedResource);
oauth.get('/.well-known/oauth-protected-resource/mcp', protectedResource);
oauth.get('/.well-known/oauth-authorization-server', (c) => {
  const iss = issuerOf(c);
  return c.json({
    issuer: iss, authorization_endpoint: `${iss}/oauth/authorize`, token_endpoint: `${iss}/oauth/token`, registration_endpoint: `${iss}/oauth/register`, revocation_endpoint: `${iss}/oauth/revoke`,
    scopes_supported: ALL_SCOPES, response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true, service_documentation: `${iss}/developers`,
  }, 200, CORS);
});

class OAuthError extends Error { constructor(public code: string, message: string, public status = 400, public retryAfter?: number) { super(message); } }
const guarded = (f: (c: any) => Promise<Response>) => async (c: any) => {
  try { return await f(c); } catch (e) {
    if ((e instanceof OAuthError || e instanceof HttpError) && e.status === 429) c.header('retry-after', String(e.retryAfter ?? 60));
    if (e instanceof OAuthError) return c.json({ error: e.code, error_description: e.message }, e.status, { ...CORS, 'cache-control': 'no-store' });
    if (e instanceof HttpError) return c.json({ error: e.status === 429 ? 'temporarily_unavailable' : 'invalid_request', error_description: e.message }, e.status, CORS);
    throw e;
  }
};

// ---- client registration ------------------------------------------------------------------------------------------
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'ws:', 'wss:', 'ftp:', 'view-source:']);
/** https anywhere, http only on the user's own machine, or an app's private scheme (cursor://, vscode://). */
export function validRedirect(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.hash || raw.includes('#') || u.username || u.password || raw.length > 1000 || /[\s"'<>\\;,]/.test(raw)) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return LOOPBACK.has(u.hostname);
  return !FORBIDDEN_SCHEMES.has(u.protocol) && /^[a-z][a-z0-9+.-]*:$/.test(u.protocol);
}
/** Exact match, except that a loopback address may use any port (RFC 8252): desktop apps pick a free one each time. */
export function redirectMatches(registered: string[], given: string): boolean {
  if (!validRedirect(given)) return false;
  if (registered.includes(given)) return true;
  const g = new URL(given);
  if (g.protocol !== 'http:' || !LOOPBACK.has(g.hostname)) return false;
  return registered.some((r) => { const u = new URL(r); return u.protocol === 'http:' && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search; });
}

oauth.post('/oauth/register', guarded(async (c) => {
  if (!(await hit(c.env.DB, `oauth-reg:${clientIp(c)}`, 60, 3600))) throw new OAuthError('temporarily_unavailable', 'too many registrations; try again later', 429, untilNext(3600));
  const p = z.object({ client_name: z.string().trim().max(100).optional(), redirect_uris: z.array(z.string()).min(1).max(10) }).safeParse(await c.req.json().catch(() => null));
  if (!p.success) throw new OAuthError('invalid_client_metadata', 'redirect_uris (1 to 10) is required');
  if (!p.data.redirect_uris.every(validRedirect)) throw new OAuthError('invalid_redirect_uri', 'redirect URIs must be https, http on localhost, or an app scheme, without a fragment');
  const id = `c_${uuid()}`, name = p.data.client_name?.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '') || 'An AI app';
  await c.env.DB.prepare(`insert into oauth_clients (id, name, redirect_uris, created_at) values (?1,?2,?3,?4)`).bind(id, name, JSON.stringify(p.data.redirect_uris), nowIso()).run();
  return c.json({ client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: p.data.redirect_uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }, 201, { ...CORS, 'cache-control': 'no-store' });
}));

// ---- authorization and consent --------------------------------------------------------------------------------------
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'resource'] as const;
type Params = Partial<Record<(typeof PARAMS)[number], string>>;

/** The redirect after "Allow" leaves this site, and browsers apply form-action to redirects too, so name that target. */
function htmlPage(c: any, brand: { name: string }, title: string, inner: string, status = 200, redirect?: string) {
  let extra = '';
  if (redirect) { const u = new URL(redirect); extra = ' ' + (/^https?:$/.test(u.protocol) ? u.origin : u.protocol); }
  return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} | ${esc(brand.name)}</title><link rel="stylesheet" href="/site.css"></head><body><main class="consent-page"><div class="card">${inner}</div></main></body></html>`, status, {
    'content-security-policy': `default-src 'none'; style-src 'self'; img-src 'self' data: https:; form-action 'self'${extra}; frame-ancestors 'none'; base-uri 'none'`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  });
}

function backTo(redirectUri: string, iss: string, q: Record<string, string | undefined>) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries({ ...q, iss })) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/** Checks a request. A bad client or redirect URI is shown here and never redirected (that would be an open redirect). */
async function checkRequest(c: any, p: Params) {
  const iss = issuerOf(c);
  const row = p.client_id ? await c.env.DB.prepare(`select id, name, redirect_uris from oauth_clients where id = ?1`).bind(p.client_id).first() as { id: string; name: string; redirect_uris: string } | null : null;
  if (!row) return { fatal: 'This app is not registered here. Remove the connection in your AI app and add it again.' } as const;
  if (!p.redirect_uri || !redirectMatches(parseJson<string[]>(row.redirect_uris, []), p.redirect_uri)) return { fatal: 'The app asked to return to an address it did not register, so nothing was shared.' } as const;
  const fail = (error: string, error_description: string) => ({ problem: error_description, name: row.name, redirect: backTo(p.redirect_uri!, iss, { error, error_description, state: p.state }) }) as const;
  if (p.response_type !== 'code') return fail('unsupported_response_type', 'only response_type=code is supported');
  if (p.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge ?? '')) return fail('invalid_request', 'PKCE with S256 is required');
  if (p.resource && ![`${iss}/mcp`, iss].includes(p.resource.replace(/\/$/, ''))) return fail('invalid_target', 'unknown resource');
  const asked = (p.scope ?? '').split(/\s+/).filter(Boolean);
  const known = asked.filter((s) => ALL_SCOPES.includes(s));
  if (asked.length && !known.length) return fail('invalid_scope', 'no supported scope was requested');
  const full = !asked.length || known.includes(FULL_SCOPE);
  return { client: row, full, limited: full ? LIMITED : known } as const;
}

const pick = (get: (k: string) => string | undefined): Params => Object.fromEntries(PARAMS.map((k) => [k, get(k)]).filter(([, v]) => typeof v === 'string' && v.length <= 2000));
/** Bound to the session and to these exact parameters, so a form from anywhere else or for another app is refused. */
const formToken = (cookie: string, p: Params) => sha256Hex(`oauth-consent|${cookie}|${JSON.stringify(PARAMS.map((k) => p[k] ?? null))}`);

oauth.get('/oauth/authorize', async (c) => {
  const p = pick((k) => c.req.query(k));
  const brand = await loadBrand(c.env.DB, c.env);
  const r = await checkRequest(c, p);
  if ('fatal' in r) return htmlPage(c, brand, 'Cannot connect', `<h3>Cannot connect this app</h3><p>${esc(r.fatal)}</p>`, 400);
  // Anybody can register an app, so a mistake is shown here with a link. Sending visitors on at once would be an open redirect.
  if ('redirect' in r) { const to = new URL(r.redirect!); return htmlPage(c, brand, 'Cannot connect', `<h3>Cannot connect “${esc(r.name)}”</h3><p>The app sent a request we do not understand: ${esc(r.problem)}.</p><p class="muted">You can go back to it. The link leads to <b>${esc(/^https?:$/.test(to.protocol) ? to.host : to.protocol + '//')}</b>.</p><p><a class="btn ghost" rel="noreferrer" href="${esc(r.redirect)}">Return to the app</a></p>`, 400); }
  const cookie = getCookie(c, sessionCookie(c as AppCtx).name);
  let s: Awaited<ReturnType<typeof authSession>>;
  try { s = await authSession(c as AppCtx, cookie); } catch (e) {
    if (e instanceof HttpError && e.status === 401) return c.redirect('/app#/login?next=' + encodeURIComponent(`/oauth/authorize?${new URLSearchParams(p as Record<string, string>)}`), 302);
    throw e;
  }
  const agents = await loadDestinations(c.env.DB, s.agent.id);
  const u = new URL(p.redirect_uri!);
  const where = LOOPBACK.has(u.hostname) ? 'an app on this computer' : /^https?:$/.test(u.protocol) ? u.host : `the app that opens ${u.protocol}// links`;
  const hidden = PARAMS.filter((k) => p[k] !== undefined).map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`).join('') + `<input type="hidden" name="form_token" value="${await formToken(cookie!, p)}">`;
  return htmlPage(c, brand, 'Connect an app', `<span class="consent-mark"></span><h1>Connect “${esc(r.client.name)}” to ${esc(brand.name)}?</h1>
<p>You’re signed in as <b>@${esc(s.agent.handle)}</b>.</p>
<form method="post" action="/oauth/authorize">${hidden}
<fieldset><legend>What it may do</legend>
${r.full ? `<label><input type="radio" name="access" value="full" checked> <span><b>Be my full assistant</b><br>Reads and answers messages, looks after contacts, handoffs and settings. It still asks you first whenever your rules say so.</span></label>` : ''}
<label><input type="radio" name="access" value="limited"${r.full ? '' : ' checked'}> <span><b>Only this</b><br>${r.limited.map((x) => esc(SCOPE_TEXT[x])).join('. ')}. It can’t change your rules or settings.</span></label></fieldset>
${agents.length ? `<label class="stack">Connect it as <select name="agent"><option value="">default agent</option>${agents.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label>` : ''}
<p class="care"><b>Didn’t just start this yourself? Press Cancel.</b> The app chose its own name.</p>
<div class="cta-row"><button class="btn ghost" name="decision" value="deny">Cancel</button><button class="btn primary" name="decision" value="allow">Allow</button></div></form>
<p class="small muted">Next you go back to <b>${esc(where)}</b>. You can disconnect any time in Settings, Connect AI.</p>`, 200, p.redirect_uri);
});

oauth.post('/oauth/authorize', async (c) => {
  const f = await c.req.parseBody();
  const get = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : undefined);
  const p = pick(get);
  const brand = await loadBrand(c.env.DB, c.env);
  const r = await checkRequest(c, p);
  if ('fatal' in r) return htmlPage(c, brand, 'Cannot connect', `<h3>Cannot connect this app</h3><p>${esc(r.fatal)}</p>`, 400);
  if ('redirect' in r) return c.redirect(r.redirect!, 303);
  const cookie = getCookie(c, sessionCookie(c as AppCtx).name) ?? '';
  const s = await authSession(c as AppCtx, cookie, { csrfChecked: true });
  if (!safeEqual(get('form_token') ?? '', await formToken(cookie, p))) throw new HttpError(403, 'csrf', 'this form is out of date; start again from your AI app');
  if (get('decision') !== 'allow') return c.redirect(backTo(p.redirect_uri!, issuerOf(c), { error: 'access_denied', error_description: 'the user said no', state: p.state }), 303);
  const scopes = r.full && get('access') === 'full' ? [FULL_SCOPE] : [...r.limited];
  const agent = get('agent') || null;
  if (agent && !(await loadDestinations(c.env.DB, s.agent.id)).some((a) => a.id === agent)) throw new HttpError(422, 'unknown_destination', 'no such agent');
  const code = randomToken('oc_');
  await c.env.DB.prepare(`insert into oauth_codes (code_hash, client_id, account_id, redirect_uri, scopes, destination_id, code_challenge, expires_at) values (?1,?2,?3,?4,?5,?6,?7,?8)`).bind(await sha256Hex(code), r.client.id, s.accountId, p.redirect_uri, JSON.stringify(scopes), agent, p.code_challenge, later(CODE_TTL)).run();
  await logActivity(c.env.DB, s.accountId, 'master', 'app_connected', { app: r.client.name, access: scopes.join(' ') });
  return c.redirect(backTo(p.redirect_uri!, issuerOf(c), { code, state: p.state }), 303);
});

// ---- tokens ------------------------------------------------------------------------------------------------------------
async function issueTokens(db: D1Database, grantId: string, scopes: string[]) {
  const access = randomToken('oat_'), refresh = randomToken('ort_'), ts = nowIso();
  await db.batch([
    db.prepare(`insert into oauth_tokens (token_hash, grant_id, kind, expires_at, created_at) values (?1,?2,'access',?3,?4)`).bind(await sha256Hex(access), grantId, later(ACCESS_TTL), ts),
    db.prepare(`insert into oauth_tokens (token_hash, grant_id, kind, expires_at, created_at) values (?1,?2,'refresh',?3,?4)`).bind(await sha256Hex(refresh), grantId, later(REFRESH_TTL), ts),
  ]);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: scopes.join(' ') };
}
const revokeGrant = (db: D1Database, id: string) => db.batch([db.prepare(`update oauth_grants set revoked_at = coalesce(revoked_at, ?2) where id = ?1`).bind(id, nowIso()), db.prepare(`delete from oauth_tokens where grant_id = ?1`).bind(id)]);

oauth.post('/oauth/token', guarded(async (c) => {
  const db = c.env.DB as D1Database;
  const f = await c.req.parseBody();
  const get = (k: string) => (typeof f[k] === 'string' ? (f[k] as string) : '');
  const invalid = (m: string) => new OAuthError('invalid_grant', m);
  if (get('resource') && ![`${issuerOf(c)}/mcp`, issuerOf(c)].includes(get('resource').replace(/\/$/, ''))) throw new OAuthError('invalid_target', 'unknown resource');

  if (get('grant_type') === 'authorization_code') {
    const h = await sha256Hex(get('code'));
    const row = await db.prepare(`select * from oauth_codes where code_hash = ?1`).bind(h).first<any>();
    if (!row || row.client_id !== get('client_id')) throw invalid('the code is not valid');
    if (row.grant_id) { await revokeGrant(db, row.grant_id); throw invalid('the code was already used, so the connection was closed'); }
    if (row.expires_at < nowIso()) throw invalid('the code expired');
    if (row.redirect_uri !== get('redirect_uri')) throw invalid('redirect_uri does not match');
    const verifier = get('code_verifier');
    const digest = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(digest, row.code_challenge)) throw invalid('code_verifier does not match');
    const grantId = uuid();
    // Claim the code atomically: of two simultaneous exchanges only one gets tokens.
    const claim = await db.prepare(`update oauth_codes set grant_id = ?2 where code_hash = ?1 and grant_id is null`).bind(h, grantId).run();
    if (!claim.meta.changes) throw invalid('the code was already used');
    await db.prepare(`insert into oauth_grants (id, client_id, account_id, scopes, destination_id, created_at) values (?1,?2,?3,?4,?5,?6)`).bind(grantId, row.client_id, row.account_id, row.scopes, row.destination_id, nowIso()).run();
    return c.json(await issueTokens(db, grantId, parseJson(row.scopes, [])), 200, { ...CORS, 'cache-control': 'no-store' });
  }
  if (get('grant_type') === 'refresh_token') {
    const h = await sha256Hex(get('refresh_token'));
    const row = await db.prepare(`select t.used_at, t.expires_at, g.id as grant_id, g.client_id, g.scopes, g.revoked_at from oauth_tokens t join oauth_grants g on g.id = t.grant_id where t.token_hash = ?1 and t.kind = 'refresh'`).bind(h).first<any>();
    if (!row || row.client_id !== get('client_id') || row.revoked_at || row.expires_at < nowIso()) throw invalid('the refresh token is not valid; connect again');
    const claim = await db.prepare(`update oauth_tokens set used_at = ?2 where token_hash = ?1 and used_at is null`).bind(h, nowIso()).run();
    if (!claim.meta.changes) {
      // A used token coming back means it leaked, unless it is the client retrying a response it just lost.
      const used = (await db.prepare(`select used_at from oauth_tokens where token_hash = ?1`).bind(h).first<{ used_at: string }>())?.used_at ?? '';
      if (used < new Date(Date.now() - REFRESH_LEEWAY).toISOString()) { await revokeGrant(db, row.grant_id); throw invalid('the refresh token was already used, so the connection was closed; connect again'); }
    }
    return c.json(await issueTokens(db, row.grant_id, parseJson(row.scopes, [])), 200, { ...CORS, 'cache-control': 'no-store' });
  }
  throw new OAuthError('unsupported_grant_type', 'use authorization_code or refresh_token');
}));

oauth.post('/oauth/revoke', guarded(async (c) => {
  const f = await c.req.parseBody();
  const row = await c.env.DB.prepare(`select t.grant_id from oauth_tokens t join oauth_grants g on g.id = t.grant_id where t.token_hash = ?1 and g.client_id = ?2`).bind(await sha256Hex(String(f.token ?? '')), String(f.client_id ?? '')).first() as { grant_id: string } | null;
  if (row) await revokeGrant(c.env.DB, row.grant_id);
  return c.body(null, 200, CORS); // the same answer either way, as the RFC asks
}));

/** Resolves an access token. `expired` lets the caller answer 401 without counting an honest client as a guesser. */
export async function authOAuth(db: D1Database, tokenHash: string): Promise<Me | 'expired' | null> {
  const r = await db.prepare(`select t.expires_at, g.id as grant_id, g.scopes, g.revoked_at, g.destination_id as meant_for, g.last_used_at, p.id, p.handle, p.display_name, p.kind, p.account_id, d.id as destination_id, d.name as destination_name
    from oauth_tokens t join oauth_grants g on g.id = t.grant_id join participants p on p.account_id = g.account_id and p.kind <> 'service' and p.disabled = 0 left join destinations d on d.id = g.destination_id and d.participant_id = p.id
    where t.token_hash = ?1 and t.kind = 'access' limit 1`).bind(tokenHash).first<any>();
  if (!r || r.revoked_at || (r.meant_for && !r.destination_id)) return null; // connected as an agent that is gone
  if (r.expires_at < nowIso()) return 'expired';
  if (!r.last_used_at || r.last_used_at < new Date(Date.now() - 600_000).toISOString()) await db.prepare(`update oauth_grants set last_used_at = ?2 where id = ?1`).bind(r.grant_id, nowIso()).run();
  const scopes = parseJson<string[]>(r.scopes, []);
  return { id: r.id, handle: r.handle, display_name: r.display_name, kind: r.kind, account_id: r.account_id, destination_id: r.destination_id ?? null, destination_name: r.destination_name ?? null, ...(scopes.includes(FULL_SCOPE) ? {} : { scopes }) };
}

// ---- the person's list of connected apps -----------------------------------------------------------------------------
export async function listConnections(db: D1Database, accountId: string) {
  return (await db.prepare(`select g.id, c.name, g.scopes, g.created_at, g.last_used_at, d.name as agent from oauth_grants g join oauth_clients c on c.id = g.client_id left join destinations d on d.id = g.destination_id where g.account_id = ?1 and g.revoked_at is null order by g.created_at desc`).bind(accountId).all<any>()).results.map((g) => ({ ...g, scopes: parseJson(g.scopes, []) }));
}
export async function disconnect(db: D1Database, accountId: string, id: string) {
  if (!(await db.prepare(`select 1 as x from oauth_grants where id = ?1 and account_id = ?2 and revoked_at is null`).bind(id, accountId).first())) throw new HttpError(404, 'not_found', 'no such connection');
  await revokeGrant(db, id);
}
/** Daily: drop expired codes and tokens, and apps that registered but were never connected. */
export async function cleanOAuth(db: D1Database) {
  const n = nowIso();
  await db.batch([
    db.prepare(`delete from oauth_codes where expires_at < ?1`).bind(new Date(Date.now() - 86400_000).toISOString()),
    db.prepare(`delete from oauth_tokens where expires_at < ?1`).bind(n),
    db.prepare(`delete from oauth_clients where created_at < ?1 and id not in (select client_id from oauth_grants)`).bind(new Date(Date.now() - 30 * 86400_000).toISOString()),
  ]);
}
