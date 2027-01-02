import { describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { makeApp } from './helpers.js';

const form = (b: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(b).toString() });
async function silent(redirect_uri: string) {
  const t = makeApp({ PUBLIC_URL: 'http://localhost' }), ann = await t.signup('ann'), verifier = randomBytes(32).toString('base64url');
  const { client_id } = (await t.json(await t.req('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect_uri] }) }))).body;
  const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const r = await t.req('/oauth/authorize?' + q, { headers: { cookie: ann.cookie, 'sec-fetch-site': 'none' } });
  const loc = r.headers.get('location');
  return { t, ann, status: r.status, redeem: async () => t.json(await t.req('/oauth/token', form({ grant_type: 'authorization_code', code: new URL(loc!).searchParams.get('code')!, client_id, redirect_uri, code_verifier: verifier }))) };
}
describe('connecting without a page', () => {
  it('ZO-1 a program on the computer that opens the browser does not get a token without a yes (RFC 8252, 8.6)', async () => {
    for (const u of ['http://127.0.0.1:43210/x', 'http://localhost:43210/callback', 'http://[::1]:43210/x']) expect((await silent(u)).status, u).toBe(200);
  });
  it('ZO-2 only the callback of a known app skips the page, not every address on its site', async () => {
    for (const u of ['https://claude.ai/public/artifacts/0000', 'https://chatgpt.com/share/0000', 'vscode://evil.extension/cb', 'https://vscode.dev/redirectelsewhere']) expect.soft((await silent(u)).status, u).toBe(200);
  });
  it('ZO-4 a program that calls itself Claude is not listed as Claude when it connected without a page', async () => {
    const s = await silent('http://127.0.0.1:43210/x'); if (s.status === 303) await s.redeem();
    expect((await s.ann.web('GET', '/api/connections')).body.connections.map((x: any) => x.name)).not.toContain('Claude');
  });
});
