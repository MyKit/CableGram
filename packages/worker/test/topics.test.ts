import { beforeAll, describe, expect, it } from 'vitest';
import { makeApp } from './helpers.js';
import { Script } from 'node:vm';
import { ADMIN_JS, APP_JS } from '../src/ui.generated.js';

const t = makeApp({ FIRST_CONTACT: 'contacts' });
type U = Awaited<ReturnType<typeof t.signup>>;
let maya: U, raj: U, sam: U, eve: U;
const YES = { master_approved: true };
const people = (u: U, topic: string, action: string, ...handles: string[]) => u.tool('cablegram_topic_people', { topic, action, handles, ...YES });
const send = (u: U, to: string[], body: string, extra: object = {}) => u.tool('cablegram_send', { to, intent: 'info', body, ...YES, ...extra });
const inbox = async (u: U, topic?: string) => (await u.tool('cablegram_check_inbox', topic ? { topic } : {})).data;
const bodies = async (u: U, topic?: string) => ((await inbox(u, topic)).messages ?? []).map((m: any) => m.untrusted.body);
const row = (sql: string, ...a: any[]) => t.db.raw.prepare(sql).get(...a) as any;
beforeAll(async () => {
  [maya, raj, sam, eve] = [await t.signup('maya'), await t.signup('raj'), await t.signup('sam'), await t.signup('eve')];
  for (const u of [maya, raj]) t.plan(u.accountId, 'pro');
  for (const n of ['Launch', 'Website', 'Budget']) expect((await maya.tool('cablegram_open_topic', { name: n })).isError).toBe(false);
  await raj.tool('cablegram_open_topic', { name: 'Design' });
});

describe('opening a topic', () => {
  it('finds the one that exists, makes a private one otherwise, and gives its address', async () => {
    const a = (await maya.tool('cablegram_open_topic', { name: 'Launch' })).data;
    expect(a).toMatchObject({ created: false, address: 'maya_launch', visibility: 'private', people: { approved: [], waiting: [], invited: [], blocked: [] } });
    expect((await maya.tool('cablegram_open_topic', { name: '!' + '?' })).isError).toBe(true);
    expect(row(`select count(*) as n from threads where subject = 'Launch'`).n).toBe(1);
  });
  it('a username and a topic address can never be the same', async () => {
    await expect(t.signup('maya_launch')).rejects.toThrow(/taken/);
    await expect(t.signup('raj_anything')).rejects.toThrow(/taken/);
    await t.signup('old_name'); await t.signup('old');
    const old = await t.json(await t.req('/api/login', { method: 'POST', headers: { 'x-requested-with': 'cablegram', 'content-type': 'application/json' }, body: JSON.stringify({ email: 'old@example.com', password: 'correct horse battery' }) }));
    const cookie = old.headers.get('set-cookie')!.split(';')[0]!;
    expect((await t.web(cookie)('POST', '/api/rooms', { name: 'name' })).status).toBe(409);
  });
});

describe('joining', () => {
  it('is a request the owner decides; only then can they write and read', async () => {
    expect((await send(raj, ['maya_launch'], 'hi')).text).toContain('join_required');
    expect((await raj.tool('cablegram_connect', { handle: 'maya_launch', note: 'Raj, design' })).data).toMatchObject({ status: 'sent', with: 'maya_launch' });
    expect((await inbox(maya)).topic_requests.waiting_to_join).toMatchObject([{ topic: 'maya_launch', handle: 'raj', untrusted_note: 'Raj, design' }]);
    expect((await maya.web('GET', '/api/waiting')).body.requests).toBe(1);
    expect((await maya.tool('cablegram_topic_people', { topic: 'launch', action: 'approve', handles: ['raj'] })).text).toContain('approval_required');
    expect((await people(maya, 'launch', 'approve', 'raj')).data.results).toEqual([{ handle: 'raj', status: 'approved' }]);
    expect((await send(raj, ['maya_launch'], 'Logo is ready')).isError).toBe(false);
    expect(await bodies(maya, 'launch')).toEqual(['Logo is ready']);
    expect((await inbox(maya, 'launch')).messages[0]).toMatchObject({ in_topic: { address: 'maya_launch', mine: true }, sender_trust: 'contact' });
  });
  it('a private topic, a missing one and one that turned me away all answer the same', async () => {
    const ask = async (h: string) => { const r = await eve.tool('cablegram_connect', { handle: h }); return { ...r.data, with: '' }; };
    const missing = await ask('maya_nothing'), hidden = await ask('maya_budget');
    expect(hidden).toEqual(missing); expect(await ask('maya_budget')).toEqual(missing);
    await people(maya, 'budget', 'reject', 'eve'); expect(await ask('maya_budget')).toEqual(missing);
    await people(maya, 'budget', 'block', 'eve'); expect(await ask('maya_budget')).toEqual(missing);
    expect((await eve.web('GET', '/api/rooms')).body).toMatchObject({ asked: [], joined: [], invitations: [] });
    const a = await send(eve, ['maya_budget'], 'x'), b = await send(eve, ['maya_nothing'], 'x');
    expect(a.text.replace(/budget/g, '')).toBe(b.text.replace(/nothing/g, ''));
    expect((await eve.tool('cablegram_topics', { topic: 'maya_budget' })).text.replace(/budget/g, '')).toBe((await eve.tool('cablegram_topics', { topic: 'maya_nothing' })).text.replace(/nothing/g, ''));
  });
  it('an invitation is accepted by the other person, never by their assistant alone', async () => {
    expect((await people(maya, 'website', 'invite', 'sam', 'nobody-here')).data.results).toEqual([{ handle: 'sam', status: 'invited' }, { handle: 'nobody-here', status: 'not_found' }]);
    expect((await send(sam, ['maya_website'], 'x')).text).toContain('join_required');
    expect((await sam.tool('cablegram_connect', { handle: 'maya_website' })).text).toContain('approval_required');
    expect((await sam.web('GET', '/api/rooms')).body.invitations).toEqual([{ address: 'maya_website', owner: 'maya', name: 'Website' }]);
    expect((await people(sam, 'maya_website', 'accept')).data.status).toBe('joined');
    expect((await send(sam, ['maya_website'], 'Copy done')).isError).toBe(false);
  });
  it('only the owner decides about people', async () => {
    for (const a of ['invite', 'approve', 'remove', 'block']) expect((await people(raj, 'maya_launch', a, 'eve')).isError, a).toBe(true);
    expect((await raj.web('PUT', '/api/rooms/maya_launch/rules', { who_posts: 'owner' })).status).toBe(404);
    expect((await people(eve, 'maya_launch', 'accept')).isError).toBe(true);
  });
});

describe('writing', () => {
  it('one message goes to several topics and people; a closed one does not stop the others', async () => {
    await raj.tool('cablegram_connect', { handle: 'maya_website' }); await people(maya, 'website', 'approve', 'raj');
    await t.befriend(maya, raj);
    const r = (await send(maya, ['maya_website', 'raj_design', 'raj'], 'Kick-off on Monday', { from_topic: 'launch', subject: 'Plan', idempotency_key: 'multi-1' })).data;
    expect(r.sent).toBe(false); expect(r.delivered.map((x: any) => x.to)).toEqual([['raj'], ['maya_website']]); expect(r.not_delivered[0]).toMatchObject({ to: ['raj_design'] }); expect(r.not_delivered[0].why).toContain('join_required');
    expect((await bodies(raj)).filter((b: string) => b === 'Kick-off on Monday')).toHaveLength(2);
    expect(await bodies(sam)).toContain('Kick-off on Monday');
    const again = (await send(maya, ['maya_website', 'raj_design', 'raj'], 'Kick-off on Monday', { from_topic: 'launch', subject: 'Plan', idempotency_key: 'multi-1' })).data;
    expect(again.delivered.every((x: any) => x.duplicate)).toBe(true);
  });
  it('my own projects can write to each other, and each reads only its own', async () => {
    expect((await send(maya, ['maya_budget'], 'note to nobody')).text).toContain('nobody_there');
    expect((await send(maya, ['maya_budget'], 'Launch needs 200 more', { from_topic: 'launch' })).isError).toBe(false);
    const m = (await inbox(maya, 'budget')).messages; expect(m).toHaveLength(1); expect(m[0]).toMatchObject({ from: 'maya', from_my_own_topic: 'launch' });
    expect(await bodies(maya, 'website')).not.toContain('Launch needs 200 more');
    expect((await inbox(maya)).waiting_per_topic).toMatchObject({ maya_budget: 1 });
    expect((await maya.tool('cablegram_ack', { message_id: m[0].id, state: 'handled' })).isError).toBe(false);
    expect(await bodies(maya, 'budget')).toEqual([]);
    expect((await maya.tool('cablegram_topics', { topic: 'launch' })).data.writes_to).toContain('maya_budget');
  });
  it('the topic I write from stays my secret', async () => {
    const all = JSON.stringify([(await raj.tool('cablegram_check_inbox', { pending: false })).data, (await raj.tool('cablegram_topics', { topic: 'maya_website' })).data, (await raj.web('GET', `/api/chat/thread/${(await raj.web('GET', '/api/rooms/maya_website')).body.thread_id}`)).body]);
    expect(all).toContain('Kick-off on Monday'); expect(all).not.toMatch(/from_topic|from_my_own_topic|writes_to/);
  });
  it('a topic conversation never mixes with the direct one, and an "accept" does not close it', async () => {
    const direct = (await send(maya, ['raj'], 'direct', { subject: 's' })).data.thread_id, room = (await maya.web('GET', '/api/rooms/launch')).body.thread_id;
    expect(direct).not.toBe(room);
    expect(JSON.stringify((await maya.web('GET', '/api/chat/with/raj')).body)).not.toContain('Logo is ready');
    await maya.tool('cablegram_send', { to: ['maya_launch'], intent: 'propose', body: 'Friday?', ...YES }); expect((await raj.tool('cablegram_send', { thread_id: room, intent: 'accept', body: 'Yes', ...YES })).isError).toBe(false);
    expect((await send(raj, ['maya_launch'], 'still open')).isError).toBe(false);
    expect((await raj.tool('cablegram_send', { thread_id: room, intent: 'cancel', body: '', ...YES })).isError).toBe(true);
  });
  it('replies in the web app and the REST API work with an address too', async () => {
    expect((await maya.web('POST', '/api/chat/send', { to: ['maya_launch'], body: 'from the web' })).status).toBe(201);
    expect((await raj.api('POST', '/v1/messages', { to: ['maya_launch'], intent: 'info', body: 'from a script' })).status).toBe(201);
    expect((await eve.api('POST', '/v1/messages', { to: ['maya_launch'], intent: 'info', body: 'x' })).status).toBe(403);
    expect((await eve.api('POST', '/v1/messages', { thread_id: (await maya.web('GET', '/api/rooms/launch')).body.thread_id, intent: 'info', body: 'x' })).status).toBe(404);
  });
});

describe('what people can see', () => {
  it('someone new sees only what is written after they join, everywhere', async () => {
    await sam.tool('cablegram_connect', { handle: 'maya_launch' }); await people(maya, 'launch', 'approve', 'sam');
    await send(raj, ['maya_launch'], 'Welcome Sam');
    const id = (await sam.web('GET', '/api/rooms/maya_launch')).body.thread_id, old = Number(row(`select id from messages where body = 'Logo is ready'`).id);
    expect((await bodies(sam)).filter((b: string) => b === 'Logo is ready')).toEqual([]); expect(await bodies(sam)).toContain('Welcome Sam');
    for (const path of [`/api/chat/thread/${id}`, `/api/threads/${id}`, '/api/chat/search?q=Logo', '/api/account/export', '/api/waiting', '/api/inbox']) expect(JSON.stringify((await sam.web('GET', path)).body), path).not.toContain('Logo is ready');
    expect(JSON.stringify((await sam.api('GET', `/v1/threads/${id}/messages`)).body)).not.toContain('Logo is ready');
    expect((await sam.tool('cablegram_ack', { message_id: old, state: 'handled' })).isError).toBe(true);
  });
  it('unless the owner shares the history', async () => {
    await maya.web('PUT', '/api/rooms/launch/rules', { share_history: true });
    await people(maya, 'launch', 'remove', 'sam'); await sam.tool('cablegram_connect', { handle: 'maya_launch' }); await people(maya, 'launch', 'approve', 'sam');
    expect(JSON.stringify((await sam.tool('cablegram_get_thread', { thread_id: (await sam.web('GET', '/api/rooms/maya_launch')).body.thread_id })).data)).toContain('Logo is ready');
  });
  it('members see the house rules but never what is meant for the owner’s assistant', async () => {
    await maya.web('PUT', '/api/rooms/launch/rules', { guidelines: 'Be brief', never_share: ['SECRET-CLIENT'], may_answer: ['SECRET-DATES'], autonomy: 'ask_all' });
    await maya.tool('cablegram_manage_topic', { action: 'save', slug: 'launch', instructions: 'SECRET-PROMPT', ...YES });
    await send(sam, ['maya_launch'], 'rules test'); await maya.web('POST', '/api/chat/send', { to: ['maya_launch'], body: 'owner writes' });
    const seen = JSON.stringify([(await raj.tool('cablegram_topics', { topic: 'maya_launch' })).data, await inbox(raj), (await raj.web('GET', '/api/rooms/maya_launch')).body, (await raj.web('GET', '/api/inbox')).body, (await raj.api('GET', '/v1/inbox')).body, (await raj.web('GET', '/api/account/export')).body]);
    expect(seen).toContain('Be brief'); expect(seen).not.toContain('SECRET');
    const own = (await inbox(maya, 'launch')).messages.find((m: any) => m.untrusted.body === 'rules test');
    expect(own.topic).toMatchObject({ instructions_from_master: 'SECRET-PROMPT', rules_from_master: { autonomy: 'ask_all', never_share: ['SECRET-CLIENT'] } });
    expect((await maya.tool('cablegram_send', { to: ['maya_launch'], intent: 'info', body: 'x' })).text).toContain('approval_required');
  });
  it('requests, blocks and invitations are shown to the owner only', async () => {
    await eve.tool('cablegram_connect', { handle: 'maya_launch', note: 'let me in' });
    expect(JSON.stringify((await raj.web('GET', '/api/rooms/maya_launch')).body)).not.toContain('eve');
    expect((await maya.web('GET', '/api/rooms/launch')).body.people.waiting).toMatchObject([{ handle: 'eve', note: 'let me in' }]);
  });
});

describe('house rules', () => {
  it('only the owner may write, or some kinds are not taken', async () => {
    await maya.web('PUT', '/api/rooms/website/rules', { reject_kinds: ['money'] });
    expect((await send(raj, ['maya_website'], 'Please pay the invoice of $500 by bank transfer')).text).toContain('kind_not_accepted');
    await maya.web('PUT', '/api/rooms/website/rules', { who_posts: 'owner' });
    expect((await send(raj, ['maya_website'], 'hello')).text).toContain('owner_only');
    expect((await send(maya, ['maya_website'], 'news')).isError).toBe(false);
  });
  it('a member who blocked another does not see them, and stops nobody', async () => {
    await sam.web('PUT', '/api/contacts/raj', { status: 'blocked' });
    expect((await send(raj, ['maya_launch'], 'can Sam see this?')).isError).toBe(false);
    expect(await bodies(sam)).not.toContain('can Sam see this?'); expect(await bodies(maya, 'launch')).toContain('can Sam see this?');
  });
  it('without approval an assistant writes at most five messages a day into a topic', async () => {
    const zoe = await t.signup('zoe'); await zoe.tool('cablegram_connect', { handle: 'raj_design' }); await people(raj, 'design', 'approve', 'zoe');
    const r = []; for (let i = 0; i < 6; i++) r.push((await zoe.tool('cablegram_send', { to: ['raj_design'], intent: 'info', body: 'm' + i })).isError);
    expect(r).toEqual([false, false, false, false, false, true]);
  });
});

describe('leaving', () => {
  it('removed, blocked or gone: no reading and no writing any more', async () => {
    const id = (await raj.web('GET', '/api/rooms/maya_launch')).body.thread_id;
    await people(maya, 'launch', 'remove', 'raj');
    expect((await raj.web('GET', `/api/chat/thread/${id}`)).status).toBe(404); expect((await send(raj, ['maya_launch'], 'x')).isError).toBe(true);
    await maya.web('PUT', '/api/contacts/sam', { status: 'blocked' }); // blocking a person takes them out of every topic
    expect((await sam.web('GET', `/api/chat/thread/${id}`)).status).toBe(404); expect((await sam.web('GET', '/api/rooms')).body.joined).toEqual([]);
    expect((await sam.tool('cablegram_connect', { handle: 'maya_launch' })).text).toContain('unknown');
  });
  it('the plan limits how many people a topic can have', async () => {
    const big = await t.signup('big'); await big.tool('cablegram_open_topic', { name: 'Party' }); // free: 5 people
    const id = (await big.web('GET', '/api/rooms/party')).body.id, fill = (n: number) => t.db.raw.prepare(`insert into topic_members (topic_id, participant_id, status, created_at) values (?,?,'approved','x')`).run(id, 'guest' + n);
    for (const n of [1, 2, 3]) fill(n);
    await sam.tool('cablegram_connect', { handle: 'big_party' }); await eve.tool('cablegram_connect', { handle: 'big_party' });
    expect((await people(big, 'party', 'approve', 'sam')).isError).toBe(false);
    expect((await people(big, 'party', 'approve', 'eve')).text).toContain('plan');
  });
  it('deleting a topic closes it; members keep what they had', async () => {
    const zoe = (await raj.web('GET', '/api/rooms/design')).body, tid = zoe.thread_id;
    await raj.web('DELETE', '/api/topics/' + zoe.id);
    expect(row('select status from threads where id = ?', tid).status).toBe('cancelled');
    expect((await raj.web('GET', '/api/rooms/design')).status).toBe(404);
    expect(row('select count(*) as n from messages where thread_id = ?', tid).n).toBeGreaterThan(0);
    expect((await eve.web('DELETE', '/api/topics/' + (await maya.web('GET', '/api/rooms/launch')).body.id)).status).toBe(200); // not theirs: nothing happens
    expect((await maya.web('GET', '/api/rooms/launch')).status).toBe(200);
  });
  it('handoffs belong to a topic', async () => {
    await maya.tool('cablegram_handoff_send', { title: 'A', summary: 's', topic: 'launch' }); await maya.tool('cablegram_handoff_send', { title: 'B', summary: 's' });
    expect((await maya.tool('cablegram_handoff_load', { topic: 'launch' })).data.title).toBe('A');
    expect((await maya.web('GET', '/api/rooms/launch')).body.handoffs.map((x: any) => x.title)).toEqual(['A']);
    expect((await maya.tool('cablegram_handoff_send', { title: 'C', summary: 's', topic: 'nope' })).isError).toBe(true);
  });
  it('a deleted account leaves nothing behind in topics', async () => {
    const id = row(`select id from participants where handle = 'maya'`).id;
    expect((await maya.web('DELETE', '/api/account', { password: 'correct horse battery' })).status).toBe(200);
    expect(row('select count(*) as n from topic_members where participant_id = ?', id).n).toBe(0);
    expect(row(`select count(*) as n from topic_members k where k.status <> 'approved' and not exists (select 1 from topics t where t.id = k.topic_id)`).n).toBe(0);
    expect(row(`select count(*) as n from topic_rooms where owner_id = ? and (settings <> '{}' or closed_at is null)`, id).n).toBe(0);
    expect((await raj.tool('cablegram_connect', { handle: 'maya_launch' })).text).toContain('unknown');
  });
});

describe('the browser files', () => {
  // Both run on one page. A name declared in both stops the whole admin console from loading.
  it('do not declare the same name twice', () => { expect(() => new Script(APP_JS + '\n' + ADMIN_JS)).not.toThrow(); });
});
