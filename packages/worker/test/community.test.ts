import { beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from './helpers.js';

const t = makeApp({ EDITION: 'community' });
let ann: Awaited<ReturnType<typeof t.signup>>, ben: typeof ann;
beforeAll(async () => { ann = await t.signup('ann'); ben = await t.signup('ben'); await t.befriend(ann, ben); });

describe('community edition', () => {
  it('reports its edition and starts everyone on the one Community plan', async () => {
    expect((await t.json(await t.req('/healthz'))).body.edition).toBe('community');
    const pub = (await t.json(await t.req('/api/public/brand'))).body;
    expect([pub.edition, pub.modules]).toEqual(['community', { groups: true, handoff: true }]);
    expect((await ann.web('GET', '/api/console/dashboard')).body.usage.plan.id).toBe('community');
  });
  it('messages, groups, handoffs, API keys and webhooks work without a paid plan', async () => {
    const cat = await t.signup('cat');
    expect((await ann.api('POST', '/v1/messages', { to: ['ben'], subject: 'Hi', intent: 'ask', body: 'Lunch?' })).status).toBe(201);
    expect((await ben.api('GET', '/v1/inbox')).body.messages[0].body).toBe('Lunch?');
    expect((await ann.api('POST', '/v1/messages', { to: ['ben', 'cat'], subject: 'Group', intent: 'info', body: 'All' })).status).toBe(201);
    expect((await cat.api('GET', '/v1/inbox')).body.messages.length).toBe(1);
    expect((await ann.api('POST', '/v1/handoffs', { to_agent: 'gemini', title: 'Work', summary: 'Goal: finish the thing. Next: test it.' })).status).toBe(201);
    const key = await ann.web('POST', '/api/dev/keys', { name: 'ci' });
    expect(key.status).toBe(201);
    expect((await t.bearer(key.body.key)('GET', '/v1/inbox')).status).toBe(200);
    expect((await ann.web('POST', '/api/dev/webhooks', { url: 'https://hooks.example.com/x', events: ['message.received'] })).status).toBe(201);
  });
  it('runs housekeeping but never the billing cycle', async () => {
    const jobs: Promise<unknown>[] = [];
    await t.worker.scheduled({}, t.env, { waitUntil: (p: Promise<unknown>) => jobs.push(p) });
    await Promise.all(jobs);
    expect(t.db.raw.prepare('select name, ok from job_runs order by name').all().map((r: any) => ({ ...r }))).toEqual([{ name: 'domains', ok: 1 }, { name: 'mail_reminders', ok: 1 }, { name: 'retention', ok: 1 }]);
  });
  it('has a launch checklist without payment or company items', async () => {
    const boss = await t.signup('boss');
    expect((await boss.web('GET', '/api/admin/launch')).status).toBe(403); // the address is not proven yet
    t.db.raw.prepare(`update account_meta set email_verified_at = 'x' where account_id = ?`).run(boss.accountId);
    const r = (await boss.web('GET', '/api/admin/launch')).body;
    expect(r.checks.map((c: any) => c.group)).not.toContain('Payments');
    expect(r.checks.map((c: any) => c.group)).not.toContain('Legal');
  });
});
