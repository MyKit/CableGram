import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeApp } from './helpers.js';

const SOCIAL = { GOOGLE_CLIENT_ID: 'g-id', GOOGLE_CLIENT_SECRET: 'g-secret', GITHUB_CLIENT_ID: 'h-id', GITHUB_CLIENT_SECRET: 'h-secret', PUBLIC_URL: 'https://chat.example.com' };
type Who = { sub: string; email: string; verified?: boolean; name?: string };
/** Plays Google and GitHub; `calls` records what the server sent them. */
function providers(who: Who) {
  const calls: { url: string; body: string }[] = [];
  vi.stubGlobal('fetch', async (u: any, init: any = {}) => {
    const url = String(u); calls.push({ url, body: String(init.body ?? '') });
    const j = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
    if (url.includes('/token') || url.includes('access_token')) return j({ access_token: 'at' });
    if (url.includes('userinfo')) return j({ sub: who.sub, email: who.email, email_verified: who.verified !== false, name: who.name ?? 'New Person' });
    if (url.endsWith('/user')) return j({ id: Number(who.sub), login: 'octo', name: null });
    if (url.endsWith('/user/emails')) return j([{ email: 'other@example.com', primary: false, verified: true }, { email: who.email, primary: true, verified: who.verified !== false }]);
    return new Response('{}', { status: 404 });
  });
  return calls;
}
const setCookie = (r: Response) => r.headers.getSetCookie().map((x) => x.split(';')[0]!).filter((x) => !x.endsWith('=')).join('; ');
async function flow(t: ReturnType<typeof makeApp>, p: 'google' | 'github', opts: { cookie?: string; query?: string; state?: string; dropCookie?: boolean } = {}) {
  const s = await t.req(`/auth/${p}/start${opts.query ?? ''}`);
  const to = new URL(s.headers.get('location')!);
  const r = await t.req(`/auth/${p}/callback?code=abc&state=${opts.state ?? to.searchParams.get('state')}`, { headers: opts.dropCookie ? {} : { cookie: [setCookie(s), opts.cookie].filter(Boolean).join('; ') } });
  return { to, r, location: r.headers.get('location') ?? '', session: setCookie(r).split('; ').filter((x) => /app_session=/.test(x)).join('; '), finish: setCookie(r).split('; ').filter((x) => /finish=/.test(x)).join('; ') };
}
const post = (t: ReturnType<typeof makeApp>, path: string, body: unknown, cookie = '') => t.req(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'cablegram', cookie }, body: JSON.stringify(body) });
const tokenIn = (loc: string) => loc.match(/#\/finish\/([^?]+)/)![1]!;
afterEach(() => vi.unstubAllGlobals());

describe('continue with Google and GitHub', () => {
  it('is hidden and closed until both keys of a provider are set', async () => {
    const t = makeApp({ GOOGLE_CLIENT_ID: 'only-half' });
    expect(((await (await t.req('/api/config')).json()) as any).social).toEqual([]);
    expect((await t.req('/auth/google/start')).status).toBe(404);
  });

  it('creates an account after username and consent, with a confirmed email and PKCE', async () => {
    const t = makeApp(SOCIAL), calls = providers({ sub: '1', email: 'New@Example.com' });
    const f = await flow(t, 'google');
    expect(f.to.origin + f.to.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(f.to.searchParams.get('redirect_uri')).toBe('https://chat.example.com/auth/google/callback');
    expect(f.to.searchParams.get('code_challenge_method')).toBe('S256');
    expect(calls[0]!.body).toContain('code_verifier=');
    const token = tokenIn(f.location);
    expect(f.session).toBe(''); // not signed in yet
    expect(await (await post(t, '/api/public/social/pending', { token }, f.finish)).json()).toMatchObject({ email: 'new@example.com', needs: 'username' });
    expect((await post(t, '/api/public/social/finish', { token, username: 'newbie' }, f.finish)).status).toBe(400); // no consent
    // The email comes from Google, never from the form.
    const made = await post(t, '/api/public/social/finish', { token, username: 'newbie', accept_terms: true, email: 'victim@example.com' }, f.finish);
    expect(made.status).toBe(201);
    expect(((await made.json()) as any).account.email).toBe('new@example.com');
    const row = t.db.raw.prepare(`select a.email, m.email_verified_at as v from accounts a join account_meta m on m.account_id = a.id`).get() as any;
    expect(row.email).toBe('new@example.com'); expect(row.v).toBeTruthy();
    expect((await post(t, '/api/public/social/finish', { token, username: 'again', accept_terms: true }, f.finish)).status).toBe(400); // single use
    // Next time it signs straight in.
    const again = await flow(t, 'google');
    expect(again.location).toBe('/app#/chats');
    expect((await t.web(again.session)('GET', '/api/session')).body.email).toBe('new@example.com');
  });

  it('never opens an unconfirmed account that merely has the same email: its password is needed', async () => {
    const t = makeApp(SOCIAL); const a = await t.signup('ann');
    providers({ sub: '77', email: 'ann@example.com' });
    const f = await flow(t, 'github'), token = tokenIn(f.location);
    expect(await (await post(t, '/api/public/social/pending', { token }, f.finish)).json()).toMatchObject({ needs: 'password', provider: 'github' });
    expect((await post(t, '/api/public/social/finish', { token, password: 'wrong password' }, f.finish)).status).toBe(401);
    expect((await post(t, '/api/public/social/finish', { token, username: 'other', accept_terms: true }, f.finish)).status).toBe(400);
    expect((await post(t, '/api/public/social/finish', { token, password: 'correct horse battery' }, f.finish)).status).toBe(200);
    expect((await a.web('GET', '/api/social')).body).toMatchObject({ has_password: true, connected: [{ provider: 'github' }] });
  });

  it('joins an account whose email is confirmed', async () => {
    const t = makeApp(SOCIAL); const a = await t.signup('ann');
    t.db.raw.prepare(`update account_meta set email_verified_at = 'x' where account_id = ?`).run(a.accountId);
    providers({ sub: '5', email: 'ann@example.com' });
    const f = await flow(t, 'google');
    expect((await t.web(f.session)('GET', '/api/session')).body.agent.handle).toBe('ann');
  });

  it('refuses unconfirmed provider emails, foreign answers and suspended accounts', async () => {
    const t = makeApp(SOCIAL); const a = await t.signup('ann');
    providers({ sub: '5', email: 'ann@example.com', verified: false });
    expect((await flow(t, 'google')).location).toContain('email_not_verified');
    expect((await flow(t, 'github')).location).toContain('email_not_verified');
    providers({ sub: '5', email: 'ann@example.com' });
    expect((await flow(t, 'google', { state: 'st_forged' })).location).toContain('expired');
    expect((await flow(t, 'google', { dropCookie: true })).location).toContain('expired');
    t.db.raw.prepare(`update account_meta set email_verified_at = 'x' where account_id = ?`).run(a.accountId);
    t.db.raw.prepare(`update participants set disabled = 1 where account_id = ?`).run(a.accountId);
    const f = await flow(t, 'google');
    expect(f.location).toContain('account_suspended'); expect(f.session).toBe('');
  });

  it('only continues to our own consent page', async () => {
    const t = makeApp(SOCIAL); const a = await t.signup('ann'); providers({ sub: '5', email: 'ann@example.com' });
    t.db.raw.prepare(`update account_meta set email_verified_at = 'x' where account_id = ?`).run(a.accountId);
    expect((await flow(t, 'google', { query: '?next=' + encodeURIComponent('https://evil.example') })).location).toBe('/app#/chats');
    expect((await flow(t, 'google', { query: '?next=' + encodeURIComponent('/oauth/authorize?client_id=x') })).location).toBe('/oauth/authorize?client_id=x');
  });

  it('connects from settings, keeps the last way in, and lets a passwordless owner set one', async () => {
    const t = makeApp(SOCIAL); const a = await t.signup('ann'), b = await t.signup('bob');
    providers({ sub: '9', email: 'work@example.com' });
    const start = await t.req('/api/social/google/connect', { method: 'POST', headers: { cookie: a.cookie, 'x-requested-with': 'cablegram', 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse battery' }) });
    const state = new URL(((await start.json()) as any).url).searchParams.get('state');
    // Someone else's session cannot finish it.
    expect((await t.req(`/auth/google/callback?code=x&state=${state}`, { headers: { cookie: `${setCookie(start)}; ${b.cookie}` } })).headers.get('location')).toContain('expired');
    expect((await t.req(`/auth/google/callback?code=x&state=${state}`, { headers: { cookie: `${setCookie(start)}; ${a.cookie}` } })).headers.get('location')).toContain('social=connected');
    expect((await a.web('DELETE', '/api/social/google')).status).toBe(200);

    providers({ sub: '10', email: 'solo@example.com' });
    const f = await flow(t, 'google'), token = tokenIn(f.location);
    const made = await post(t, '/api/public/social/finish', { token, username: 'solo', accept_terms: true }, f.finish);
    const solo = t.web(setCookie(made));
    expect((await solo('DELETE', '/api/social/google')).body.error.code).toBe('only_way_in');
    t.db.raw.exec(`update sessions set created_at = '2020-01-01T00:00:00.000Z'`);
    expect((await solo('POST', '/api/account/password', { next: 'a brand new password' })).body.error.code).toBe('sign_in_again');
    t.db.raw.exec(`update sessions set created_at = '${new Date().toISOString()}'`);
    expect((await solo('POST', '/api/account/password', { next: 'a brand new password' })).status).toBe(200);
    expect((await solo('DELETE', '/api/social/google')).status).toBe(200);
    expect((await solo('DELETE', '/api/account', { password: '' })).status).toBe(401); // a password exists now, so it is asked for
    expect((await solo('DELETE', '/api/account', { password: 'a brand new password' })).status).toBe(200);
  });

  it('a form cannot claim another administrator address; a proven identity can', async () => {
    const t = makeApp({ ...SOCIAL, SUPERADMIN_EMAILS: 'boss@example.com, second@example.com' });
    await t.signup('boss'); // the first administrator starts the server
    await expect(t.signup('second')).rejects.toThrow('prove_email');
    providers({ sub: '3', email: 'second@example.com' });
    const f = await flow(t, 'google'), token = tokenIn(f.location);
    const made = await post(t, '/api/public/social/finish', { token, username: 'second', accept_terms: true }, f.finish);
    expect((await t.web(setCookie(made))('GET', '/api/session')).body.role).toBe('superadmin');
    // The sign-up form cannot pretend to be a provider.
    const fake = await post(t, '/api/signup', { email: 'x@example.com', username: 'xuser', accept_terms: true, social: { provider: 'google', subject: '1' } });
    expect(fake.status).toBe(400);
  });
});
