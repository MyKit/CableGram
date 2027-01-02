/* Topics: one per project, each with its own address, conversation, people, handoffs and rules. Uses the helpers of app.js. */
'use strict';
const topicHref = (address, tab) => '#/topics/' + encodeURIComponent(address) + (tab ? '/' + tab : '');
const counted = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const addressLine = (a) => h('span', { class: 'row addr' }, h('code', {}, a), copyBtn(a));
/** People asking to join my topics and invitations for me, as cards with the decision on them. Also shown under Requests. */
function topicRequests(r, again) {
  const decide = (address, action, handle, msg, ask) => act(() => api('POST', `/api/rooms/${encodeURIComponent(address)}/people`, { action, handles: handle ? [handle] : [] }), msg, again, ask);
  return [...r.to_decide.map((x) => h('article', { class: 'card req' }, h('div', { class: 'row' }, h('div', { class: 'av' }, initials(x.name || x.handle)), h('div', { class: 'grow' }, h('b', {}, x.name || x.handle), h('div', { class: 'muted small' }, '@' + x.handle + ' wants to join your topic ', h('b', {}, x.topic))), x.suspicious ? h('span', { class: 'badge bad' }, 'looks suspicious') : null),
    x.note ? h('p', { class: 'note' }, '“' + x.note + '”') : null,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: decide(x.address, 'approve', x.handle, `@${x.handle} is in.`) }, 'Approve'), h('button', { class: 'btn', onclick: decide(x.address, 'reject', x.handle, 'Rejected. They are not told.') }, 'Reject'), h('button', { class: 'btn quiet danger', onclick: decide(x.address, 'block', x.handle, 'Blocked from this topic.', `Block @${x.handle} from this topic?`) }, 'Block')))),
  ...r.invitations.map((x) => h('article', { class: 'card req' }, h('b', {}, '@' + x.owner + ' invites you to “' + x.name + '”'), h('p', { class: 'muted' }, 'Everyone in the topic reads what is written there.'), h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: act(() => api('POST', `/api/rooms/${encodeURIComponent(x.address)}/people`, { action: 'accept' }), 'You are in.', () => { location.hash = topicHref(x.address); }) }, 'Accept'), h('button', { class: 'btn', onclick: decide(x.address, 'decline', null, 'Declined.') }, 'Decline'))))];
}
function newTopic() {
  const name = inp({ maxlength: 60, placeholder: 'e.g. Website launch' }), about = inp({ maxlength: 300, placeholder: 'What it is about (optional)' });
  modal('New topic', h('div', {}, h('p', { class: 'muted' }, 'Make one for every project. Only you see it until you invite someone.'), field('Name', name), field('About', about)), (close) => h('button', { class: 'btn primary', onclick: act(async () => { const r = await api('POST', '/api/rooms', { name: name.value.trim(), description: about.value.trim() || undefined }); close(); if (!r.created) toast('You already have this topic.'); location.hash = topicHref(r.address); }) }, 'Create'));
}
function joinTopic(after) {
  const who = inp({ placeholder: 'e.g. raj_design', autocomplete: 'off', autocapitalize: 'none' }), note = inp({ placeholder: 'e.g. Riya from the agency', autocomplete: 'off' }), n = limited(note, NOTE_MAX);
  modal('Join someone’s topic', h('div', {}, h('p', { class: 'muted' }, 'Ask its owner for the address: their username, an underscore, and the topic. They decide whether you get in.'), field('Address', who), field('Note', n.el, `(optional, at most ${NOTE_MAX} characters)`)), (close) => h('button', { class: 'btn primary', onclick: act(async () => {
    if (!/_/.test(who.value)) throw new Error('An address looks like username_topic.'); if (!n.ok()) throw new Error(`The note can be at most ${NOTE_MAX} characters.`);
    const r = await api('POST', '/api/requests', { handle: who.value.trim(), note: note.value.trim() }); close();
    if (r.status === 'joined') { location.hash = topicHref(r.with); return; }
    toast(r.status === 'already_waiting' ? 'They already have your request.' : 'Sent. We tell you when they let you in.'); after();
  }) }, 'Ask to join'));
}
async function topicsScreen() {
  const r = await api('GET', '/api/rooms'), asks = topicRequests(r, () => { countWaiting(true); return topicsScreen(); });
  const row = (t) => ({ href: topicHref(t.address), cells: [h('div', {}, h('a', { href: topicHref(t.address) }, h('b', {}, t.name)), h('div', { class: 'muted small' }, t.address)), counted(t.people, 'person', 'people'), t.requests ? h('span', { class: 'badge warn' }, counted(t.requests, 'request', 'requests')) : t.visibility === 'public' ? h('span', { class: 'badge' }, 'listed') : '', t.waiting ? h('span', { class: 'unread' }, String(t.waiting)) : h('span', { class: 'muted small' }, ago(t.updated_at))] });
  page('topics', pageHead('Topics', 'One topic for every project or chat. Each has its own address, people and rules.', h('button', { class: 'btn', onclick: () => joinTopic(topicsScreen) }, 'Join a topic'), h('button', { class: 'btn primary', onclick: newTopic }, icon('plus', 16), 'New topic')), startCard(),
    asks.length ? h('div', { class: 'stack mb' }, asks) : null,
    r.mine.length ? tableCard(null, r.mine.map(row), { title: 'My topics' }) : h('div', { class: 'card' }, emptyBox('No topics yet', 'Make one for each project. Your AI app can also do it: say “CG open a topic for this project”.', h('button', { class: 'btn primary', onclick: newTopic }, 'Make the first one'))),
    r.joined.length ? h('div', { class: 'mt' }, tableCard(null, r.joined.map(row), { title: 'Topics I joined' })) : null,
    r.asked.length ? h('p', { class: 'muted small mt' }, 'Waiting for an answer: ' + r.asked.map((x) => x.address).join(', ')) : null);
}

const lineList = (el) => el.value.split('\n').map((x) => x.trim()).filter(Boolean);
async function topicScreen(address, tab = 'chat') {
  const t = await api('GET', '/api/rooms/' + encodeURIComponent(address)), again = () => topicScreen(address, tab), url = '/api/rooms/' + encodeURIComponent(t.address);
  const n = t.people.approved.length + 1, asks = t.mine ? t.people.waiting.length : 0;
  const tabs = [['chat', 'Chat'], ['people', [`People (${n})`, asks ? h('span', { class: 'badge warn', 'aria-label': asks + ' waiting', title: asks + ' waiting' }, String(asks)) : null]], t.mine ? ['handoffs', 'Handoffs'] : null, ['rules', 'Rules']].filter(Boolean); if (!tabs.some(([k]) => k === tab)) tab = 'chat';
  const head = h('div', { class: 'room-head' }, h('a', { class: 'crumb', href: '#/topics' }, icon('back', 14), 'Topics'), h('div', { class: 'row' }, h('h1', { class: 'grow' }, t.name), addressLine(t.address)), t.description ? h('p', { class: 'muted' }, t.description) : null,
    h('nav', { class: 'tabs', 'aria-label': 'Topic' }, tabs.map(([k, l]) => h('a', { href: topicHref(t.address, k), class: k === tab ? 'on' : '', 'aria-current': k === tab ? 'page' : null }, l))));
  const people = async (action, handles) => { const r = await api('POST', url + '/people', { action, handles }); countWaiting(true); return r; };
  if (tab === 'chat') {
    const pane = h('section', { class: 'pane' });
    mount('topics', h('div', { class: 'room' }, head, pane));
    const alone = t.mine && n === 1;
    const draw = async () => { await openConversation(pane, { threadId: t.thread_id, bare: true }); if (alone) pane.querySelector('.composer').replaceChildren(h('span', { class: 'muted grow' }, 'Nobody else is here yet.'), h('a', { class: 'btn', href: topicHref(t.address, 'people') }, 'Invite people')); if (t.mine) pane.querySelector('.composer').prepend(h('button', { class: 'btn', title: 'Write to another topic or person', onclick: () => writeFrom(t) }, 'Write to…')); if (!t.mine && t.rules.who_posts === 'owner') pane.querySelector('.composer').replaceChildren(h('span', { class: 'muted' }, 'Only @' + t.owner + ' writes in this topic.')); };
    await draw();
    S.timer = setInterval(() => { const ta = pane.querySelector('textarea'); if ((!ta || !ta.value) && !document.querySelector('.modal-bg')) draw().catch(() => {}); }, 10000);
    return;
  }
  const show = (...c) => page('topics', head, ...c);
  if (tab === 'people') {
    const who = inp({ placeholder: 'username, or several separated by commas', autocomplete: 'off', autocapitalize: 'none', 'aria-label': 'Usernames' });
    const line = (p, note, ...buttons) => h('div', { class: 'list-row who' }, h('div', { class: 'av' }, initials(p.name || p.handle)), h('div', { class: 'grow' }, h('b', {}, p.name || p.handle), h('div', { class: 'muted small' }, '@' + p.handle + (note ? ' · ' + note : ''))), buttons);
    const btn = (label, action, h1, msg, ask, cls = '') => h('button', { class: 'btn small ' + cls, onclick: act(() => people(action, [h1]), msg, again, ask) }, label);
    const invite = act(async () => { const list = who.value.split(',').map((x) => x.trim()).filter(Boolean); if (!list.length) throw new Error('Write at least one username.'); const r = await people('invite', list), bad = r.results.filter((x) => x.status === 'not_found').map((x) => x.handle); if (bad.length) toast('Not found: ' + bad.join(', '), 'warn'); const ok = r.results.length - bad.length; if (ok) toast(r.results.some((x) => x.status === 'invited') ? 'Invited. They decide.' : 'Added.'); }, '', again);
    return show(t.mine ? h('div', { class: 'card mb' }, h('h2', {}, 'Invite people'), h('div', { class: 'row nowrap' }, who, h('button', { class: 'btn primary', onclick: invite }, 'Invite')), h('p', { class: 'muted small' }, 'Or give them the address above; they can ask to join and you decide.')) : null,
      asks ? h('div', { class: 'card mb' }, h('h2', {}, 'Waiting for you'), t.people.waiting.map((p) => line(p, p.note ? '“' + p.note + '”' : '', btn('Approve', 'approve', p.handle, `@${p.handle} is in.`, null, 'primary'), btn('Reject', 'reject', p.handle, 'Rejected.'), btn('Block', 'block', p.handle, 'Blocked.', `Block @${p.handle} from this topic?`, 'danger')))) : null,
      h('div', { class: 'card mb' }, h('h2', {}, 'In this topic'), line({ handle: t.owner }, 'owner'), t.people.approved.map((p) => line(p, 'since ' + day(p.since), t.mine ? [btn('Remove', 'remove', p.handle, 'Removed.', `Remove @${p.handle}? They keep nothing from here.`), btn('Block', 'block', p.handle, 'Blocked.', `Block @${p.handle} from this topic?`, 'danger')] : null))),
      t.mine && t.people.invited.length ? h('div', { class: 'card mb' }, h('h2', {}, 'Invited'), t.people.invited.map((p) => line(p, 'has not answered yet', btn('Take back', 'remove', p.handle, 'Taken back.')))) : null,
      t.mine && t.people.blocked.length ? h('div', { class: 'card mb' }, h('h2', {}, 'Blocked'), t.people.blocked.map((p) => line(p, '', btn('Unblock', 'unblock', p.handle, 'Unblocked. They can ask to join again.')))) : null,
      t.mine && t.writes_to.length ? h('div', { class: 'card mb' }, h('h2', {}, 'This topic also writes to'), h('p', { class: 'muted small' }, 'Only you see this list.'), t.writes_to.map((a) => h('div', { class: 'list-row' }, h('code', {}, a)))) : null,
      t.mine ? null : h('button', { class: 'btn danger', onclick: act(() => people('leave'), 'You left the topic.', () => { location.hash = '#/topics'; }, 'Leave this topic?') }, 'Leave this topic'));
  }
  if (tab === 'handoffs') return show(h('div', { class: 'card' }, h('h2', {}, 'Handoffs'), h('p', { class: 'muted' }, 'Work passed between your own AI apps for this project. Only you see it.'), t.handoffs.length ? t.handoffs.map((x) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('b', {}, x.title), h('div', { class: 'muted small' }, `from ${x.from_agent}${x.to_chat ? ' to ' + x.to_chat : ''} · ${ago(x.created_at)}`)), h('span', { class: 'badge' + (x.loaded_at ? '' : ' ok') }, x.loaded_at ? 'loaded' : 'ready'))) : h('p', {}, 'None yet. In your AI app say: “CG hand this project over to my other app”.')));

  // ---- rules ----
  const r = t.rules, KIND = { small_talk: 'Small talk', availability: 'Availability questions', money: 'Money, contracts or passwords', links: 'Messages with links', other: 'Everything else' };
  if (!t.mine) return show(h('div', { class: 'card' }, h('h2', {}, 'House rules'), h('p', { class: 'pre' }, r.guidelines || '@' + t.owner + ' has not written any.'), h('p', { class: 'muted small' }, r.who_posts === 'owner' ? 'Only the owner writes here.' : 'Everyone here can write.'), r.reject_kinds.length ? h('p', { class: 'muted small' }, 'Not accepted: ' + r.reject_kinds.map((k) => KIND[k].toLowerCase()).join(', ') + '.') : null));
  const full = (await api('GET', '/api/topics')).topics.find((x) => x.id === t.id);
  const name = inp({ value: full.name, maxlength: 60 }), about = inp({ value: full.description, maxlength: 300 }), listed = h('input', { type: 'checkbox', checked: full.visibility === 'public' });
  const house = h('textarea', { rows: 3, maxlength: 1000, value: r.guidelines, placeholder: 'e.g. Keep it to the launch. One question per message.' }), owner = h('input', { type: 'checkbox', checked: r.who_posts === 'owner' }), history = h('input', { type: 'checkbox', checked: r.share_history });
  const kinds = Object.entries(KIND).map(([k, l]) => [k, l, h('input', { type: 'checkbox', checked: r.reject_kinds.includes(k) })]);
  const prompt = h('textarea', { rows: 4, maxlength: 1000, value: full.instructions, placeholder: 'e.g. We launch on 12 March. Answer in short, friendly sentences.' }), auto = h('select', {}, [['inherit', 'My usual rules'], ['ask_all', 'Always show me the draft first'], ['answer_simple', 'Answer simple things alone']].map(([v, l]) => h('option', { value: v }, l))); auto.value = r.autonomy;
  const lines = (v, p) => h('textarea', { rows: 3, value: v.join('\n'), placeholder: p }), may = lines(r.may_answer, 'one per line, e.g. Dates and status of the launch'), first = lines(r.ask_first, 'one per line, e.g. Changes to the budget'), never = lines(r.never_share, 'one per line, e.g. The client’s name');
  const save = act(async () => {
    const { id, account_id: _a, ...old } = full;
    await api('PUT', '/api/topics/' + id, { ...old, name: name.value.trim(), description: about.value.trim(), visibility: listed.checked ? 'public' : 'private', instructions: prompt.value.trim() });
    await api('PUT', url + '/rules', { guidelines: house.value.trim(), who_posts: owner.checked ? 'owner' : 'members', share_history: history.checked, reject_kinds: kinds.filter(([, , b]) => b.checked).map(([k]) => k), autonomy: auto.value, may_answer: lineList(may), ask_first: lineList(first), never_share: lineList(never) });
  }, 'Saved.', again);
  const box = (b, l, d) => h('label', { class: 'row' }, b, h('span', {}, l, d ? h('span', { class: 'muted small block' }, d) : null));
  show(h('div', { class: 'card mb rules' }, h('h2', {}, 'For everyone in this topic'), field('Name', name), field('About', about), field('House rules', house, '(everyone here sees them)'), h('fieldset', {}, box(owner, 'Only I write here'), box(history, 'New people see older messages', 'Otherwise they see only what is written after they join.'), box(listed, 'People I am connected to can see that this topic exists', 'They still have to ask to join.')), h('fieldset', {}, h('legend', {}, 'Do not accept'), kinds.map(([, l, b]) => box(b, l)))),
    h('div', { class: 'card mb rules' }, h('h2', {}, 'For my assistant'), h('p', { class: 'muted small' }, 'Private. For this topic these come before your general rules.'), field('Instructions', prompt), field('Replies', auto), field('It may answer', may), field('Ask me first about', first), field('Never share', never)),
    h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: save }, 'Save'), h('a', { class: 'btn quiet', href: '/app/classic#/topics' }, 'Sorting, automatic replies and forms'), h('span', { class: 'grow' }), h('button', { class: 'btn danger', onclick: act(() => api('DELETE', '/api/topics/' + t.id), 'Topic deleted.', () => { location.hash = '#/topics'; }, `Delete “${t.name}”? Nobody can write there any more, and this cannot be undone.`) }, 'Delete topic')));
}
/** One message from this topic to any mix of topics and people. */
function writeFrom(t) {
  const to = inp({ placeholder: 'e.g. raj_design, riya', autocomplete: 'off', autocapitalize: 'none', value: t.writes_to[0] || '' }), body = h('textarea', { rows: 4 });
  modal('Write from “' + t.name + '”', h('div', {}, field('To', to, '(topics or people, separated by commas)'), field('Message', body), h('p', { class: 'muted small' }, 'Each topic gets its own copy, and everyone in it can read it. They do not see which of your topics you write from.')), (close) => h('button', { class: 'btn primary', onclick: act(async () => {
    const list = to.value.split(',').map((x) => x.trim()).filter(Boolean); if (!list.length || !body.value.trim()) throw new Error('Add an address and a message.');
    const r = await api('POST', '/api/chat/send', { to: list, from_topic: t.slug, body: body.value.trim() }); close(); for (const x of r.not_delivered || []) toast(`${x.to.join(', ')}: ${x.why}`, 'bad'); if (r.message) toast('Sent.');
  }) }, 'Send'));
}
