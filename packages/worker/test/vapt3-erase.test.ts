import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { makeApp } from './helpers.js';
import { outbox } from '../src/email.js';
import { eraseAccount } from '../src/erase.js';

/** Every table and column that still holds the given text. */
function where(t: ReturnType<typeof makeApp>, text: string) {
  const out: string[] = [];
  for (const { name } of t.db.raw.prepare(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`).all() as any[])
    for (const c of t.db.raw.prepare(`pragma table_info("${name}")`).all() as any[])
      if ((t.db.raw.prepare(`select count(*) as n from "${name}" where instr(lower(cast("${c.name}" as text)), ?) > 0`).get(text.toLowerCase()) as any).n) out.push(`${name}.${c.name}`);
  return out;
}
describe('erasure', () => {
  it('ZE-1 the display name goes with the account', async () => {
    const t = makeApp({ PUBLIC_URL: 'http://localhost' }), ann = await t.signup('ann', {}, { display_name: 'Annapurna Realname' }), bob = await t.signup('bob');
    await t.befriend(ann, bob); await ann.api('POST', '/v1/messages', { to: ['bob'], subject: 's', intent: 'info', body: 'x' });
    await eraseAccount(t.db as any, ann.accountId);
    const id = (await bob.web('GET', '/api/threads')).body.threads[0].id;
    expect.soft(JSON.stringify((await bob.web('GET', `/api/threads/${id}`)).body.participants_info)).not.toContain('Annapurna');
    expect(where(t, 'Annapurna')).toEqual([]);
  });
  it('ZE-3 the address of a guardian goes with the account of the child', async () => {
    const t = makeApp({ PUBLIC_URL: 'http://localhost' });
    const kid = await t.signup('kid', {}, { under_18: true, guardian_email: 'parent@example.org' });
    expect(outbox.some((m) => m.to === 'parent@example.org')).toBe(true);
    await eraseAccount(t.db as any, kid.accountId);
    expect(where(t, 'parent@example.org')).toEqual([]);
  });
});
describe('consent records', () => {
  it('ZE-5 the address code kept for good after erasure cannot be turned back by trying every IPv4 address', async () => {
    const t = makeApp({ PUBLIC_URL: 'http://localhost', SETTINGS_KEY: 'a long random server secret' }), ip = '203.0.113.77', ann = await t.signup('ann', { 'cf-connecting-ip': ip });
    await eraseAccount(t.db as any, ann.accountId);
    const kept = t.db.raw.prepare(`select ip_hash from consents where account_id = ? and ip_hash is not null`).all(ann.accountId).map((r: any) => r.ip_hash);
    expect(kept).not.toContain(createHash('sha256').update('ip:' + ip).digest('hex').slice(0, 32));
  });
});
describe('export', () => {
  it('ZE-4 the download has everything we hold: topics, handoffs, consents, devices, keys and webhooks by name', async () => {
    const t = makeApp({ PUBLIC_URL: 'http://localhost' }), ann = await t.signup('ann'); t.plan(ann.accountId, 'business');
    const ok = async (p: Promise<any>) => { const r = await p; expect(r.status, JSON.stringify(r.body)).toBeLessThan(300); };
    await ok(ann.web('POST', '/api/topics', { slug: 'zztopic', name: 'zztopic', visibility: 'public' }));
    await ok(ann.web('POST', '/api/agents', { name: 'zzagent' }));
    await ok(ann.web('POST', '/api/dev/keys', { name: 'zzkey' }));
    await ok(ann.web('POST', '/api/dev/webhooks', { url: 'https://zzhook.example.net/h', events: ['message.received'] }));
    await ok(ann.api('POST', '/v1/handoffs', { title: 'zzhandoff', summary: 'a summary of it', body: 'zzhandoffbody and more text' }));
    const { activity: _a, ...x } = (await ann.web('GET', '/api/account/export')).body, text = JSON.stringify(x);
    expect(['zztopic', 'zzagent', 'zzkey', 'zzhook', 'zzhandoff', 'terms_and_privacy'].filter((w) => !text.includes(w))).toEqual([]);
    expect(text).not.toMatch(/token_hash|key_hash|pw_hash|whsec_|off_token/);
  });
});
