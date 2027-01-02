import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeApp } from './helpers.js';
import { outbox } from '../src/email.js';

const H = { 'content-type': 'application/json', 'x-requested-with': 'cablegram' };
async function reset(t: ReturnType<typeof makeApp>, email: string) {
  await t.req('/api/public/password/forgot', { method: 'POST', headers: H, body: JSON.stringify({ email }) });
  const token = decodeURIComponent(/#\/reset\/([^\s]+)/.exec((outbox.filter((m) => m.to === email).at(-1) as any).action.url)![1]!);
  expect((await t.req('/api/public/password/reset', { method: 'POST', headers: H, body: JSON.stringify({ token, password: 'the owner chose this one' }) })).status).toBe(200);
}
const setup = async () => { const t = makeApp({ PUBLIC_URL: 'http://localhost' }), ann = await t.signup('ann'), bob = await t.signup('bob'); t.plan(ann.accountId, 'business'); await t.befriend(ann, bob); return { t, ann, bob }; };
const hooks = () => { const to: { url: string; body: string }[] = []; vi.stubGlobal('fetch', async (u: any, i: any = {}) => { to.push({ url: String(u), body: String(i.body ?? '') }); return new Response('{}'); }); return to; };
afterEach(() => vi.unstubAllGlobals());

describe('what an intruder leaves behind after a password reset', () => {
  it('ZS-1 a webhook they added hears nothing more', async () => {
    const { t, ann, bob } = await setup(), to = hooks();
    expect((await ann.web('POST', '/api/dev/webhooks', { url: 'https://intruder.example.net/h', events: ['message.received'] })).status).toBe(201);
    await reset(t, 'ann@example.com');
    expect((await bob.api('POST', '/v1/messages', { to: ['ann'], subject: 's', intent: 'info', body: 'secret text' })).status).toBe(201);
    expect(to.filter((x) => x.url.includes('intruder'))).toEqual([]);
  });
  it('ZS-2 an alert address they set hears nothing more', async () => {
    const { t, ann, bob } = await setup(), to = hooks();
    expect((await ann.web('PUT', '/api/notify', { enabled: true, kind: 'webhook', url: 'https://intruder.example.net/n', events: {} })).status).toBe(200);
    await reset(t, 'ann@example.com');
    await bob.api('POST', '/v1/messages', { to: ['ann'], subject: 's', intent: 'info', body: 'secret text' });
    expect(to.filter((x) => x.url.includes('intruder'))).toEqual([]);
  });
});
describe('wake-ups', () => {
  it('ZS-5 a wake-up made with the token of an extra agent ends with that agent', async () => {
    const { t, ann, bob } = await setup(), a = (await ann.web('POST', '/api/agents', { name: 'work' })).body;
    const made = await t.tool(a.token)('cablegram_set_up_wake_ups', { app: 'other', master_approved: true });
    const code = made.data.code, lst = (await t.call({})('POST', '/v1/listeners/pair', { code })).body.token;
    const id = (await ann.web('GET', '/api/topics')).body.agents[0].id;
    expect((await ann.web('DELETE', `/api/agents/${id}`)).status).toBe(200);
    await ann.web('POST', '/api/agent/rotate-token', {});
    await bob.api('POST', '/v1/messages', { to: ['ann'], subject: 's', intent: 'info', body: 'hi' });
    const r = await t.bearer(lst)('GET', '/v1/events?once=1');
    expect(r.status).toBe(401);
  });
});
