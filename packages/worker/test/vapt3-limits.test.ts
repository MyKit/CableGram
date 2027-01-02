import { describe, expect, it } from 'vitest';
import { makeApp } from './helpers.js';
import { outbox } from '../src/email.js';

const V = { PUBLIC_URL: 'http://localhost', REQUIRE_EMAIL_VERIFICATION: 'true' };
const post = (t: ReturnType<typeof makeApp>, path: string, body: unknown, ip: string) => t.req(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'cablegram', 'cf-connecting-ip': ip }, body: JSON.stringify(body) });
const codes = (to: string) => outbox.filter((m) => m.to === to && m.kind === 'login_code') as any[];
async function member(name: string) {
  const t = makeApp({ PUBLIC_URL: 'http://localhost' }), u = await t.signup(name);
  t.db.raw.prepare(`update account_meta set email_verified_at = 'x' where account_id = ?`).run(u.accountId);
  return { t, email: `${name}@example.com` };
}
describe('strangers and the limits of an owner', () => {
  it('ZL-1 one stranger asking for codes does not stop the owner from getting one', async () => {
    const { t, email } = await member('zlone');
    for (let i = 0; i < 6; i++) await post(t, '/api/public/code/request', { email }, '203.0.113.9');
    const before = codes(email).length;
    await post(t, '/api/public/code/request', { email }, '198.51.100.1');
    expect(codes(email).length).toBe(before + 1);
  });
  it('ZL-2 a stranger asking for a code does not make the code of the owner useless', async () => {
    const { t, email } = await member('zltwo');
    await post(t, '/api/public/code/request', { email }, '198.51.100.1'); const mine = codes(email).at(-1).code;
    await post(t, '/api/public/code/request', { email }, '203.0.113.9');
    expect((await post(t, '/api/public/code/login', { email, code: mine }, '198.51.100.1')).status).toBe(200);
  });
  it('ZL-4 sign-up does not tell which addresses are administrators', async () => {
    const t = makeApp({ ...V, SUPERADMIN_EMAILS: 'boss@example.com,second@example.com', UNPROVEN: 1 });
    const up = (email: string, username: string, ip: string) => post(t, '/api/signup', { email, username, password: 'correct horse battery', accept_terms: true }, ip);
    expect((await up('boss@example.com', 'bossman', '203.0.113.1')).status).toBe(201);
    const other = await up('nobody@example.com', 'nobody1', '203.0.113.2'), admin = await up('second@example.com', 'second1', '203.0.113.3');
    expect(admin.status).toBe(other.status);
  });
});
