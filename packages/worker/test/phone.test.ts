import { describe, expect, it } from 'vitest';
import { makeApp } from './helpers.js';
import { INDEX_HTML } from '../src/ui.generated.js';

describe('following along on a phone', () => {
  it('an app that has been open for long can see that there is a newer version', async () => {
    const t = makeApp(), { ui } = (await t.json(await t.req('/api/config'))).body;
    expect(ui.split('.')).toHaveLength(2);
    for (const v of ui.split('.')) expect(INDEX_HTML).toContain('?v=' + v);
  });
  it('messages the assistant sends are notified only to those who ask for it, with who but never what', async () => {
    const t = makeApp({ FIRST_CONTACT: 'open' }), maya = await t.signup('maya'), raj = await t.signup('raj');
    await t.befriend(maya, raj);
    t.db.raw.prepare(`insert into push_subscriptions (id, account_id, endpoint, p256dh, auth, device, created_at) values ('d', ?, 'https://fcm.googleapis.com/x', 'bad', 'bad', 'Chrome on Android', 'x')`).run(maya.accountId);
    const told = () => (t.db.raw.prepare(`select detail from activity where account_id = ? and action = 'notification'`).all(maya.accountId) as any[]).filter((r) => r.detail.includes('message_sent')).length;
    const send = (body: string) => maya.tool('cablegram_send', { to: ['raj'], subject: 'Hi', intent: 'info', body, master_approved: true });
    await send('one'); expect(told()).toBe(0);
    const { notify } = (await maya.web('GET', '/api/notify')).body;
    expect((await maya.web('PUT', '/api/notify', { ...notify, events: { ...notify.events, message_sent: true } })).status).toBe(200);
    expect((await send('two PURPLE')).isError).toBe(false); expect(told()).toBe(1);
    await maya.api('POST', '/v1/messages', { to: ['raj'], subject: 'Hi', intent: 'info', body: 'three' }); expect(told()).toBe(2);
    expect(JSON.stringify(t.db.raw.prepare(`select detail from activity where action = 'notification'`).all())).not.toContain('PURPLE');
  });
});
