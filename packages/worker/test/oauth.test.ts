import { beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { makeApp } from './helpers.js';
import { redirectMatches, validRedirect } from '../src/oauth.js';

const t = makeApp({ PUBLIC_URL: 'http://localhost' });
type U = Awaited<ReturnType<typeof t.signup>>;
let ann: U, eve: U;
const EVERYDAY = 'messages:read messages:send contacts:manage handoffs';
const CB = 'https://claude.example/callback';
beforeAll(async () => { ann = await t.signup('ann'); eve = await t.signup('eve'); });

const register = async (uris = [CB], name = 'Claude') => t.json(await t.req('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: uris }) }));
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const form = (b: Record<string, string>, h: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...h }, body: new URLSearchParams(b).toString() });
const params = (client_id: string, challenge: string, extra: Record<string, string> = {}) => ({ response_type: 'code', client_id, redirect_uri: CB, state: 'st4te', code_challenge: challenge, code_challenge_method: 'S256', resource: 'http://localhost/mcp', ...extra });
const token = async (b: Record<string, string>) => t.json(await t.req('/oauth/token', form(b)));
const dbExec = (sql: string) => t.db.raw.exec(sql);

/** Opens the consent page and submits it the way a browser would. */
async function consent(u: U, p: Record<string, string>, choice: Record<string, string> = { decision: 'allow' }) {
  const page = await t.req('/oauth/authorize?' + new URLSearchParams(p), { headers: { cookie: u.cookie } });
  const html = await page.text();
  const hidden = Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, '&')]));
  const r = await t.req('/oauth/authorize', form({ ...hidden, ...choice }, { cookie: u.cookie }));
  return { page, html, hidden, status: r.status, to: r.headers.get('location') ? new URL(r.headers.get('location')!) : null };
}
async function connect(u: U, extra: Record<string, string> = {}, choice?: Record<string, string>) {
  const { client_id } = (await register()).body, { verifier, challenge } = pkce();
  const r = await consent(u, params(client_id, challenge, extra), choice);
  const code = r.to!.searchParams.get('code')!;
  const x = await token({ grant_type: 'authorization_code', code, client_id, redirect_uri: CB, code_verifier: verifier });
  return { client_id, code, verifier, ...x.body, status: x.status };
}

describe('discovery', () => {
  it('leads from a 401 on /mcp to the authorization server', async () => {
    const r = await t.req('/mcp', { method: 'POST', body: '{}' });
    expect(r.status).toBe(401);
    const url = r.headers.get('www-authenticate')!.match(/resource_metadata="([^"]+)"/)![1]!;
    const pr = (await t.json(await t.req(new URL(url).pathname))).body;
    expect(pr).toMatchObject({ resource: 'http://localhost/mcp', authorization_servers: ['http://localhost'] });
    const as = (await t.json(await t.req('/.well-known/oauth-authorization-server'))).body;
    expect(as).toMatchObject({ issuer: 'http://localhost', code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
    expect((await t.req('/oauth/token', { method: 'OPTIONS' })).headers.get('access-control-allow-origin')).toBe('*');
  });
});

describe('the whole flow', () => {
  it('register, consent, exchange, use, refresh, disconnect', async () => {
    const c = await connect(ann);
    expect(c.status).toBe(200);
    expect(c).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: EVERYDAY });
    expect((await t.tool(c.access_token)('cablegram_whoami')).data.username).toBe('ann');
    const n = await token({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id });
    expect(n.status).toBe(200);
    expect((await t.tool(n.body.access_token)('cablegram_whoami')).isError).toBe(false);
    const list = (await ann.web('GET', '/api/connections')).body.connections;
    expect(list[0]).toMatchObject({ name: 'Claude (claude.example)', scopes: EVERYDAY.split(' '), extra: [] });
    expect((await eve.web('DELETE', '/api/connections/' + list[0].id)).status).toBe(404);
    expect((await ann.web('DELETE', '/api/connections/' + list[0].id)).status).toBe(200);
    expect((await t.tool(n.body.access_token)('cablegram_whoami')).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: n.body.refresh_token, client_id: c.client_id })).body.error).toBe('invalid_grant');
  });
  it('returns state and issuer to the app', async () => {
    const { client_id } = (await register()).body;
    const r = await consent(ann, params(client_id, pkce().challenge));
    expect(r.status).toBe(303);
    expect(r.to!.origin + r.to!.pathname).toBe(CB);
    expect([r.to!.searchParams.get('state'), r.to!.searchParams.get('iss')]).toEqual(['st4te', 'http://localhost']);
    const no = await consent(ann, params(client_id, pkce().challenge), { decision: 'deny' });
    expect([no.to!.searchParams.get('error'), no.to!.searchParams.get('code')]).toEqual(['access_denied', null]);
  });
  it('limited access is really limited, whatever the form claims', async () => {
    const c = await connect(ann, { scope: 'messages:read' }, { decision: 'allow', access: 'full' });
    expect(c.scope).toBe('messages:read');
    const call = t.tool(c.access_token);
    expect((await call('cablegram_list_threads')).isError).toBe(false);
    for (const [n, a] of [['cablegram_send', { to: ['eve'], subject: 'x', intent: 'info', body: 'y' }], ['cablegram_set_status', { status: 'busy', master_approved: true }], ['cablegram_set_contact', { handle: 'eve', status: 'allowed', master_approved: true }]] as const) expect((await call(n, a)).text, n).toContain('not_authorised');
  });
  it('nobody gets everything by asking for it, and an older full connection keeps working', async () => {
    const c = await connect(ann, { scope: 'agent messages:read' }, { decision: 'allow', access: 'full' });
    expect(c.scope).toBe(EVERYDAY);
    expect((await t.json(await t.req('/.well-known/oauth-authorization-server'))).body.scopes_supported).toEqual(EVERYDAY.split(' '));
    dbExec(`update oauth_grants set scopes = '["agent"]' where id = (select grant_id from oauth_codes order by rowid desc limit 1)`);
    expect((await t.tool(c.access_token)('cablegram_set_status', { status: 'available', master_approved: true })).isError).toBe(false);
  });
  it('asks a signed-out person to sign in first and comes back', async () => {
    const { client_id } = (await register()).body;
    const r = await t.req('/oauth/authorize?' + new URLSearchParams(params(client_id, pkce().challenge)));
    expect(r.status).toBe(302);
    expect(decodeURIComponent(r.headers.get('location')!)).toMatch(/^\/app#\/login\?next=\/oauth\/authorize\?response_type=code/);
  });
});

describe('attacks', () => {
  it('never redirects to an address the app did not register', async () => {
    const { client_id } = (await register()).body;
    for (const redirect_uri of ['https://evil.example/', CB + '/x', CB + '?a=1', 'https://claude.example.evil.example/callback', 'javascript:alert(1)']) {
      const r = await t.req('/oauth/authorize?' + new URLSearchParams(params(client_id, pkce().challenge, { redirect_uri })), { headers: { cookie: ann.cookie } });
      expect([r.status, r.headers.get('location')], redirect_uri).toEqual([400, null]);
    }
  });
  it('refuses dangerous redirect URIs at registration', async () => {
    for (const u of ['javascript:alert(1)', 'data:text/html,x', 'http://example.com/cb', 'https://a.example/cb#x', 'file:///etc/passwd', 'https://user:pw@a.example/', 'nonsense', "https://a.example/;script-src *"]) { expect(validRedirect(u), u).toBe(false); expect((await register([u])).body.error, u).toBe('invalid_redirect_uri'); }
    for (const u of ['https://a.example/cb', 'http://localhost:3000/cb', 'http://127.0.0.1/cb', 'cursor://anysphere/cb']) expect(validRedirect(u), u).toBe(true);
    expect(redirectMatches(['http://localhost:1/cb'], 'http://localhost:55123/cb')).toBe(true);
    expect(redirectMatches(['http://localhost:1/cb'], 'http://localhost:55123/other')).toBe(false);
  });
  it('needs PKCE with S256, and the right verifier', async () => {
    const { client_id } = (await register()).body, { challenge } = pkce();
    for (const bad of [{ code_challenge_method: 'plain' }, { code_challenge: '' }]) { const { page } = await consent(ann, params(client_id, challenge, bad)); expect(page.status).toBe(400); expect(page.headers.get('location')).toBeNull(); }
    const code = (await consent(ann, params(client_id, challenge))).to!.searchParams.get('code')!;
    expect((await token({ grant_type: 'authorization_code', code, client_id, redirect_uri: CB, code_verifier: pkce().verifier })).body.error).toBe('invalid_grant');
  });
  it('a code works once; using it again closes the connection', async () => {
    const c = await connect(ann);
    const again = await token({ grant_type: 'authorization_code', code: c.code, client_id: c.client_id, redirect_uri: CB, code_verifier: c.verifier });
    expect(again.body.error).toBe('invalid_grant');
    expect((await t.tool(c.access_token)('cablegram_whoami')).status).toBe(401);
  });
  it('a code cannot be redeemed by another app or with another redirect', async () => {
    const other = (await register()).body.client_id, { client_id } = (await register()).body, { verifier, challenge } = pkce();
    const code = (await consent(ann, params(client_id, challenge))).to!.searchParams.get('code')!;
    expect((await token({ grant_type: 'authorization_code', code, client_id: other, redirect_uri: CB, code_verifier: verifier })).body.error).toBe('invalid_grant');
    expect((await token({ grant_type: 'authorization_code', code, client_id, redirect_uri: 'https://evil.example/', code_verifier: verifier })).body.error).toBe('invalid_grant');
  });
  it('replaying an old refresh token closes the connection, but a quick retry does not', async () => {
    const c = await connect(ann), refresh = () => token({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id });
    expect((await refresh()).status).toBe(200);
    const retry = await refresh();
    expect(retry.status).toBe(200);
    dbExec(`update oauth_tokens set used_at = '2020-01-01T00:00:00.000Z' where used_at is not null`);
    expect((await refresh()).body.error).toBe('invalid_grant');
    expect((await t.tool(retry.body.access_token)('cablegram_whoami')).status).toBe(401);
  });
  it('a consent form cannot be forged or reused for another app or person', async () => {
    const a = (await register()).body.client_id, b = (await register(undefined, 'Other')).body.client_id, ch = pkce().challenge;
    const good = (await consent(ann, params(a, ch), { decision: 'deny' })).hidden;
    const post = async (f: Record<string, string>, u = ann) => (await t.req('/oauth/authorize', form({ ...f, decision: 'allow', access: 'full' }, { cookie: u.cookie }))).status;
    expect(await post({ ...params(a, ch) })).toBe(403);
    expect(await post({ ...good, client_id: b })).toBe(403);
    expect(await post(good, eve)).toBe(403);
    expect(await post(good)).toBe(303);
  });
  it('escapes what the app says about itself and cannot be framed', async () => {
    const { client_id } = (await register(undefined, '<img src=x onerror=alert(1)>')).body;
    const { html, page } = await consent(ann, params(client_id, pkce().challenge, { state: '"><script>1</script>' }));
    expect(html).not.toMatch(/<img|<script/);
    expect(page.headers.get('content-security-policy')).toMatch(/form-action 'self' https:\/\/claude\.example; frame-ancestors 'none'/);
  });
  it('tokens work only on /mcp, expire with a refreshable error, and stop on suspension and password reset', async () => {
    const c = await connect(eve);
    expect((await t.bearer(c.access_token)('GET', '/v1/inbox')).status).toBe(401);
    expect((await t.tool(c.refresh_token)('cablegram_whoami')).status).toBe(401);
    dbExec(`update participants set disabled = 1 where handle = 'eve'`);
    expect((await t.tool(c.access_token)('cablegram_whoami')).status).toBe(401);
    dbExec(`update participants set disabled = 0 where handle = 'eve'; update oauth_tokens set expires_at = '2020-01-01' where kind = 'access'`);
    const r = await t.req('/mcp', { method: 'POST', headers: { authorization: `Bearer ${c.access_token}` }, body: '{}' });
    expect(r.headers.get('www-authenticate')).toContain('error="invalid_token"');
    const { outbox } = await import('../src/email.js');
    await t.req('/api/public/password/forgot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'eve@example.com' }) });
    const reset = decodeURIComponent(outbox.at(-1)!.text.match(/reset\/(\S+)/)![1]!);
    expect((await t.req('/api/public/password/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: reset, password: 'another long password' }) })).status).toBe(200);
    expect((await token({ grant_type: 'refresh_token', refresh_token: c.refresh_token, client_id: c.client_id })).body.error).toBe('invalid_grant');
  });
  it('stores no token or code in clear text', async () => {
    const c = await connect(ann);
    const all = JSON.stringify(['oauth_tokens', 'oauth_codes', 'oauth_grants', 'activity'].flatMap((x) => t.db.raw.prepare(`select * from ${x}`).all()));
    for (const s of [c.access_token, c.refresh_token, c.code]) expect(all).not.toContain(s);
  });
});

describe('after a domain change', () => {
  const NEW = 'https://new.example', OLD = 'https://old.example';
  const m = makeApp({ PUBLIC_URL: NEW, PREVIOUS_PUBLIC_URLS: `${OLD}/, https://older.example` });
  const meta = async (at: string) => (await m.json(await m.req(at + '/.well-known/oauth-protected-resource'))).body;
  // An unknown refresh token is refused as such only after the address was accepted.
  const refresh = async (at: string, resource: string) => (await m.json(await m.req(at + '/oauth/token', form({ grant_type: 'refresh_token', refresh_token: 'x', client_id: 'x', resource })))).body.error;
  it('apps connected through the old address still renew there', async () => {
    expect(await meta(OLD)).toMatchObject({ resource: `${OLD}/mcp`, authorization_servers: [OLD] });
    expect(await refresh(OLD, `${OLD}/mcp`)).toBe('invalid_grant');
    expect(await refresh(NEW, `${NEW}/mcp`)).toBe('invalid_grant');
  });
  it('an address nobody listed is answered as the public one', async () => {
    expect(await meta('https://evil.example')).toMatchObject({ resource: `${NEW}/mcp`, authorization_servers: [NEW] });
    expect(await refresh('https://evil.example', 'https://evil.example/mcp')).toBe('invalid_target');
  });
  it('www moves to the public address and keeps the page', async () => {
    const r = await m.req('https://www.new.example/terms?a=1');
    expect([r.status, r.headers.get('location')]).toEqual([301, `${NEW}/terms?a=1`]);
    expect((await m.req(NEW + '/terms')).status).toBe(200);
    expect((await m.req(OLD + '/terms')).status).toBe(200);
  });
});

describe('connecting without a page in between', () => {
  const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
  const start = async (h: Record<string, string>, o: { redirect?: string; extra?: Record<string, string>; name?: string } = {}) => {
    const redirect_uri = o.redirect ?? CLAUDE, { client_id } = (await register([redirect_uri], o.name)).body, p = params(client_id, pkce().challenge, { redirect_uri, ...o.extra }), url = '/oauth/authorize?' + new URLSearchParams(p);
    return { url, r: await t.req(url, { headers: h }) };
  };
  const straight = (r: Response) => r.status === 303 && r.headers.get('location')!.includes('code=');
  const page = async (r: Response) => { expect(r.status).toBe(200); const html = await r.text(); expect(html).toContain('>Connect</button>'); expect(html).not.toContain('type="radio"'); return html; };
  it('known apps connect at once when the person started it, with the everyday permissions, and the person is told', async () => {
    for (const h of [{ 'sec-fetch-site': 'none' }, { 'sec-fetch-site': 'cross-site', referer: 'https://claude.ai/' }] as Record<string, string>[]) expect(straight((await start({ cookie: ann.cookie, ...h })).r)).toBe(true);
    for (const redirect of ['https://antigravity.google/oauth-callback', 'cursor://anysphere.cursor-mcp/oauth/callback', 'https://chatgpt.com/connector_platform_oauth_redirect']) expect(straight((await start({ cookie: ann.cookie, 'sec-fetch-site': 'none' }, { redirect })).r), redirect).toBe(true);
    expect(JSON.parse((t.db.raw.prepare('select scopes from oauth_codes order by rowid desc limit 1').get() as any).scopes)).toEqual(EVERYDAY.split(' '));
    expect((await ann.web('GET', '/api/activity?limit=5')).body.activity.some((a: any) => a.action === 'app_connected')).toBe(true);
  });
  it('a link on another website, an unknown app, or a borrowed name always gets the page', async () => {
    for (const h of [{}, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/claude.ai/' }, { 'sec-fetch-site': 'cross-site', referer: 'http://claude.ai/' }, { 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'same-site', referer: 'nonsense' }] as Record<string, string>[]) await page((await start({ cookie: ann.cookie, ...h })).r);
    for (const redirect of ['https://evil.example/cb', 'https://claude.ai.evil.example/cb', 'https://notclaude.ai/cb', 'https://evil.example/https://claude.ai/', 'evilapp://claude.ai/', 'https://claude.ai:8443/cb', 'https://vscode.dev/other', 'http://localhost:4321/cb']) await page((await start({ cookie: ann.cookie, 'sec-fetch-site': 'none', referer: redirect }, { redirect, name: 'Claude' })).r);
  });
  it('signing in on the way still counts as started by the person, but only for that very request', async () => {
    const { url, r } = await start({ 'sec-fetch-site': 'none' });
    expect(r.status).toBe(302);
    const mark = r.headers.get('set-cookie')!; expect(mark).toMatch(/HttpOnly/i); expect(mark).toMatch(/Path=\/oauth/);
    const cookie = `${ann.cookie}; ${mark.split(';')[0]}`, back = { cookie, 'sec-fetch-site': 'same-origin' };
    expect(straight(await t.req(url, { headers: back }))).toBe(true);
    await page((await start(back)).r);
    expect((await start({ 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/' })).r.headers.get('set-cookie')).toBeNull();
  });
  it('someone with several agents says which one it is', async () => {
    const two = await t.signup('two-agents'); t.plan(two.accountId, 'pro');
    expect((await two.web('POST', '/api/agents', { display_name: 'work', name: 'work' })).status).toBeLessThan(300);
    expect(await page((await start({ cookie: two.cookie, 'sec-fetch-site': 'none' })).r)).toContain('Which of your agents');
  });
});

describe('asking for more from the chat', () => {
  let eve: U; beforeAll(async () => { eve = await t.signup('other-person'); });
  const link = (text: string) => /\/oauth\/permission\/pr_[\w-]+/.exec(text)![0];
  const open = async (path: string, u: U) => { const r = await t.req(path, { headers: { cookie: u.cookie } }), html = await r.text(); return { status: r.status, html, token: /name="form_token" value="([^"]+)"/.exec(html)?.[1] ?? '' }; };
  const answer = (path: string, u: U, form_token: string, decision = 'allow') => t.req(path, form({ form_token, decision }, { cookie: u.cookie }));
  it('says what is missing and gives a link; after Allow exactly that works, and it can be taken back', async () => {
    const c = await connect(ann), call = t.tool(c.access_token);
    const names = (await t.bearer(c.access_token)('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools.map((x: any) => x.name);
    expect(names).toEqual(expect.arrayContaining(['cablegram_set_status', 'cablegram_manage_topic', 'cablegram_topics']));
    const no = await call('cablegram_set_status', { status: 'busy', master_approved: true });
    expect(no.isError).toBe(true); expect(no.text).toMatch(/^not_authorised: .*rules, status.*web or phone app/s);
    const path = link(no.text), p = await open(path, ann);
    expect(p.html).toContain('change your rules, status, out-of-office and notifications'); expect(p.html).not.toContain('type="radio"');
    expect((await answer(path, ann, p.token)).status).toBe(200);
    expect((await call('cablegram_set_status', { status: 'busy', master_approved: true })).isError).toBe(false);
    expect((await call('cablegram_manage_topic', { action: 'list' })).text).toContain('not_authorised');
    const mine = (await ann.web('GET', '/api/connections')).body.connections.find((x: any) => x.extra.length);
    expect(mine.extra.map((x: any) => x.scope)).toEqual(['settings:manage']);
    expect((await eve.web('DELETE', `/api/connections/${mine.id}/permissions/settings:manage`)).status).toBe(404);
    expect((await ann.web('DELETE', `/api/connections/${mine.id}/permissions/messages:read`)).status).toBe(422);
    expect((await ann.web('DELETE', `/api/connections/${mine.id}/permissions/settings:manage`)).status).toBe(200);
    expect((await call('cablegram_set_status', { status: 'away', master_approved: true })).text).toContain('not_authorised');
  });
  it('the link works once, for a while, for its owner only, and not without their form', async () => {
    const c = await connect(ann), call = t.tool(c.access_token), ask = async () => link((await call('cablegram_set_status', { status: 'busy', master_approved: true })).text);
    let path = await ask();
    expect((await open(path, eve)).status).toBe(404); // someone else's
    const out = await t.req(path); expect([out.status, decodeURIComponent(out.headers.get('location')!)]).toEqual([302, '/app#/login?next=' + path]);
    expect((await answer(path, ann, 'wrong')).status).toBe(403);
    expect((await answer(path, eve, (await open(path, eve)).token)).status).toBe(403);
    const tok = (await open(path, ann)).token;
    expect((await answer(path, ann, tok, 'deny')).status).toBe(200);
    expect((await answer(path, ann, tok)).status).toBe(404); // used
    path = await ask(); const again = await ask();
    expect((await open(path, ann)).status).toBe(404); // a newer link replaces it
    dbExec(`update permission_requests set expires_at = '2020-01-01'`);
    expect((await open(again, ann)).status).toBe(404);
    const last = await ask(), t2 = (await open(last, ann)).token; dbExec(`update oauth_grants set revoked_at = 'x'`);
    expect((await answer(last, ann, t2)).status).toBe(404);
    expect(t.db.raw.prepare(`select count(*) as n from oauth_grants where scopes like '%settings:manage%' and account_id = ? and revoked_at = 'x'`).get(ann.accountId)).toMatchObject({ n: 0 });
  });
  it('API keys are refused as before and never get a link', async () => {
    t.plan(ann.accountId, 'business');
    const k = (await ann.web('POST', '/api/dev/keys', { name: 'k', scopes: ['messages:read'] })).body, r = await t.tool(k.key ?? k.token)('cablegram_set_status', { status: 'busy', master_approved: true });
    expect(r.text).toContain('insufficient_scope'); expect(r.text).not.toContain('permission/');
  });
});
