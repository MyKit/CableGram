import { afterEach, expect, it, vi } from 'vitest';
import { makeApp } from './helpers.js';

const jar = (r: Response) => r.headers.getSetCookie().map((x) => x.split(';')[0]!).filter((x) => !x.endsWith('='));
afterEach(() => vi.unstubAllGlobals());
it('ZG-1 a borrowed session cannot add a Google sign-in without the password by editing the flow cookie', async () => {
  const t = makeApp({ PUBLIC_URL: 'http://localhost', GOOGLE_CLIENT_ID: 'g', GOOGLE_CLIENT_SECRET: 's' }), ann = await t.signup('ann');
  vi.stubGlobal('fetch', async (u: any) => new Response(JSON.stringify(String(u).includes('userinfo') ? { sub: 'intruder', email: 'intruder@example.net', email_verified: true, name: 'X' } : { access_token: 'at' })));
  // Everything below uses only ann's session cookie, as somebody at her open laptop would.
  expect((await ann.web('POST', '/api/social/google/connect', { password: 'wrong' })).status).toBe(401);
  const token = (await ann.web('POST', '/api/agents', { name: 'x' })).body?.token ?? (await ann.web('POST', '/api/agent/rotate-token', {})).body.token;
  const id = (await t.bearer(token)('GET', '/v1/me')).body.participant.account_id;
  const s = await t.req('/auth/google/start'), [name, v] = jar(s)[0]!.split('=') as [string, string];
  const flow = { ...JSON.parse(Buffer.from(v, 'base64url').toString()), link: id };
  await t.req(`/auth/google/callback?code=x&state=${flow.state}`, { headers: { cookie: `${ann.cookie}; ${name}=${Buffer.from(JSON.stringify(flow)).toString('base64url')}` } });
  expect(t.db.raw.prepare(`select subject from social_identities where account_id = ?`).all(ann.accountId)).toEqual([]);
});
it('ZG-2 after the owner changes the password in Settings, a Google account somebody else connected does not sign in any more', async () => {
  const t = makeApp({ PUBLIC_URL: 'http://localhost' }), ann = await t.signup('ann');
  t.db.raw.prepare(`insert into social_identities (provider, subject, account_id, email, created_at) values ('google','intruder',?,'intruder@example.net','x')`).run(ann.accountId);
  expect((await ann.web('POST', '/api/account/password', { current: 'correct horse battery', next: 'a completely new one' })).status).toBe(200);
  expect(t.db.raw.prepare(`select subject from social_identities where account_id = ?`).all(ann.accountId)).toEqual([]);
});
