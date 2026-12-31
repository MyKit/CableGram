import { beforeEach, describe, expect, it } from 'vitest';
import { outbox } from '../src/email.js';
import { makeApp } from './helpers.js';

beforeEach(() => { outbox.length = 0; });
const ON = { REQUIRE_EMAIL_VERIFICATION: 'true' };
const post = (t: ReturnType<typeof makeApp>, path: string, body: object, cookie = '') => t.req(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'cablegram', cookie }, body: JSON.stringify(body) });
const join = (t: ReturnType<typeof makeApp>, u = 'ann') => post(t, '/api/signup', { email: `${u}@example.com`, password: 'correct horse battery', username: u, accept_terms: true });
const login = (t: ReturnType<typeof makeApp>, u = 'ann', password = 'correct horse battery') => post(t, '/api/login', { email: `${u}@example.com`, password });
const code = async (r: Response) => ((await r.json()) as any).error?.code;
const link = () => decodeURIComponent(/verify-email\?token=(\S+)/.exec(outbox.at(-1)!.text)![1]!);

describe('signing in needs a confirmed email', () => {
  it('signs nobody in at sign-up and gives out no token', async () => {
    const t = makeApp(ON), r = await join(t), text = await r.text();
    expect(r.status).toBe(201); expect(r.headers.get('set-cookie')).not.toContain('session='); expect(text).not.toContain('cbl_');
    expect(JSON.parse(text).verify_email.email).toBe('ann@example.com');
  });
  it('refuses the right password until the link is confirmed, then accepts it', async () => {
    const t = makeApp(ON), made = await join(t), here = made.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
    const no = await login(t); expect(no.status).toBe(403); expect(no.headers.get('set-cookie')).toBeNull(); expect(await code(no)).toBe('email_not_verified');
    expect(await code(await login(t, 'ann', 'wrong password 1'))).toBe('invalid_credentials');
    const token = link();
    // Opening the link (as mail scanners do) confirms nothing; the button does.
    expect((await t.req('/verify-email?token=' + encodeURIComponent(token))).headers.get('location')).toBe('/app#/verify/' + encodeURIComponent(token));
    expect((await login(t)).status).toBe(403);
    expect((await post(t, '/api/public/verify-email', { token })).status).toBe(409); // not the browser of the sign-up: a password is needed
    expect((await post(t, '/api/public/verify-email', { token }, here)).status).toBe(200);
    expect((await post(t, '/api/public/verify-email', { token }, here)).status).toBe(400);
    const ok = await login(t); expect(ok.status).toBe(200);
    expect((await t.req('/api/session', { headers: { cookie: ok.headers.get('set-cookie')!.split(';')[0]! } })).status).toBe(200);
  });
  it('ends sessions of unconfirmed accounts that were signed in before the rule', async () => {
    const t = makeApp(); const boss = await t.signup('boss'), ann = await t.signup('ann');
    t.db.raw.prepare(`update account_meta set email_verified_at = 'x' where account_id = ?`).run(boss.accountId);
    expect((await ann.web('GET', '/api/session')).status).toBe(200);
    await boss.web('PUT', '/api/admin/settings/security', { require_email_verification: true });
    expect((await ann.web('GET', '/api/session')).body.error.code).toBe('email_not_verified');
    expect((await boss.web('GET', '/api/session')).status).toBe(200);
    // and an app cannot be connected with such a session either
    expect((await t.req('/oauth/authorize', { headers: { cookie: ann.cookie } })).status).not.toBe(200);
  });
  it('resends the link without revealing who has an account, three times an hour', async () => {
    const t = makeApp(ON); await join(t); outbox.length = 0; const seen = new Set<string>();
    for (const e of ['ann', 'ann', 'ann', 'ann', 'nobody']) seen.add(await (await post(t, '/api/public/verify-email/resend', { email: e + '@example.com' })).text());
    expect(seen.size).toBe(1); expect(outbox.length).toBe(3);
  });
  it('counts a password reset from the mailbox as confirmation', async () => {
    const t = makeApp(ON); await join(t); await post(t, '/api/public/password/forgot', { email: 'ann@example.com' });
    const token = decodeURIComponent(/reset\/(\S+)/.exec(outbox.at(-1)!.text)![1]!);
    await post(t, '/api/public/password/reset', { token, password: 'a brand new password' });
    expect((await login(t, 'ann', 'a brand new password')).status).toBe(200);
  });
  it('does not create accounts nobody could confirm', async () => {
    const t = makeApp({ ...ON, ENVIRONMENT: 'production', PUBLIC_URL: 'https://chat.example.com' });
    expect(await code(await join(t))).toBe('email_unavailable');
    expect(((await (await t.req('/api/config')).json()) as any).email_signup).toBe(false);
    expect((t.db.raw.prepare('select count(*) as n from accounts').get() as any).n).toBe(0);
  });
  it('is off by default', async () => {
    const t = makeApp({ REQUIRE_EMAIL_VERIFICATION: '' }); const r = await join(t);
    expect(r.status).toBe(201); expect(r.headers.get('set-cookie')).toContain('=');
  });
});
