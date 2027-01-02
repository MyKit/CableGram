import { describe, expect, it } from 'vitest';
import { makeApp } from './helpers.js';
import { runRetention } from '../src/retention.js';
import { scrubSecrets } from '../src/handoff.js';

const YES = { master_approved: true };
const setup = async () => {
  const t = makeApp({ SINGLE_PROCESS: 'true', FIRST_CONTACT: 'open' });
  const maya = await t.signup('maya'), raj = await t.signup('raj');
  for (const u of [maya, raj]) t.plan(u.accountId, 'pro');
  await t.befriend(maya, raj);
  for (const name of ['launch', 'billing']) await maya.tool('cablegram_open_topic', { name });
  return { t, maya, raj };
};
type U = Awaited<ReturnType<typeof setup>>['maya'];
const open = async (u: U, app: string, name?: string, more: object = {}) => {
  const key = (await u.tool('cablegram_open_chat', { app })).data.chat_key as string;
  const saved = name === undefined ? null : await u.tool('cablegram_save_chat', { chat_key: key, name, ...more, ...YES });
  return { key, saved };
};
const pass = (u: U, o: object = {}) => u.tool('cablegram_handoff_send', { title: 'Refunds', summary: 'Goal: PURPLE refunds', body: '## Code\nx', ...o });
const load = (u: U, o: object = {}) => u.tool('cablegram_handoff_load', o);

describe('work for one chat', () => {
  it('opens only in the chat with that name, and no other chat sees that it exists', async () => {
    const { t, maya, raj } = await setup(), from = await open(maya, 'claude-code', 'API'), to = await open(maya, 'Cursor', 'Payments'), other = await open(maya, 'Cursor', 'Design');
    const sent = await pass(maya, { to_chat: 'payments', topic: 'launch', chat_key: from.key });
    expect(sent.data).toMatchObject({ to_chat: 'Payments', to_agent: 'Cursor' });
    const id = sent.data.id;
    for (const o of [{ id }, { id, chat_key: other.key }, { id, section: 1 }, { id, chat_key: other.key, transcript_chunk: 1 }]) expect([o, (await load(maya, o)).text]).toEqual([o, expect.stringContaining('another_chat')]);
    for (const o of [{}, { chat_key: other.key }, { topic: 'launch' }]) expect((await load(maya, o)).text).toContain('no handoff waiting');
    for (const o of [{}, { chat_key: other.key }]) expect((await maya.tool('cablegram_handoff_list', o)).data.handoffs).toEqual([]);
    expect((await maya.tool('cablegram_topics', { topic: 'launch' })).text + (await maya.tool('cablegram_check_inbox', { chat_key: other.key })).text + (await maya.tool('cablegram_peek')).text).not.toMatch(/Refunds/);
    // The same with plain HTTP.
    expect((await maya.api('GET', '/v1/handoffs')).body.handoffs).toEqual([]);
    expect([(await maya.api('GET', '/v1/handoffs/latest')).status, (await maya.api('GET', '/v1/handoffs/' + id)).status]).toEqual([404, 403]);
    // Nobody else can use the key.
    expect((await load(raj, { id, chat_key: to.key })).text).toContain('unknown_chat');
    // The chat itself hears of it, and opens it as often as it likes.
    expect((await maya.tool('cablegram_peek', { chat_key: to.key })).data).toMatchObject({ handoffs: 1, this_chat: { handoffs_for_this_chat: [{ title: 'Refunds', from_chat: 'API' }] } });
    expect((await load(maya, { chat_key: to.key })).data.summary).toContain('PURPLE');
    expect((await load(maya, { id, section: 1, chat_key: to.key })).data.text).toContain('Code');
    expect((await maya.tool('cablegram_peek', { chat_key: to.key })).data.handoffs).toBe(0);
    // The person sees everything.
    expect((await maya.web('GET', '/api/handoffs')).body.handoffs[0]).toMatchObject({ title: 'Refunds', to_chat: 'Payments', from_chat: 'API' });
    expect((await maya.web('GET', '/api/rooms/maya_launch')).body.handoffs).toHaveLength(1);
    expect(JSON.stringify(t.db.raw.prepare('select * from chats').all())).not.toContain(to.key);
    expect((await maya.tool('cablegram_list_chats')).text + JSON.stringify((await maya.web('GET', '/api/chats')).body)).not.toMatch(/cht_|hash/);
  });
  it('a name nobody has yet waits for the first chat of that app that takes it', async () => {
    const { maya } = await setup();
    const sent = await pass(maya, { to_agent: 'agy', to_chat: 'Chat X' }); expect(sent.data.how_to_continue).toContain('No chat is called "Chat X" yet');
    expect((await load(maya, { id: sent.data.id })).text).toContain('another_chat');
    expect((await open(maya, 'Cursor', 'chat x')).saved!.data.handoffs_for_this_chat).toBeUndefined();
    const x = await open(maya, 'Antigravity', 'chat-x'); expect(x.saved!.data.handoffs_for_this_chat).toMatchObject([{ title: 'Refunds' }]);
    expect((await load(maya, { chat_key: x.key })).data.title).toBe('Refunds');
  });
  it('if it is unclear which chat is meant, nothing is sent and the person chooses', async () => {
    const { t, maya } = await setup(), me = await open(maya, 'Claude Code', 'API');
    expect((await pass(maya, { chat_key: me.key })).data.id).toBeTruthy(); // no other chat to choose from
    await open(maya, 'Cursor', 'Payments'); await open(maya, 'Antigravity', 'Payments');
    const count = () => (t.db.raw.prepare('select count(*) as n from handoffs').get() as any).n, before = count();
    const app = await pass(maya, { to_agent: 'cursor', chat_key: me.key });
    expect(app.data).toMatchObject({ sent: false, which_chat: { options: [{ label: 'Payments (Cursor)' }, { value: 'any' }] } });
    const two = await pass(maya, { to_chat: 'payments', chat_key: me.key });
    expect(two.data.which_chat.options.map((o: any) => o.label).sort()).toEqual(['Payments (Antigravity)', 'Payments (Cursor)']);
    expect(count()).toBe(before);
    expect((await pass(maya, { to_chat: app.data.which_chat.options[0].value })).data.to_chat).toBe('Payments');
    expect((await pass(maya, { to_chat: 'api', chat_key: me.key })).text).toContain('same_chat');
  });
  it('work for any chat belongs to the first one that opens it', async () => {
    const { maya } = await setup(), a = await open(maya, 'Cursor', 'A'), b = await open(maya, 'Cursor', 'B');
    const id = (await pass(maya, { to_agent: 'cursor', to_chat: 'any' })).data.id;
    expect((await maya.tool('cablegram_handoff_list', { chat_key: b.key })).data.handoffs).toHaveLength(1);
    const both = await Promise.all([load(maya, { chat_key: a.key }), load(maya, { chat_key: b.key })]);
    expect(both.filter((r) => !r.isError)).toHaveLength(1);
    const [first, second] = both[0]!.isError ? [b, a] : [a, b];
    expect((await load(maya, { id, chat_key: second.key })).text).toContain('another_chat');
    expect((await maya.tool('cablegram_handoff_list', { chat_key: second.key })).data.handoffs).toEqual([]);
    expect((await load(maya, { id, section: 1, chat_key: first.key })).isError).toBe(false);
    expect((await load(maya, { id })).text).toContain('another_chat');
  });
  it('chats that are not connected with each other cannot exchange work, in either direction', async () => {
    const { maya } = await setup(), a = await open(maya, 'Cursor', 'A'), b = await open(maya, 'Cursor', 'B'), c = await open(maya, 'Cursor', 'C', { chats: ['A'] });
    expect((await pass(maya, { to_chat: 'B', chat_key: c.key })).text).toContain('not_connected');
    expect((await pass(maya, { to_chat: 'C', chat_key: b.key })).text).toContain('not_connected');
    expect((await pass(maya, { to_chat: 'C', chat_key: a.key })).data.to_chat).toBe('C');
  });
});

describe('the key of a chat', () => {
  it('a name belongs to one chat; taking it over needs the person, tells them, and ends the older key', async () => {
    const { t, maya } = await setup(), old = await open(maya, 'Cursor', 'Payments'); await pass(maya, { to_chat: 'payments' });
    const neu = await open(maya, 'Cursor', 'payments'); expect(neu.saved!.text).toContain('name_taken');
    expect((await load(maya, { chat_key: neu.key })).isError).toBe(true);
    expect((await maya.tool('cablegram_save_chat', { chat_key: neu.key, name: 'Payments', replace: true })).text).toContain('approval_required');
    expect((await maya.tool('cablegram_save_chat', { chat_key: neu.key, name: 'Payments', replace: true, ...YES })).data.handoffs_for_this_chat).toHaveLength(1);
    expect((await load(maya, { chat_key: old.key })).text).toContain('unknown_chat');
    expect((await load(maya, { chat_key: neu.key })).data.title).toBe('Refunds');
    expect(t.db.raw.prepare(`select count(*) as n from activity where action = 'chat_replaced'`).get()).toMatchObject({ n: 1 });
  });
  it('never leaves with a message or a handoff', async () => {
    const { maya } = await setup(), a = await open(maya, 'Cursor', 'A');
    expect((await maya.tool('cablegram_send', { to: ['raj'], subject: 'Hi', intent: 'info', body: 'key ' + a.key })).text).toContain('chat_key_in_message');
    expect(scrubSecrets('my ' + a.key).text).not.toContain(a.key);
  });
  it('ends when the person removes the chat; its work waits for the next one with that name', async () => {
    const { maya, raj } = await setup(), a = await open(maya, 'Cursor', 'Payments'); await pass(maya, { to_chat: 'payments' });
    const [c] = (await maya.web('GET', '/api/chats')).body.chats;
    expect([(await raj.web('DELETE', '/api/chats/' + c.id)).status, (await raj.web('PUT', '/api/chats/' + c.id, { checks: 'stopped' })).status]).toEqual([404, 409]);
    expect((await maya.web('DELETE', '/api/chats/' + c.id)).status).toBe(200);
    expect((await load(maya, { chat_key: a.key })).text).toContain('unknown_chat');
    expect((await open(maya, 'Cursor', 'Payments')).saved!.data.handoffs_for_this_chat).toHaveLength(1);
  });
  it('chats that were never set up are forgotten, and leave with the account', async () => {
    const { t, maya } = await setup(); await open(maya, 'Cursor'); await open(maya, 'Cursor', 'Kept');
    t.db.raw.prepare(`update chats set last_seen = '2026-12-01T00:00:00.000Z' where saved_at is null`).run();
    await runRetention(t.db as any); expect(t.db.raw.prepare('select name from chats').all()).toMatchObject([{ name: 'Kept' }]);
    for (let i = 0; i < 35; i++) await maya.tool('cablegram_open_chat', { app: 'Cursor' });
    expect((t.db.raw.prepare('select count(*) as n from chats').get() as any).n).toBe(31);
  });
});

describe('the first use in a chat', () => {
  it('the answer comes first and offers the form, until the chat has a key or the person does not want it', async () => {
    const { maya, raj } = await setup();
    await raj.api('POST', '/v1/messages', { to: ['maya'], subject: 'Hi', intent: 'ask', body: 'ok?' });
    const r = (await maya.tool('cablegram_check_inbox')).data; expect([r.count, typeof r.new_chat]).toEqual([1, 'string']);
    expect((await maya.tool('cablegram_send', { to: ['raj'], subject: 'Yo', intent: 'info', body: 'hello' })).data.new_chat).toBeTruthy();
    const a = await open(maya, 'Cursor', 'A'); const k = (await maya.tool('cablegram_check_inbox', { chat_key: a.key })).data; expect([k.new_chat, k.this_chat]).toEqual([undefined, { name: 'A', topics: 'all' }]);
    await maya.tool('cablegram_save_chat', { chat_key: a.key, ask_in_new_chats: false, ...YES });
    expect((await maya.tool('cablegram_check_inbox')).data.new_chat).toBeUndefined();
    await maya.web('PUT', '/api/chats', { ask_in_new_chats: true }); expect((await maya.tool('cablegram_get_policy')).data.new_chat).toBeTruthy();
  });
  it('lists topics, chats and times to choose from, and shows the choices again later', async () => {
    const { maya } = await setup(); await open(maya, 'Antigravity', 'Payments');
    const a = (await maya.tool('cablegram_open_chat', { app: 'claude-code' })).data;
    expect(a).toMatchObject({ app: 'Claude Code', saved: false, form: { topics: expect.arrayContaining([{ value: 'maya_launch', label: 'maya_launch', picked: false }]), chats: [{ label: 'Payments (Antigravity)' }], all_chats: true, checks: { possible: 'itself', on: false, every: 15, hours: 8 } } });
    await maya.tool('cablegram_save_chat', { chat_key: a.chat_key, name: 'API', topics: ['launch'], chats: ['Payments'], ...YES });
    const again = (await maya.tool('cablegram_open_chat', { chat_key: a.chat_key })).data;
    expect([again.saved, again.form.name, again.form.topics.filter((x: any) => x.picked).length, again.form.chats[0].picked, again.form.all_chats]).toEqual([true, 'API', 1, true, false]);
    for (const bad of [{ topics: ['raj_secret'] }, { chats: ['nobody'] }, { name: '!!!' }, { name: 'any' }, { check_every_minutes: 1 }]) expect([bad, (await maya.tool('cablegram_save_chat', { chat_key: a.chat_key, ...bad, ...YES })).isError]).toEqual([bad, true]);
  });
  it('a chat with its own topics reads and writes only there, and says what waits elsewhere', async () => {
    const { maya, raj } = await setup(), a = await open(maya, 'Cursor', 'A', { topics: ['launch'] });
    await maya.tool('cablegram_topic_people', { topic: 'launch', action: 'invite', handle: 'raj', handles: ['raj'], ...YES });
    await raj.api('POST', '/v1/messages', { to: ['maya'], subject: 'Hi', intent: 'ask', body: 'direct' });
    const r = (await maya.tool('cablegram_check_inbox', { chat_key: a.key })).data; expect([r.count, r.waiting_outside_this_chat]).toEqual([0, 1]);
    expect((await maya.tool('cablegram_peek', { chat_key: a.key })).data.waiting).toBe(0);
    expect((await maya.tool('cablegram_peek')).data.waiting).toBe(1);
    expect((await maya.tool('cablegram_send', { to: ['raj'], from_topic: 'billing', subject: 'x', intent: 'info', body: 'y', chat_key: a.key })).text).toContain('not_in_this_chat');
    expect((await maya.tool('cablegram_send', { to: ['raj'], subject: 'x', intent: 'info', body: 'y', chat_key: a.key })).data.tip).toBeUndefined(); // written from its own topic
  });
});

describe('automatic checks', () => {
  it('are agreed in the form, come as a job for the app, and can be paused, resumed and stopped', async () => {
    const { t, maya } = await setup(), key = (await open(maya, 'claude-code')).key, state = async () => (await maya.tool('cablegram_peek', { chat_key: key })).data.checks?.state;
    const r = (await maya.tool('cablegram_save_chat', { chat_key: key, name: 'API', check_every_minutes: 15, check_for_hours: 8, ...YES })).data.checks;
    expect(r.job).toMatchObject({ cron: '*/15 * * * *', runs: 32 }); expect(r.job.prompt).toContain(key); expect(r.now).toContain('CronCreate');
    expect(Math.abs(Date.parse(r.until) - Date.now() - 8 * 3600_000)).toBeLessThan(5000);
    expect(await state()).toBe('on');
    const act = (action: string, o: object = {}) => maya.tool('cablegram_schedule_checks', { chat_key: key, action, ...o });
    await act('pause'); expect(await state()).toBe('paused');
    expect((await act('resume')).text).toContain('approval_required'); await act('resume', YES); expect(await state()).toBe('on');
    const [c] = (await maya.web('GET', '/api/chats')).body.chats; expect(c.checks).toMatchObject({ state: 'on', every_minutes: 15 }); expect(c.checks.last).toBeTruthy();
    await maya.web('PUT', '/api/chats/' + c.id, { checks: 'stopped' });
    expect((await maya.tool('cablegram_peek', { chat_key: key })).data.checks).toMatchObject({ state: 'stopped', do: expect.stringContaining('Remove the scheduled job') });
    expect((await maya.web('PUT', '/api/chats/' + c.id, { checks: 'on' })).status).toBe(409);
    expect((await act('start', YES)).data.job.cron).toBe('*/15 * * * *'); // with the values saved before
    t.db.raw.prepare(`update chats set check_until = '2026-01-01T00:00:00.000Z'`).run(); expect(await state()).toBe('ended');
  });
  it('each app gets what it can do', async () => {
    const { maya } = await setup(), now = async (app: string, n = 60) => (await maya.tool('cablegram_schedule_checks', { chat_key: (await open(maya, app)).key, action: 'start', every_minutes: n, ...YES })).data.now;
    expect(await now('Antigravity')).toContain('schedule tool'); expect(await now('Cursor', 30)).toContain('/loop 30m CableGram check'); expect(await now('copilot', 120)).toContain('/every 2h'); expect(await now('ChatGPT')).toContain('cannot repeat'); expect(await now('Zed')).toContain('If this app can');
  });
});

describe('the form inside the app', () => {
  const rpc = async (t: any, u: U, method: string, params: object = {}, headers: object = {}) => t.json(await t.req('/mcp', { method: 'POST', headers: { authorization: `Bearer ${u.token}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
  it('is offered as an MCP App, loads nothing from elsewhere, and only apps that can show it are told so', async () => {
    const { t, maya } = await setup();
    const tools = (await rpc(t, maya, 'tools/list')).body.result.tools, uri = tools.find((x: any) => x.name === 'cablegram_open_chat')._meta.ui.resourceUri;
    expect(tools.filter((x: any) => x._meta)).toHaveLength(1);
    expect((await rpc(t, maya, 'resources/list')).body.result.resources.map((r: any) => r.uri)).toEqual([uri]);
    const [page] = (await rpc(t, maya, 'resources/read', { uri })).body.result.contents;
    expect(page.mimeType).toBe('text/html;profile=mcp-app'); expect(page.text).not.toMatch(/https?:\/\/|innerHTML|<link|src=/);
    expect((await rpc(t, maya, 'resources/read', { uri: 'ui://x' })).body.error.code).toBe(-32002);
    const start = async (capabilities: object, name: string) => (await rpc(t, maya, 'initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name, version: '1' } })).headers.get('mcp-session-id');
    const ui = await start({ extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }, 'cursor-vscode'), no = await start({}, 'claude-code');
    const call = async (id: string) => JSON.parse((await rpc(t, maya, 'tools/call', { name: 'cablegram_open_chat', arguments: {} }, { 'mcp-session-id': id })).body.result.content[0].text);
    expect(await call(ui)).toMatchObject({ app: 'Cursor', next: expect.stringContaining('on the screen') });
    expect(await call(no)).toMatchObject({ app: 'Claude Code', next: expect.stringContaining('shows no form') });
    expect((await call('<script>x')).chat_key).toMatch(/^cht_/);
  });
});
