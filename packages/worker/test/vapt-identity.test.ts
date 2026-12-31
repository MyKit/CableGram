/** Identity and session penetration test. Every test asserts the SECURE behaviour: a failing test is an open hole. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { makeApp } from './helpers.js';
import { outbox } from '../src/email.js';

type T = ReturnType<typeof makeApp>;
const PW = 'attacker knows this', NEW = 'the owner chose this one';
const VERIFIED = { REQUIRE_EMAIL_VERIFICATION: 'true', PUBLIC_URL: 'http://localhost' };
const LOCAL = { PUBLIC_URL: 'http://localhost' };
const post = (t: T, path: string, body: unknown, h: Record<string, string> = {}) => t.req(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'cablegram', ...h }, body: JSON.stringify(body) });
const register = (t: T, email: string, username: string, password = PW, extra: object = {}) => post(t, '/api/signup', { email, username, password, accept_terms: true, ...extra });
const mails = (to: string) => outbox.filter((m) => m.to === to);
const last = (to: string) => mails(to).at(-1)!;
const cookieOf = (r: Response) => (r.headers.get('set-cookie') ?? '').split(';')[0]!;
const resetToken = (m: any) => decodeURIComponent(/#\/reset\/([^\s]+)/.exec(m.action.url)![1]!);
const login = (t: T, email: string, password: string) => post(t, '/api/login', { email, password });
async function resetByMail(t: T, email: string, password = NEW) {
  expect((await post(t, '/api/public/password/forgot', { email })).status).toBe(200);
  expect((await post(t, '/api/public/password/reset', { token: resetToken(last(email)), password })).status).toBe(200);
}
const slow = (db: any): any => {
  const wait = () => new Promise((r) => setTimeout(r, 2));
  const wrap = (s: any): any => ({ inner: s, bind: (...a: unknown[]) => wrap(s.bind(...a)), first: async () => { await wait(); return s.first(); }, all: async () => { await wait(); return s.all(); }, run: async () => { await wait(); return s.run(); } });
  return { __base: db, raw: db.raw, prepare: (q: string) => wrap(db.prepare(q)), batch: async (l: any[]) => { await wait(); return db.batch(l.map((x) => x.inner)); } };
};
// ---- OAuth client ----
const CB = 'https://app.example/cb';
const form = (b: Record<string, string>, h: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...h }, body: new URLSearchParams(b).toString() });
async function authorize(t: T, cookie: string, pickAgent?: string) {
  const client_id = (await t.json(await post(t, '/oauth/register', { client_name: 'App', redirect_uris: [CB] }))).body.client_id as string;
  const verifier = randomBytes(32).toString('base64url'), code_challenge = createHash('sha256').update(verifier).digest('base64url');
  const p = { response_type: 'code', client_id, redirect_uri: CB, code_challenge, code_challenge_method: 'S256' };
  const html = await (await t.req('/oauth/authorize?' + new URLSearchParams(p), { headers: { cookie } })).text();
  const form_token = /name="form_token" value="([^"]+)"/.exec(html)![1]!;
  const agent = pickAgent ? new RegExp(`<option value="([^"]+)">${pickAgent}<`).exec(html)![1]! : '';
  const r = await t.req('/oauth/authorize', form({ ...p, form_token, decision: 'allow', access: 'full', agent }, { cookie }));
  const code = new URL(r.headers.get('location')!).searchParams.get('code')!;
  return { redeem: async () => t.json(await t.req('/oauth/token', form({ grant_type: 'authorization_code', code, client_id, redirect_uri: CB, code_verifier: verifier }))) };
}
// ---- Google stand-in ----
const SOCIAL = { GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 's' };
const PW_SELF = 'correct horse battery';
async function google(t: T, sub: string, email: string, cookie = '', start = '') {
  vi.stubGlobal('fetch', async (u: any) => new Response(JSON.stringify(String(u).includes('userinfo') ? { sub, email, email_verified: true, name: 'X' } : { access_token: 'at' })));
  const jar = (r: Response) => r.headers.getSetCookie().map((x) => x.split(';')[0]!).filter((x) => !x.endsWith('='));
  const s = start ? await post(t, start, { password: PW_SELF }, { cookie }) : await t.req('/auth/google/start');
  const to = new URL(start ? ((await s.clone().json()) as any).url : s.headers.get('location')!);
  const r = await t.req(`/auth/google/callback?code=x&state=${to.searchParams.get('state')}`, { headers: { cookie: [...jar(s), cookie].filter(Boolean).join('; ') } });
  return { location: r.headers.get('location') ?? '', session: jar(r).filter((x) => /app_session=/.test(x)).join('; ') };
}
afterEach(() => vi.unstubAllGlobals());

describe('account pre-hijacking', () => {
  it('ID-01 the password a stranger set before the owner arrived stops working once the owner signs in by code', async () => {
    const t = makeApp(VERIFIED), email = 'victim1@corp.example';
    expect((await register(t, email, 'squatter')).status).toBe(201); // attacker
    // The owner presses "Email me a code instead", twice: the first code only confirms the address.
    for (let i = 0; i < 2; i++) { await post(t, '/api/public/code/request', { email }); const r = await post(t, '/api/public/code/login', { email, code: (last(email) as any).code }); expect(r.status).toBe(200); }
    expect((await login(t, email, PW)).status).toBe(401);
  });
  it('ID-01b the same against the administrator address gives no superadmin session', async () => {
    const t = makeApp(VERIFIED), email = 'boss@example.com';
    await register(t, email, 'squatboss');
    await post(t, '/api/public/code/request', { email }); await post(t, '/api/public/code/login', { email, code: (last(email) as any).code });
    const r = await login(t, email, PW);
    const admin = r.status === 200 ? (await t.web(cookieOf(r))('GET', '/api/admin/settings')).status : 401;
    expect(admin).not.toBe(200);
  });
  it('ID-02 community edition: nobody becomes superadmin by typing the administrator address', async () => {
    const t = makeApp({ REQUIRE_EMAIL_VERIFICATION: undefined, EDITION: 'community', PUBLIC_URL: 'http://localhost' });
    const r = await register(t, 'boss@example.com', 'mallory');
    expect((await t.web(cookieOf(r))('GET', '/api/admin/customers')).status).not.toBe(200);
  });
});

describe('what survives a password reset', () => {
  const world = async () => { const t = makeApp({ ...LOCAL, ...SOCIAL }), a = await t.signup('ann'); return { t, a }; };
  it('ID-03a the agent token', async () => {
    const { t, a } = await world(); expect((await a.api('GET', '/v1/me')).status).toBe(200);
    await resetByMail(t, 'ann@example.com');
    expect((await a.api('GET', '/v1/inbox')).status).toBe(401);
  });
  it('ID-03b tokens of extra agents and API keys', async () => {
    const { t, a } = await world(); t.plan(a.accountId, 'business');
    const extra = (await a.web('POST', '/api/agents', { name: 'spare' })).body.token, key = (await a.web('POST', '/api/dev/keys', { name: 'k' })).body.key;
    expect(extra && key).toBeTruthy(); expect((await t.bearer(key)('GET', '/v1/inbox')).status).toBe(200);
    await resetByMail(t, 'ann@example.com');
    expect([(await t.bearer(extra)('GET', '/v1/inbox')).status, (await t.bearer(key)('GET', '/v1/inbox')).status]).toEqual([401, 401]);
  });
  it('ID-03c a Google identity that an intruder connected', async () => {
    const { t, a } = await world();
    expect((await google(t, 'evil-sub', 'evil@gmail.example', a.cookie, '/api/social/google/connect')).location).toContain('social=connected');
    vi.unstubAllGlobals(); await resetByMail(t, 'ann@example.com');
    const back = await google(t, 'evil-sub', 'evil@gmail.example');
    expect((await t.req('/api/session', { headers: { cookie: back.session } })).status).toBe(401);
  });
  it('ID-03d an app approved just before but redeemed after', async () => {
    const { t, a } = await world(), app = await authorize(t, a.cookie);
    await resetByMail(t, 'ann@example.com');
    const r = await app.redeem();
    const mcp = r.status === 200 ? (await t.bearer(r.body.access_token)('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status : 401;
    expect(mcp).toBe(401);
  });
  it('ID-03e other reset links that were sent earlier', async () => {
    const { t } = await world(), email = 'ann@example.com';
    await post(t, '/api/public/password/forgot', { email }); const old = resetToken(last(email));
    await resetByMail(t, email);
    expect((await post(t, '/api/public/password/reset', { token: old, password: PW })).status).toBe(400);
  });
  it('ID-04 changing the password in Settings disconnects apps, as a reset does', async () => {
    const { t, a } = await world(), tok = (await (await authorize(t, a.cookie)).redeem()).body.access_token;
    expect((await a.web('POST', '/api/account/password', { current: 'correct horse battery', next: NEW })).status).toBe(200);
    expect((await t.bearer(tok)('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
  });
});

describe('CSRF and redirects', () => {
  it('ID-05 another site cannot sign a visitor in to the attacker\'s account with a plain form', async () => {
    const t = makeApp(LOCAL); await t.signup('mal');
    // <form enctype="text/plain"> with one field: name={"email":...,"x":"  value="}
    const r = await t.req('/api/login', { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, body: '{"email":"mal@example.com","password":"correct horse battery","x":"="}' });
    expect(r.headers.get('set-cookie')).toBeNull();
  });
  it('ID-06 a self-registered app cannot turn /oauth/authorize into a redirect without the person agreeing', async () => {
    const t = makeApp(LOCAL), evil = 'https://phish.example/login';
    const id = (await t.json(await post(t, '/oauth/register', { redirect_uris: [evil] }))).body.client_id;
    const r = await t.req('/oauth/authorize?' + new URLSearchParams({ client_id: id, redirect_uri: evil, response_type: 'x' }));
    expect(r.headers.get('location') ?? '').not.toContain('phish.example');
  });
  it('ID-07 a "finish sign-up" link made in one browser does not work in another', async () => {
    const t = makeApp({ ...LOCAL, ...SOCIAL });
    const token = /finish\/([^?]+)/.exec((await google(t, 'evil-sub', 'evil@gmail.example')).location)![1]!;
    vi.unstubAllGlobals(); // the victim opens the attacker's link: no cookie of that flow
    const r = await post(t, '/api/public/social/finish', { token, username: 'innocent', accept_terms: true });
    expect(r.status).not.toBe(201);
  });
});

describe('agent tokens', () => {
  it('ID-08 the token of an extra agent cannot mint the main agent token and outlive its own removal', async () => {
    const t = makeApp(LOCAL), a = await t.signup('ann'); t.plan(a.accountId, 'business');
    const extra = (await a.web('POST', '/api/agents', { name: 'spare' })).body.token;
    const got = await t.bearer(extra)('POST', '/v1/me/rotate-token');
    const id = (t.db.raw.prepare('select id from destinations').get() as any).id;
    expect((await a.web('DELETE', `/api/agents/${id}`)).status).toBe(200);
    expect((await t.bearer(extra)('GET', '/v1/me')).status).toBe(401);
    expect(got.status === 200 ? (await t.bearer(got.body.token)('GET', '/v1/inbox')).status : 401).toBe(401);
  });
  it('ID-09 an app connected as an extra agent does not become the main agent when that agent is removed', async () => {
    const t = makeApp(LOCAL), a = await t.signup('ann'); t.plan(a.accountId, 'business');
    await a.web('POST', '/api/agents', { name: 'spare' });
    const tok = (await (await authorize(t, a.cookie, 'spare')).redeem()).body.access_token;
    const id = (t.db.raw.prepare('select id from destinations').get() as any).id;
    await a.web('DELETE', `/api/agents/${id}`);
    expect((await t.bearer(tok)('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
  });
});

describe('limits', () => {
  it('ID-10 one IPv6 /64 is one visitor for the sign-up limit', async () => {
    const t = makeApp(LOCAL), out: number[] = [];
    for (let i = 1; i <= 7; i++) out.push((await post(t, '/api/signup', { email: `u${i}@x.example`, username: `user${i}`, password: PW, accept_terms: true }, { 'cf-connecting-ip': `2001:db8:1:2::${i}` })).status);
    expect(out).toContain(429);
  });
  it('ID-11 one mailbox gets a bounded number of reset mails an hour', async () => {
    const t = makeApp(LOCAL), email = 'bombed@example.com'; await t.signup('bombed');
    const before = mails(email).length; outbox.length = 0;
    for (let i = 0; i < 30; i++) await post(t, '/api/public/password/forgot', { email });
    expect(before).toBeGreaterThan(0); expect(mails(email).length).toBeLessThanOrEqual(10);
  });
  it('ID-12 wrong codes from strangers do not lock the owner out of code sign-in', async () => {
    const t = makeApp(VERIFIED), email = 'locked@example.com'; await register(t, email, 'locked');
    await post(t, '/api/public/verify-email', { email, code: (last(email) as any).code });
    for (let i = 0; i < 40; i++) await post(t, '/api/public/code/login', { email, code: '000000' });
    await post(t, '/api/public/code/request', { email });
    expect((await post(t, '/api/public/code/login', { email, code: (last(email) as any).code })).status).toBe(200);
  });
  it('ID-14 a reset link works once, also when used twice at the same moment', async () => {
    const t = makeApp(LOCAL); await t.signup('ann'); await post(t, '/api/public/password/forgot', { email: 'ann@example.com' });
    const { resetPassword } = await import('../src/account.js'), tok = resetToken(last('ann@example.com')), db = slow(t.db);
    const r = await Promise.allSettled([resetPassword(db, tok, NEW), resetPassword(db, tok, PW)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('minors', () => {
  it('ID-15 a guardian\'s yes does not lift a suspension by an administrator', async () => {
    const t = makeApp(LOCAL), boss = await t.signup('boss');
    const r = await register(t, 'kid@example.com', 'kiddo', PW, { under_18: true, guardian_email: 'mum@example.com' }); expect(r.status).toBe(201);
    const id = (t.db.raw.prepare(`select id from accounts where email = 'kid@example.com'`).get() as any).id;
    await boss.web('PUT', '/api/admin/settings/guardian', { review: 'email' });
    expect((await boss.web('PUT', `/api/admin/customers/${id}/disabled`, { disabled: true })).status).toBe(200);
    const token = new URL((last('mum@example.com') as any).action.url).searchParams.get('token')!;
    await t.req('/guardian', form({ token, decision: 'allow', adult: 'yes', name: 'Mum Person' }));
    expect((t.db.raw.prepare('select status from guardian_consents where account_id = ?').get(id) as any).status).toBe('approved'); // the form was accepted
    expect((t.db.raw.prepare('select disabled from participants where account_id = ?').get(id) as any).disabled).toBe(1);
  });
});

describe('enumeration', () => {
  it('ID-16 sign-up does not say whether an address has an account', async () => {
    const t = makeApp(VERIFIED); await register(t, 'member@example.com', 'member');
    const known = await register(t, 'member@example.com', 'freshname1'), unknown = await register(t, 'nobody@example.com', 'freshname2');
    expect(known.status).toBe(unknown.status);
  });
});

describe('controls that hold', () => {
  it('OK-1 sessions end on reset; the old cookie is dead', async () => { const t = makeApp(LOCAL), a = await t.signup('ann'); await resetByMail(t, 'ann@example.com'); expect((await a.web('GET', '/api/session')).status).toBe(401); });
  it('OK-2 parallel guesses at a sign-in code get five tries', async () => {
    const t = makeApp(LOCAL), a = await t.signup('ann'), { issueCode, useCode } = await import('../src/codes.js'), code = await issueCode(t.db, a.accountId, 'login'), db = slow(t.db);
    const wrong = Array.from({ length: 30 }, (_, i) => String((Number(code) + i + 1) % 1_000_000).padStart(6, '0'));
    await Promise.all(wrong.map((x) => useCode(db, a.accountId, 'login', x, 'one place')));
    expect((t.db.raw.prepare('select tries from email_codes where account_id = ? and purpose = ?').get(a.accountId, 'login') as any).tries).toBe(5); expect(await useCode(t.db, a.accountId, 'login', code, 'one place')).toBe(false);
  });
  it('OK-3 Google with the same email does not open an unconfirmed account', async () => { const t = makeApp({ ...VERIFIED, ...SOCIAL }); await register(t, 'v@example.com', 'squat'); const r = await google(t, 'v-sub', 'v@example.com'); expect(r.location).toContain('#/finish/'); expect(r.session).toBe(''); });
  it('OK-4 taking the role away ends admin access in open sessions', async () => {
    const t = makeApp(LOCAL), boss = await t.signup('boss'), b = await t.signup('bea');
    await boss.web('PUT', `/api/admin/customers/${b.accountId}/role`, { role: 'superadmin' }); expect((await b.web('GET', '/api/admin/plans')).status).toBe(200);
    await boss.web('PUT', `/api/admin/customers/${b.accountId}/role`, { role: 'user' }); expect((await b.web('GET', '/api/admin/plans')).status).toBe(403);
  });
  it('OK-5 erasure ends session, agent token and apps', async () => {
    const t = makeApp(LOCAL), a = await t.signup('ann'), tok = (await (await authorize(t, a.cookie)).redeem()).body.access_token, late = await authorize(t, a.cookie);
    expect((await a.web('DELETE', '/api/account', { password: 'correct horse battery' })).status).toBe(200);
    expect([(await a.web('GET', '/api/session')).status, (await a.api('GET', '/v1/me')).status, (await t.bearer(tok)('POST', '/mcp', {})).status, (await late.redeem()).status]).toEqual([401, 401, 401, 400]);
  });
  it('OK-6 session cookies carry the protections and a state change needs the header', async () => {
    const t = makeApp({ PUBLIC_URL: 'https://chat.example' }), r = await t.req('https://chat.example/api/signup', { method: 'POST', headers: { 'x-requested-with': 'cablegram', 'content-type': 'application/json' }, body: JSON.stringify({ email: 'c@example.com', username: 'cookie', password: PW, accept_terms: true }) });
    expect(r.headers.get('set-cookie')).toMatch(/^__Host-app_session=.*Path=\/.*HttpOnly.*Secure.*SameSite=Lax/); expect(r.headers.get('set-cookie')).not.toMatch(/Domain/i);
    expect((await t.req('https://chat.example/api/account/sessions/revoke-others', { method: 'POST', headers: { cookie: cookieOf(r) } })).status).toBe(403);
  });
});
