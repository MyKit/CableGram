import { describe, expect, it, vi } from 'vitest';
import { makeApp } from './helpers.js';
import { hmacHex, safeError, scrub } from '../src/util.js';
import { PER_IP, PER_TOKEN } from '../src/limits.js';

const J = { 'content-type': 'application/json' };
const limiter = (max: number) => { const n = new Map<string, number>(); return { keys: n, limit: async ({ key }: { key: string }) => { n.set(key, (n.get(key) ?? 0) + 1); return { success: n.get(key)! <= max }; } }; };

describe('request limits', () => {
  it('limits each token on its own and says when to come back', async () => {
    const x = makeApp({ TOKEN_LIMIT: limiter(5) }), a = await x.signup('ann'), b = await x.signup('ben');
    for (let i = 0; i < 5; i++) expect((await a.api('GET', '/v1/contacts')).status).toBe(200);
    const r = await a.api('GET', '/v1/contacts');
    expect([r.status, r.body.error.code, r.headers.get('retry-after')]).toEqual([429, 'too_many_requests', '60']);
    expect((await a.api('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(429);
    expect((await b.api('GET', '/v1/contacts')).status).toBe(200);
    expect(JSON.stringify([...(x.env.TOKEN_LIMIT.keys as Map<string, number>).keys()])).not.toContain(a.token);
  });
  it('a batch counts as many requests', async () => {
    const x = makeApp({ TOKEN_LIMIT: limiter(15) }), a = await x.signup('ann');
    const batch = Array.from({ length: 10 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' }));
    expect((await a.api('POST', '/mcp', batch)).status).toBe(200);
    expect((await a.api('POST', '/mcp', batch)).status).toBe(429);
  });
  it('limits an address on the API, never on pages, and survives a broken limiter', async () => {
    const x = makeApp({ IP_LIMIT: limiter(3) }), from = { headers: { 'cf-connecting-ip': '203.0.113.9' } };
    for (let i = 0; i < 3; i++) expect((await x.req('/v1/contacts', from)).status).toBe(401);
    const r = await x.req('/v1/contacts', from);
    expect([r.status, r.headers.get('retry-after')]).toEqual([429, '60']);
    expect((await x.req('/', from)).status).toBe(200);
    expect((await x.req('/healthz', from)).status).toBe(200);
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const y = makeApp({ IP_LIMIT: { limit: async () => { throw new Error('down'); } } });
    expect((await y.req('/v1/contacts')).status).toBe(401);
    quiet.mockRestore();
  });
  it('works without the Cloudflare limiter', async () => {
    const x = makeApp(), a = await x.signup('ann'), seen: number[] = [];
    for (let i = 0; i < PER_TOKEN * 2 + 2; i++) seen.push((await a.api('GET', '/v1/contacts')).status); // two windows at most
    expect(seen[0]).toBe(200); expect(seen).toContain(429);
  });
  it('bad tokens are slowed down without locking out good ones at the same address', async () => {
    const x = makeApp(), a = await x.signup('ann'), ip = { 'cf-connecting-ip': '198.51.100.7' };
    let last!: Response;
    for (let i = 0; i < 84 && last?.status !== 429; i++) last = await x.req('/v1/contacts', { headers: { ...ip, authorization: 'Bearer wrong' + i } });
    expect(last.status).toBe(429); expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await x.req('/v1/contacts', { headers: { ...ip, authorization: `Bearer ${a.token}` } })).status).toBe(200);
    // An app that has no token yet must keep being told where to sign in.
    const probe = await x.req('/mcp', { method: 'POST', headers: { ...ip, ...J }, body: '{}' });
    expect(probe.status).toBe(401); expect(probe.headers.get('www-authenticate')).toContain('resource_metadata');
  });
  it('per-action limits also say when to come back', async () => {
    const x = makeApp(); let last!: Response;
    for (let i = 0; i < 12; i++) last = await x.req('/api/public/password/forgot', { method: 'POST', headers: { ...J, 'x-requested-with': 'cablegram', 'cf-connecting-ip': '198.51.100.8' }, body: '{"email":"nobody@example.com"}' });
    expect(last.status).toBe(429);
    const s = Number(last.headers.get('retry-after')); expect(s).toBeGreaterThan(0); expect(s).toBeLessThanOrEqual(3600);
  });
});

describe('secrets and logs', () => {
  it('webhook secrets are stored encrypted, still sign correctly, and older ones are encrypted on use', async () => {
    const calls: { sig: string; body: string }[] = [];
    vi.stubGlobal('fetch', async (_u: string, i: any) => { calls.push({ sig: i.headers['x-signature'], body: i.body }); return new Response('ok'); });
    try {
      const x = makeApp({ SETTINGS_KEY: 'k'.repeat(40) }), a = await x.signup('ann'); x.plan(a.accountId, 'business');
      const w = (await a.web('POST', '/api/dev/webhooks', { url: 'https://example.com/h', events: ['message.received'] })).body;
      const stored = () => (x.db.raw.prepare('select secret from webhook_endpoints').get() as any).secret as string;
      const good = async (secret: string) => { const c = calls.at(-1)!, [t, v] = c.sig.split(',').map((p) => p.split('=')[1]); return v === (await hmacHex(secret, `${t}.${c.body}`)); };
      const test = () => a.web('POST', `/api/dev/webhooks/${w.id}/test`, {});
      expect(w.secret).toMatch(/^whsec_/); expect(stored()).not.toContain('whsec_');
      expect((await test()).body.delivered).toBe(true); expect(await good(w.secret)).toBe(true);
      const r = (await a.web('POST', `/api/dev/webhooks/${w.id}/rotate`, {})).body; expect(stored()).not.toContain('whsec_');
      await test(); expect(await good(r.secret)).toBe(true); expect(await good(w.secret)).toBe(false);
      x.db.raw.prepare('update webhook_endpoints set secret = ?').run(w.secret);
      await test(); expect(await good(w.secret)).toBe(true); expect(stored()).not.toContain('whsec_');
      await test(); expect(await good(w.secret)).toBe(true);
      x.db.raw.prepare('update webhook_endpoints set secret = ?').run('AAAA.BBBB');
      const n = calls.length; expect((await test()).body.delivered).toBe(false); expect(calls.length).toBe(n);
    } finally { vi.unstubAllGlobals(); }
  });
  it('log lines carry no tokens, addresses or message text', () => {
    expect(scrub('token cbl_abcdefghijklmnopqrstuvwxyz for ann@example.com')).toBe('token cbl_*** for ***@***');
    let e: unknown; try { JSON.parse('my private message'); } catch (x) { e = x; }
    expect(JSON.stringify(safeError(e))).not.toContain('private');
    const d = safeError(new Error('D1_ERROR: no such column: foo')); expect(d.message).toContain('no such column: foo'); expect(d.stack).toMatch(/^at /);
  });
  it('account lookups use the new indexes', () => {
    const x = makeApp(); return x.signup('ann').then(() => {
      const plan = (q: string) => (x.db.raw.prepare('explain query plan ' + q).all() as any[]).map((r) => r.detail).join();
      expect(plan(`select id from participants where account_id = 'a' and kind <> 'service'`)).toContain('participants_by_account');
      expect(plan(`select id from webhook_endpoints where account_id = 'a' and active = 1`)).toContain('webhook_endpoints_by_account');
    });
  });
});
