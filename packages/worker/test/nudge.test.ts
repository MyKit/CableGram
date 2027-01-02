import { beforeEach, describe, expect, it } from 'vitest';
import { eraseAccount } from '../src/erase.js';
import { makeApp } from './helpers.js';

type T = ReturnType<typeof makeApp>;
type U = Awaited<ReturnType<T['signup']>>;
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
let t: T, ann: U, bob: U, eve: U;
/** Writes a message and makes it as old as wanted. */
const write = async (u: U, to: string[], body: string, min = 60, more: object = {}) => { const r = await u.api('POST', '/v1/messages', { to, subject: 'Lunch', intent: 'info', body, ...more }); expect(r.status).toBeLessThan(300); const m = r.body.message; t.db.raw.prepare('update messages set created_at = ? where id = ?').run(ago(min), Number(m.id)); return { id: Number(m.id), thread: m.thread_id as string }; };
const tap = (u: U, what: object) => u.web('POST', '/api/chat/nudge', what);
const older = (id: number, min = 25 * 60) => t.db.raw.prepare('update nudges set last_at = ? where message_id = ?').run(ago(min), id);
const alerts = (u: U) => t.db.raw.prepare(`select detail from activity where account_id = ? and action = 'notification'`).all(u.accountId).map((x: any) => JSON.parse(x.detail)).filter((x: any) => x.event === 'nudge');
const device = (u: U) => t.db.raw.prepare(`insert into push_subscriptions (id, account_id, endpoint, p256dh, auth, device, created_at) values (?,?,'https://push.invalid/x','a','b','Phone','x')`).run('d' + u.username, u.accountId);
const last = async (u: U, who: string) => (await u.web('GET', '/api/chat/with/' + who)).body.messages.at(-1);
beforeEach(async () => { t = makeApp(); ann = await t.signup('ann'); bob = await t.signup('bob'); eve = await t.signup('eve'); await t.befriend(ann, bob); });

describe('nudge', () => {
  it('asks again with one tap: an alert, the top of the list and the inbox, but no message', async () => {
    device(bob); const m = await write(ann, ['bob'], 'Tuesday works, tell me where');
    expect((await bob.web('GET', '/api/waiting')).body.messages).toEqual([]); // small talk until somebody waits for it
    expect((await last(ann, 'bob')).nudge).toMatchObject({ people: ['bob'], times: 0, can: true });
    const before = t.db.raw.prepare('select count(*) as n from messages').get() as any;
    const r = await tap(ann, { message_id: m.id }); expect([r.status, r.body.nudged]).toEqual([200, ['bob']]);
    expect(t.db.raw.prepare('select count(*) as n from messages').get()).toEqual(before);
    expect(alerts(bob)).toHaveLength(1); expect(JSON.stringify(alerts(bob))).not.toContain('Tuesday');
    expect((await bob.web('GET', '/api/waiting')).body.messages).toMatchObject([{ message_id: m.id, from: 'ann', nudged: { times: 1 } }]);
    expect((await last(bob, 'ann')).nudged.times).toBe(1); expect((await last(bob, 'ann')).nudge).toBeUndefined();
    expect((await last(ann, 'bob')).nudge).toMatchObject({ times: 1, can: false });
    const box = (await bob.tool('cablegram_check_inbox')).data; expect(box.nudges.list).toMatchObject([{ from: 'ann', message_id: m.id, times: 1 }]);
    await bob.api('POST', '/v1/messages', { thread_id: m.thread, intent: 'answer', body: 'The corner place' });
    expect((await bob.web('GET', '/api/waiting')).body.messages).toEqual([]); expect((await bob.tool('cablegram_check_inbox')).data.nudges).toBeUndefined();
    expect((await tap(ann, { message_id: m.id })).body.error.code).toBe('nothing_to_nudge');
  });
  it('not at once, once a day, three times, and two taps are one', async () => {
    const m = await write(ann, ['bob'], 'Coming?', 1);
    expect((await last(ann, 'bob')).nudge).toMatchObject({ can: false, from: expect.any(String) });
    expect((await tap(ann, { message_id: m.id })).body.error.code).toBe('too_early');
    t.db.raw.prepare('update messages set created_at = ?').run(ago(20));
    const two = await Promise.all([tap(ann, { message_id: m.id }), tap(ann, { message_id: m.id })]); expect(two.filter((x) => x.status === 200)).toHaveLength(1);
    expect((await tap(ann, { message_id: m.id })).status).toBe(409);
    for (let i = 0; i < 2; i++) { older(m.id); t.db.raw.exec(`delete from throttle`); expect((await tap(ann, { message_id: m.id })).status).toBe(200); }
    older(m.id); expect((await tap(ann, { message_id: m.id })).body.error.code).toBe('nudged_enough');
  });
  it('at most three a day to one person', async () => {
    const codes = []; for (let i = 0; i < 4; i++) { const m = await write(ann, ['bob'], 'q' + i + '?'); codes.push((await tap(ann, { message_id: m.id })).status); }
    expect(codes).toEqual([200, 200, 200, 429]);
  });
  it('only people who approved the sender, and a block is not given away', async () => {
    const a = await write(eve, ['bob'], 'Hello?'); const stranger = await tap(eve, { message_id: a.id }); expect(stranger.status).toBe(409);
    const m = await write(ann, ['bob'], 'Coming?'); await bob.web('PUT', '/api/chat/block/ann', { blocked: true });
    const blocked = await tap(ann, { message_id: m.id }); expect(blocked.body.error).toEqual(stranger.body.error); expect((await last(ann, 'bob'))?.nudge).toBeUndefined();
  });
  it('only my own messages, in my own conversations', async () => {
    const m = await write(ann, ['bob'], 'Coming?');
    for (const what of [{ message_id: m.id }, { thread_id: m.thread }]) { expect((await tap(eve, what)).status).toBe(409); expect((await tap(bob, what)).status).toBe(409); }
    expect((await tap(ann, {})).status).toBeGreaterThanOrEqual(400); expect((await t.req('/api/chat/nudge', { method: 'POST', headers: { 'x-requested-with': 'cablegram' } })).status).toBe(401);
    expect(t.db.raw.prepare('select count(*) as n from nudges').get()).toEqual({ n: 0 });
  });
  it('leaves people alone who are away', async () => {
    const m = await write(ann, ['bob'], 'Coming?'); await bob.web('PUT', '/api/presence', { ooo: { enabled: true, message: 'away' } });
    expect((await tap(ann, { message_id: m.id })).body.error.code).toBe('away');
  });
  it('"no answer needed" puts it away, and the next nudge brings it back', async () => {
    const m = await write(ann, ['bob'], 'Coming?', 60, { intent: 'ask' }), list = async () => (await bob.web('GET', '/api/waiting')).body.messages.length;
    await tap(ann, { message_id: m.id }); await new Promise((r) => setTimeout(r, 5)); await bob.web('POST', `/api/inbox/${m.id}/handled`); expect(await list()).toBe(0);
    older(m.id); await tap(ann, { message_id: m.id }); expect(await list()).toBe(1);
  });
  it('in a group only those who have not answered, and it can be switched off', async () => {
    await t.befriend(ann, eve); await t.befriend(bob, eve); device(eve); const m = await write(ann, ['bob', 'eve'], 'Who is in?');
    await bob.api('POST', '/v1/messages', { thread_id: m.thread, intent: 'answer', body: 'me' });
    t.db.raw.prepare(`insert into notify_settings (account_id, json, updated_at) values (?, '{"events":{"nudge":false}}', 'x')`).run(eve.accountId);
    expect((await tap(ann, { thread_id: m.thread })).body.nudged).toEqual(['eve']); expect(alerts(eve)).toEqual([]);
    expect((await eve.web('GET', '/api/waiting')).body.messages[0].nudged.times).toBe(1);
  });
  it('lists what I am waiting for: questions, not statements, one per conversation', async () => {
    await write(ann, ['bob'], 'Just so you know'); expect((await ann.web('GET', '/api/waiting/others')).body.messages).toEqual([]);
    await write(ann, ['bob'], 'First?'); const m = await write(ann, ['bob'], 'Second?');
    expect((await ann.web('GET', '/api/waiting/others')).body.messages).toMatchObject([{ message_id: m.id, people: ['bob'], can: true, body: 'Second?' }]);
    expect((await bob.web('GET', '/api/waiting/others')).body.messages).toEqual([]);
  });
  it('from an AI app only after a yes, and never with an API key', async () => {
    const m = await write(ann, ['bob'], 'Coming?'); expect((await ann.tool('cablegram_unanswered')).data.unanswered).toMatchObject([{ message_id: m.id, waiting_for: ['bob'], can_nudge_now: true }]);
    const no = await ann.tool('cablegram_nudge', { message_id: m.id }); expect(no.isError).toBe(true); expect(no.text).toContain('approval');
    expect((await ann.tool('cablegram_nudge', { message_id: m.id, master_approved: true })).data.nudged).toEqual(['bob']);
  });
  it('is gone with the account', async () => {
    const m = await write(ann, ['bob'], 'Coming?'); await tap(ann, { message_id: m.id }); await eraseAccount(t.db, ann.accountId);
    expect(t.db.raw.prepare('select count(*) as n from nudges').get()).toEqual({ n: 0 });
  });
});
