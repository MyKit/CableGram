import { describe, expect, it, vi } from 'vitest';
import { makeApp } from './helpers.js';

type U = Awaited<ReturnType<ReturnType<typeof makeApp>['signup']>>;
const setup = async (names: string[], extra = {}) => { const t = makeApp(extra); const u: Record<string, U> = {}; for (const n of names) u[n] = await t.signup(n); return { t, u }; };

it('the entry file exports only what the Workers runtime accepts', async () => {
  const { default: _d, ...named } = await import('../src/index.js');
  // A plain value (string, number, array) here stops the Worker from starting, and no Node test would notice.
  for (const [name, v] of Object.entries(named)) expect([name, typeof v === 'function' || typeof (v as any)?.fetch === 'function']).toEqual([name, true]);
});

describe('long polling', () => {
  it('returns as soon as a message arrives when the server can be woken', async () => {
    const { t, u } = await setup(['ann', 'bob'], { SINGLE_PROCESS: 'true' });
    const spy = vi.spyOn(t.db, 'prepare');
    const started = Date.now(), wait = u.ann!.api('GET', '/v1/inbox?wait=8');
    await new Promise((r) => setTimeout(r, 300));
    const reads = spy.mock.calls.filter(([s]) => String(s).includes('as sender_trust')).length;
    await u.bob!.api('POST', '/v1/messages', { to: ['ann'], subject: 's', body: 'ping', intent: 'info' });
    expect((await wait).body.messages).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(1400);
    expect(reads).toBe(1);
  });
  it('ends on time when nothing arrives, and still polls without wake-ups', async () => {
    const a = await setup(['ann'], { SINGLE_PROCESS: 'true' });
    const s = Date.now(); expect((await a.u.ann!.api('GET', '/v1/inbox?wait=1')).body.messages).toEqual([]); expect(Date.now() - s).toBeLessThan(2000);
    const b = await setup(['ann', 'bob']);
    const wait = b.u.ann!.api('GET', '/v1/inbox?wait=6');
    await new Promise((r) => setTimeout(r, 100));
    await b.u.bob!.api('POST', '/v1/messages', { to: ['ann'], subject: 's', body: 'ping', intent: 'info' });
    expect((await wait).body.messages).toHaveLength(1);
  }, 10_000);
});
