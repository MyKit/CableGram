/* Connection requests, rules per person, notifications on this device, invitations and connecting AI apps. Uses the helpers of app.js. */
'use strict';
const NOTE_MAX = 24, count = (s) => [...s.trim()].length;
/** A text field that shows how much room is left. */
function limited(el, max) { const n = h('span', { class: 'muted small count-left', 'aria-live': 'off' }), show = () => { const left = max - count(el.value); n.textContent = left < 0 ? `${-left} too many` : `${left} left`; n.classList.toggle('over', left < 0); }; el.addEventListener('input', show); show(); return { el: h('div', {}, el, n), ok: () => count(el.value) <= max }; }

// ---- connection requests ----------------------------------------------------------------------------------------------------
function connectWith(handle = '', after) {
  const who = inp({ value: handle, placeholder: 'username', autocomplete: 'off', autocapitalize: 'none' }), note = inp({ placeholder: 'e.g. Riya from the Goa trip', autocomplete: 'off' }), n = limited(note, NOTE_MAX);
  modal('Ask to connect', h('div', {}, h('p', { class: 'muted' }, 'They see your name and this note, and decide. You can write to them once they approve.'), field('Who', who), field('Note', n.el, `(optional, at most ${NOTE_MAX} characters)`)), (close) => h('button', { class: 'btn primary', onclick: act(async () => {
    if (!n.ok()) throw new Error(`The note can be at most ${NOTE_MAX} characters.`);
    const r = await api('POST', '/api/requests', { handle: who.value.trim(), note: note.value.trim() }); close();
    toast({ sent: `Sent to @${r.with}. We tell you when they answer.`, already_waiting: `@${r.with} already has your request.`, connected: `You are connected with @${r.with}.` }[r.status] || 'Sent.');
    if (r.status === 'connected') location.hash = '#/chats/' + encodeURIComponent(r.with); else if (after) after(); else if (location.hash !== '#/requests') location.hash = '#/requests'; else route();
  }) }, 'Send request'));
}
const KIND_CHOICES = [['default', 'My usual rules'], ['auto', 'Answer without asking me'], ['draft', 'Show me a draft first'], ['reject', 'Do not accept']];
const upper = (s) => s[0].toUpperCase() + s.slice(1);
/** The rules of one connection. `values()` gives what the server expects. */
function rulesForm(opts, r) {
  r = r || { expires_at: null, topics: [], about: '', allow_groups: true, kinds: {} };
  const days = h('select', {}, [['', 'Never'], ['1', 'After 1 day'], ['7', 'After 7 days'], ['30', 'After 30 days'], ['90', 'After 90 days'], ['date', 'On a date I choose']].map(([v, l]) => h('option', { value: v }, l))), date = inp({ type: 'datetime-local', value: r.expires_at ? localInput(new Date(r.expires_at)) : '', 'aria-label': 'End date' });
  days.value = r.expires_at ? 'date' : ''; date.hidden = days.value !== 'date'; days.addEventListener('change', () => { date.hidden = days.value !== 'date'; });
  const about = inp({ value: r.about, maxlength: 200, placeholder: 'e.g. only the Goa trip' }), groups = h('input', { type: 'checkbox', checked: r.allow_groups });
  const topics = opts.topics.map((t) => [t.slug, h('input', { type: 'checkbox', checked: r.topics.includes(t.slug) }), t.name]);
  const kinds = Object.entries(opts.kinds).map(([k, l]) => { const s = h('select', {}, KIND_CHOICES.filter(([v]) => k !== 'money' || v !== 'auto').map(([v, t]) => h('option', { value: v }, t))); s.value = r.kinds[k] || 'default'; return [k, l, s]; });
  return {
    el: h('div', { class: 'rules' }, h('div', {}, field('End the connection by itself', days), date), field('What they may write about', about, '(your assistant follows this)'),
      topics.length ? h('fieldset', {}, h('legend', {}, 'Limit to topics'), h('p', { class: 'muted small' }, 'If you tick any, everything else is turned away.'), topics.map(([, box, name]) => h('label', { class: 'row' }, box, ' ' + name))) : null,
      h('label', { class: 'row' }, groups, ' They may add me to groups'),
      h('fieldset', {}, h('legend', {}, 'What to do with their messages'), kinds.map(([, l, s]) => h('div', { class: 'kind' }, h('label', { for: (s.id = 'k' + ++fieldId) }, upper(l)), s)))),
    values: () => { if (days.value === 'date' && !date.value) throw new Error('Choose the end date.'); return { expires_at: days.value === 'date' ? new Date(date.value).toISOString() : days.value ? new Date(Date.now() + Number(days.value) * 86400_000).toISOString() : null, about: about.value.trim(), topics: topics.filter(([, b]) => b.checked).map(([k]) => k), allow_groups: groups.checked, kinds: Object.fromEntries(kinds.map(([k, , s]) => [k, s.value])) }; },
  };
}
async function editRules(handle, after) {
  const d = await api('GET', `/api/contacts/${encodeURIComponent(handle)}/rules`), f = rulesForm(d, d.rules);
  modal('Rules for @' + handle, f.el, (close) => h('button', { class: 'btn primary', onclick: act(async () => { await api('PUT', `/api/contacts/${encodeURIComponent(handle)}/rules`, f.values()); close(); toast('Saved.'); if (after) after(); }) }, 'Save'));
}
const REQ_STATE = { pending: ['waiting for them', ''], asked: ['they asked you something', 'warn'], approved: ['connected', 'ok'], not_accepted: ['not accepted', 'bad'] };
async function requestsScreen() {
  const [r, opts, rooms] = await Promise.all([api('GET', '/api/requests'), api('GET', '/api/connection-options'), api('GET', '/api/rooms')]);
  const again = () => { countWaiting(true); return requestsScreen(); };
  const decide = (x, body, msg) => act(() => api('POST', `/api/requests/${x.id}/decide`, body), msg, again);
  const approve = (x) => { const f = rulesForm(opts); modal('Connect with @' + x.from + '?', h('div', {}, h('p', { class: 'muted' }, 'You can both write to each other from now on. Rules are optional, and you can change them later in Contacts.'), h('details', { class: 'more' }, h('summary', {}, 'Set rules for this person'), f.el)), (close) => h('button', { class: 'btn primary', onclick: act(async () => { await api('POST', `/api/requests/${x.id}/decide`, { action: 'approve', rules: f.values() }); close(); toast(`Connected with @${x.from}.`); await again(); }) }, 'Approve')); };
  const ask = (x) => { const t = h('textarea', { rows: 3, placeholder: 'e.g. How do we know each other?' }), n = limited(t, 500); modal('Ask @' + x.from, h('div', {}, field('Your question', n.el), h('p', { class: 'muted small' }, 'They can answer in up to 500 characters. You decide after that.')), (close) => h('button', { class: 'btn primary', onclick: act(async () => { await api('POST', `/api/requests/${x.id}/decide`, { action: 'ask', question: t.value.trim() }); close(); toast('Question sent.'); await again(); }) }, 'Send question')); };
  const qa = (list, mine) => list.map((x) => h('div', { class: 'qa' }, h('p', {}, h('b', {}, mine ? 'They ask: ' : 'You asked: '), x.q), x.a != null ? h('p', {}, h('b', {}, mine ? 'You: ' : 'They: '), x.a) : mine ? null : h('p', { class: 'muted small' }, 'No answer yet')));
  const card = (x) => h('article', { class: 'card req' }, h('div', { class: 'row' }, h('div', { class: 'av' }, initials(x.name || x.from)), h('div', { class: 'grow' }, h('b', {}, x.name || x.from), h('div', { class: 'muted small' }, '@' + x.from + ' · ' + ago(x.at))), x.status === 'held' ? h('span', { class: 'badge' }, 'on hold') : x.status === 'asked' ? h('span', { class: 'badge' }, 'waiting for their answer') : null, x.suspicious ? h('span', { class: 'badge bad' }, 'looks suspicious') : null),
    x.note ? h('p', { class: 'note' }, '“' + x.note + '”') : h('p', { class: 'muted' }, 'No note.'), qa(x.questions),
    h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => approve(x) }, 'Approve'), x.status === 'held' ? null : h('button', { class: 'btn', onclick: decide(x, { action: 'hold' }, 'On hold. They are not told.') }, 'Hold'), x.status === 'asked' ? null : h('button', { class: 'btn', onclick: () => ask(x) }, 'Ask a question'), h('button', { class: 'btn danger', onclick: decide(x, { action: 'reject' }, 'Rejected. They can ask again after 30 days.') }, 'Reject'), h('button', { class: 'btn quiet danger', onclick: act(() => api('POST', `/api/requests/${x.id}/decide`, { action: 'block' }), 'Blocked.', again, `Block @${x.from}? They can never reach you again.`) }, 'Block')));
  const mine = (x) => { const t = h('textarea', { rows: 3, 'aria-label': 'Your answer' }), n = limited(t, 500), [l, c] = REQ_STATE[x.status]; return h('div', { class: 'list-row wrap' }, h('div', { class: 'grow' }, h('b', {}, '@' + x.to), x.note ? h('span', { class: 'muted' }, ' “' + x.note + '”') : null), h('span', { class: 'badge ' + c }, l), x.status === 'approved' ? h('a', { class: 'btn small', href: '#/chats/' + encodeURIComponent(x.to) }, 'Write') : x.status === 'pending' || x.status === 'asked' ? h('button', { class: 'btn small', onclick: act(() => api('DELETE', '/api/requests/' + x.id), 'Taken back.', again) }, 'Take back') : null,
    x.status === 'asked' ? h('div', { class: 'full' }, qa(x.questions, true), n.el, h('button', { class: 'btn small primary mt', onclick: act(async () => { if (!n.ok()) throw new Error('At most 500 characters.'); await api('POST', `/api/requests/${x.id}/answer`, { answer: t.value.trim() }); }, 'Answer sent.', again) }, 'Send answer')) : null); };
  page('requests', pageHead('Requests', 'People who want to connect with you. Nothing they write reaches your assistant until you approve.', h('button', { class: 'btn primary', onclick: () => connectWith('', again) }, icon('plus', 16), 'Connect with someone')),
    rooms.to_decide.length || rooms.invitations.length ? h('div', { class: 'stack mb' }, topicRequests(rooms, again)) : null,
    r.incoming.length ? h('div', { class: 'stack' }, r.incoming.map(card)) : h('div', { class: 'card' }, emptyBox('No open requests', 'When somebody new wants to write to you, you decide here.', h('a', { class: 'btn', href: '#/settings/contacts' }, 'Who may reach me'))),
    r.outgoing.length ? h('div', { class: 'card mt' }, h('h2', {}, 'Requests you sent'), r.outgoing.map(mine)) : null);
}
/** Somebody can find you, somebody may write: two choices, saved at once. */
async function reachCard() {
  const r = await api('GET', '/api/reach');
  const radio = (name, items, on, set) => h('div', { class: 'choices', role: 'radiogroup', 'aria-label': name }, items.map(([v, t, d]) => h('label', { class: 'choice' }, h('input', { type: 'radio', name, checked: v === on, onchange: act(async () => { set(v); await api('PUT', '/api/reach', r); }, 'Saved.') }), h('span', {}, h('b', {}, t), h('span', { class: 'muted small' }, d)))));
  return h('div', { class: 'card' }, h('h2', {}, 'Who can reach me'), h('h3', {}, 'My profile'), radio('listed', [[true, 'Discoverable', 'People find me when they type the first letters of my username.'], [false, 'Private', 'I never appear in search. Only someone who knows my exact username can ask to connect.']], r.listed, (v) => { r.listed = v; }),
    h('h3', {}, 'Who may write to me'), radio('who', [['contacts', 'Only people I am connected to', 'Everyone else sends a request with a short note first, and I decide.'], ['anyone', 'Anyone on ' + S.brand.name, 'New people can write directly, a few messages a day until I approve them. Their messages are never answered automatically.']], r.who, (v) => { r.who = v; }));
}

// ---- notifications on this device --------------------------------------------------------------------------------------------
const Push = {
  can: () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
  /** iPhones allow notifications only for a page that was added to the home screen. */
  needsInstall: () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !(navigator.standalone || matchMedia('(display-mode: standalone)').matches),
  reg: () => navigator.serviceWorker.register('/sw.js', { scope: '/app' }),
  current: async () => { const r = Push.can() && (await navigator.serviceWorker.getRegistration('/app')); return r ? r.pushManager.getSubscription() : null; },
  device: () => { const u = navigator.userAgent, b = /Edg\//.test(u) ? 'Edge' : /OPR\//.test(u) ? 'Opera' : /SamsungBrowser/.test(u) ? 'Samsung Internet' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : 'Safari'; return b + ' on ' + (/Android/.test(u) ? 'Android' : /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows' : 'this computer'); },
  async on() {
    if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in the browser’s site settings, then try again.');
    const { key } = await api('GET', '/api/push'), raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    await Push.reg(); const reg = await navigator.serviceWorker.ready.catch(() => null) || (await navigator.serviceWorker.getRegistration('/app'));
    let sub = await reg.pushManager.getSubscription();
    // A subscription made with another key cannot be used by this server.
    if (sub && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey || []))) !== btoa(String.fromCharCode(...raw))) { await sub.unsubscribe(); sub = null; }
    sub = sub || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw }));
    const j = sub.toJSON(); await api('POST', '/api/push', { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth }, device: Push.device() }); S.reached = null;
  },
  async off() { S.reached = null; const s = await Push.current(); if (!s) return; const id = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s.endpoint)))].map((b) => b.toString(16).padStart(2, '0')).join(''); await s.unsubscribe(); await api('DELETE', '/api/push/' + id).catch(() => {}); },
};
/** Chrome and Edge offer to install the app; keep the offer until somebody asks for it. */
let installOffer = null; window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installOffer = e; for (const b of document.querySelectorAll('.install')) b.hidden = false; });
/** Asks the browser to install the app. */
const installNow = async () => { const o = installOffer; installOffer = null; if (o) { o.prompt(); const r = await o.userChoice; Track.event('app_install', { outcome: r.outcome }); } for (const b of document.querySelectorAll('.install')) b.hidden = !installOffer; };
function clearBadge() { if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {}); }
async function pushCard(again) {
  const { devices } = await api('GET', '/api/push'), mine = await Push.current().catch(() => null), denied = Push.can() && Notification.permission === 'denied';
  const state = Push.needsInstall() ? h('div', { class: 'banner' }, h('b', {}, 'On an iPhone or iPad, add the app first: '), 'tap Share, then Add to Home Screen. Open it from there and turn notifications on.') : !Push.can() ? h('div', { class: 'banner warn' }, 'This browser cannot show notifications. Try Chrome, Edge, Firefox or Safari.') : denied ? h('div', { class: 'banner warn' }, 'You blocked notifications for this site. Allow them in the browser’s site settings, then come back.') : null;
  return h('div', { class: 'card' }, h('h2', {}, 'Notifications on this device'), h('p', { class: 'muted' }, 'A notification for every new message, reply and request, on your phone and your computer. It says who it is from, never what they wrote.'), state,
    h('div', { class: 'row' }, state ? null : mine && devices.length ? [h('button', { class: 'btn primary', onclick: act(() => api('POST', '/api/push/test'), (r) => (r.sent ? 'Sent. It should appear in a moment.' : 'It could not be delivered. Turn notifications off and on again.')) }, 'Send a test'), h('button', { class: 'btn', onclick: act(Push.off, 'Off on this device.', again) }, 'Turn off here')] : h('button', { class: 'btn primary', onclick: act(async () => { await Push.on(); Track.event('push_enabled'); }, 'Notifications are on.', again) }, icon('bell', 16), 'Turn on notifications'),
      h('button', { class: 'btn install', hidden: !installOffer, onclick: installNow }, 'Install the app')),
    devices.length ? [h('h3', {}, 'Your devices'), devices.map((d) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('b', {}, d.device || 'A browser'), h('div', { class: 'muted small' }, 'since ' + day(d.created_at) + (d.last_ok_at ? ', last notified ' + ago(d.last_ok_at) : ''))), h('button', { class: 'btn small', onclick: act(() => api('DELETE', '/api/push/' + d.id), 'Removed.', again) }, 'Remove')))] : null);
}
async function eventsCard() {
  const { notify: n, events } = await api('GET', '/api/notify');
  return h('div', { class: 'card' }, h('h2', {}, 'What to notify me about'), events.map((e) => h('label', { class: 'event' }, h('input', { type: 'checkbox', checked: n.events[e.key] ?? e.default, onchange: act(async (x) => { n.events = { ...n.events, [e.key]: x.target.checked }; await api('PUT', '/api/notify', n); }) }), h('span', {}, h('b', {}, e.label), h('span', { class: 'muted small' }, e.description)))),
    h('details', { class: 'more' }, h('summary', {}, 'Other ways: Slack, Discord, ntfy or your own webhook'), h('p', { class: 'muted small' }, 'In addition to the notifications above.' + (n.enabled && n.url ? ' On now: ' + n.kind + '.' : '')), h('a', { class: 'btn small', href: '/app/classic#/notifications' }, 'Set up')));
}

// ---- on a phone ----------------------------------------------------------------------------------------------------------------
const installed = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const local = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } } };
const PHONE = /on (Android|iPhone|iPad)$/, TIP_DAYS = 14;
/**
 * The line at the top of the portal. On a computer: cablegram.in also works on your phone. On a phone: turn notifications on.
 * It goes away once that is done, and for two weeks when somebody says "Not now".
 */
function startCard() {
  const small = innerWidth <= 900, ios = Push.needsInstall(), able = Push.can() && Notification.permission !== 'denied';
  if (Date.now() < Number(local.get('tip-until') || 0) || (small && (local.get('start-card') === 'no' || (!ios && !able)))) return null;
  const box = h('aside', { class: 'start-card', hidden: true, 'aria-label': 'Notifications on your phone' });
  const draw = ({ here, phone }) => {
    if (small ? here : phone) return;
    const on = ios || here || !able ? null : h('button', { class: 'btn small' + (small ? ' primary' : ''), onclick: act(async () => { await Push.on(); Track.event('push_enabled'); if (small) box.remove(); else on.remove(); }, 'Notifications are on.') }, small ? 'Turn on' : 'Turn on for this computer too');
    box.hidden = false;
    box.replaceChildren(...(small ? [h('b', {}, ios ? 'Put it on your home screen' : 'Know when someone writes'), h('p', {}, ios ? ['Tap ', h('b', {}, 'Share'), ', then ', h('b', {}, 'Add to Home Screen'), '. Open it from there and turn notifications on.'] : 'Follow your messages here, and get a notification for every new message, request and reminder. You can approve or reject right from it.')]
      : [h('b', {}, `Take ${S.brand.name} with you on your phone`), h('p', {}, 'Open ', h('b', {}, new URL(S.config.public_url || location.origin).host), ' in your phone’s browser, sign in and turn on notifications. You can then follow every message that comes in or goes out, and get a notification when a friend or colleague writes to you or sends a request, and when a reminder is due.'), h('p', { class: 'small' }, 'On an iPhone, first tap Share, then Add to Home Screen, and open it from there.')]),
      h('div', { class: 'row' }, on, small ? h('button', { class: 'btn small install', hidden: !installOffer, onclick: installNow }, 'Install the app') : null, h('a', { class: 'btn small', href: '#/settings/notifications' }, 'Choose what to hear about'), h('button', { class: 'btn small quiet', onclick: () => { local.set('tip-until', String(Date.now() + TIP_DAYS * 86400_000)); for (const x of document.querySelectorAll('.start-card')) x.remove(); } }, 'Not now')));
  };
  if (S.reached) draw(S.reached);
  else Promise.all([Promise.resolve(Push.current()).catch(() => null), call('GET', '/api/push')]).then(([mine, { devices }]) => { S.reached = { here: !!mine && devices.length > 0, phone: devices.some((d) => PHONE.test(d.device)) }; draw(S.reached); }).catch(() => {});
  return box;
}
/** The line belongs on every page except those that already show the same switches. */
const tip = (active) => (active === 'me' || location.hash.startsWith('#/settings/notifications') ? null : startCard());

// ---- staying up to date -----------------------------------------------------------------------------------------------------------
/** An installed app can stay open for weeks. When it comes back to the front and there is a newer version, it loads that one. */
const uiVersion = [...document.querySelectorAll('link[rel=stylesheet],script[src]')].map((x) => /\?v=(\w+)/.exec(x.href || x.src)?.[1]).filter(Boolean).join('.');
let uiChecked = Date.now();
async function stayCurrent() {
  if (document.visibilityState !== 'visible' || Date.now() - uiChecked < 300_000) return; uiChecked = Date.now();
  const { ui } = await call('GET', '/api/config').catch(() => ({}));
  if (!ui || ui === uiVersion) return;
  if (editing()) { uiChecked = 0; return; } // never throw away what somebody is writing; look again next time
  try { if (sessionStorage.getItem('ui-loaded') === ui) return; sessionStorage.setItem('ui-loaded', ui); } catch { return; }
  location.reload();
}
document.addEventListener('visibilitychange', stayCurrent); addEventListener('focus', stayCurrent);
/** Everything that is not a chat, a request or a question: one list, short words. */
async function meScreen() {
  const a = S.session.agent, [r, n, mine] = await Promise.all([api('GET', '/api/reach'), api('GET', '/api/notify'), Promise.resolve(Push.current()).catch(() => null)]);
  const row = (ic, label, note, href) => h('a', { class: 'me-row', href }, icon(ic), h('span', { class: 'grow' }, h('b', {}, label), note ? h('span', { class: 'muted small' }, note) : null), h('span', { class: 'go', 'aria-hidden': 'true' }, icon('back', 16)));
  const flip = (ic, label, note, on, set, off) => { const box = h('input', { type: 'checkbox', role: 'switch', checked: on, disabled: off }); box.addEventListener('change', async () => { box.disabled = true; try { await set(box.checked); toast('Saved.'); } catch (e) { box.checked = !box.checked; fail(e); } box.disabled = false; }); return h('label', { class: 'me-row' }, icon(ic), h('span', { class: 'grow' }, h('b', {}, label), h('span', { class: 'muted small' }, note)), box); };
  const group = (title, ...rows) => { const list = rows.flat().filter(Boolean); return list.length ? h('section', { class: 'me-group' }, h('h2', {}, title), h('div', { class: 'card' }, list)) : null; };
  const ios = Push.needsInstall(), blocked = Push.can() && Notification.permission === 'denied', m = S.modules, C = '/app/classic#/';
  const event = (k, ic, label, note) => (n.events.some((e) => e.key === k) ? flip(ic, label, note, n.notify.events[k] ?? n.events.find((e) => e.key === k).default, (v) => { n.notify.events = { ...n.notify.events, [k]: v }; return api('PUT', '/api/notify', n.notify); }) : null);
  page('me', h('div', { class: 'me-top' }, h('div', { class: 'av big' }, initials(a.display_name || a.handle)), h('div', { class: 'grow' }, h('h1', {}, a.display_name || a.handle), h('p', { class: 'muted' }, '@' + a.handle)), h('a', { class: 'btn small', href: '#/settings/profile' }, 'Edit')),
    installed() ? null : h('div', { class: 'card' }, h('h2', {}, 'Install the app'), ios ? h('ol', { class: 'steps' }, h('li', {}, 'Tap ', h('b', {}, 'Share'), ' in Safari.'), h('li', {}, 'Tap ', h('b', {}, 'Add to Home Screen'), '.'), h('li', {}, 'Open it from there and turn notifications on.')) : h('p', { class: 'muted' }, 'It opens like any other app and takes almost no space. ', installOffer ? null : 'In the browser menu, choose Install app or Add to Home screen.'), h('button', { class: 'btn primary install', hidden: !installOffer, onclick: installNow }, 'Install')),
    group('Notify me', flip('bell', 'On this device', ios ? 'Install the app first' : blocked ? 'Blocked in the browser’s site settings' : !Push.can() ? 'This browser cannot do it' : 'New messages, replies and requests', !!mine, async (v) => { if (v) { await Push.on(); Track.event('push_enabled'); } else await Push.off(); }, ios || blocked || !Push.can()),
      event('contact_message', 'chat', 'New messages', 'From people you are connected to'), event('contact_request', 'users', 'Connection requests', 'Approve or reject from the notification'), event('message_sent', 'send', 'Messages my assistant sends', 'To follow what goes out as well'), row('gear', 'More choices', 'Email, other events, your devices', '#/settings/notifications')),
    group('People', flip('users', 'People can find me', 'By the first letters of my username', r.listed, (v) => { r.listed = v; return api('PUT', '/api/reach', r); }), flip('shield', 'Only people I approved can write', 'Everyone else sends a request first', r.who === 'contacts', (v) => { r.who = v ? 'contacts' : 'anyone'; return api('PUT', '/api/reach', r); }), row('list', 'Contacts and blocked', 'Rules for each person', '#/settings/contacts'), row('clock', 'Away and emergencies', '', '#/settings/presence')),
    group('My assistant', row('plug', 'Connect an AI app', '', '#/settings/connect'), row('chat', 'Named chats and checks', 'Chats in your AI apps, and when they look for messages', '#/settings/connect?to=named-chats'), row('bell', 'Wake-ups', 'Tell an AI app on your computer when a message arrives', '#/settings/connect?to=wake-ups'), row('shield', 'What it may do', '', C + 'scope'), row('bot', 'Extra agents', '', C + 'agents'), m.handoff !== false ? row('hand', 'Handoffs', '', '#/handoffs') : null, row('list', 'What it did', '', C + 'activity')),
    group('Account', row('chart', 'Usage', '', '#/dashboard'), row('file', 'API and webhooks', '', '#/settings/developers'), row('shield', 'Privacy and my data', '', '#/settings/privacy'), S.session.role === 'superadmin' ? row('home', 'Admin console', '', '#/admin/overview') : null),
    h('div', { class: 'row me-end' }, h('button', { class: 'btn', onclick: Shell.toggle }, icon('moon', 16), 'Light or dark'), h('button', { class: 'btn', onclick: logout }, icon('out', 16), 'Sign out')));
}

// ---- connecting an AI app -------------------------------------------------------------------------------------------------------
let lastApp = null;
const PLAN_OK = { yes: ['Works', 'ok'], no: ['Not possible', 'bad'], admin: ['Admin turns it on', 'warn'], unsure: ['Not confirmed', ''] };
/** Which plans of this app can connect. */
const plansTable = (a) => (a.plans.length ? h('div', { class: 'can' }, a.plans.map((p) => h('div', {}, h('b', {}, p.name), h('span', { class: 'badge ' + PLAN_OK[p.ok][1] }, PLAN_OK[p.ok][0]), p.note ? h('span', { class: 'muted small' }, p.note) : null))) : null);
async function setConnect(tab, q) {
  const [{ connections }, g, wakes, rooms, mine] = await Promise.all([api('GET', '/api/connections'), api('GET', '/api/public/connect'), api('GET', '/api/listeners'), api('GET', '/api/rooms'), api('GET', '/api/chats')]);
  const token = sessionStorage.getItem('agent_token'), out = h('div'), panel = h('div', { class: 'guide' });
  const show = (t) => out.replaceChildren(h('div', { class: 'banner ok' }, 'Your agent token (shown once, keep it secret):'), h('pre', {}, t), h('p', { class: 'small' }, 'Send it as the header ', h('code', {}, 'Authorization: Bearer <token>'), ' to ', h('code', {}, g.address), ' (Streamable HTTP).'));
  if (token) { show(token); sessionStorage.removeItem('agent_token'); }
  const line = (t) => h('div', { class: 'row cmd' }, h('code', { class: 'code grow' }, t), copyBtn(t));
  const pick = h('div', { class: 'apps', role: 'group', 'aria-label': 'Your AI app' });
  const open = (a) => {
    lastApp = a.id; for (const b of pick.children) b.setAttribute('aria-pressed', String(b.dataset.id === a.id));
    panel.replaceChildren(h('div', {}, h('h3', {}, a.name), plansTable(a), a.open ? h('p', {}, h('a', { class: 'btn primary', href: a.open.url, ...(a.open.url.startsWith('http') ? { target: '_blank', rel: 'noopener' } : {}), onclick: () => Track.event('connect_app_opened', { app: a.id }) }, a.open.label)) : null,
      a.open && a.open.filled ? null : a.commands ? a.commands.map((c) => line(c.text)) : [h('p', { class: 'muted small' }, 'The address you will need:'), line(g.address)],
      h('ol', { class: 'steps' }, a.steps.map((s) => h('li', {}, s))), a.open && a.open.filled ? h('details', { class: 'more' }, h('summary', {}, 'The button does nothing?'), h('p', { class: 'small' }, 'Add it by hand in the app’s settings for connectors or MCP servers, with this address:'), line(g.address)) : null,
      a.limits ? h('p', { class: 'muted small' }, a.limits) : null, h('div', { class: 'cg-note' }, h('b', {}, 'Then start with ' + a.start), h('p', {}, a.cg), line(a.start + ' check my messages'), a.cgCommands ? [h('p', { class: 'small' }, a.cgLabel), line(a.cgCommands)] : null)));
  };
  for (const a of g.apps) pick.append(h('button', { type: 'button', 'data-id': a.id, onclick: () => open(a) }, a.name));
  open(g.apps.find((a) => a.id === lastApp) || g.apps[0]);
  settingsShell(tab, q.get('welcome') ? h('div', { class: 'banner ok' }, 'Welcome! Connect your AI app, then ask it to check your messages.') : null,
    h('div', { class: 'card' }, h('h2', {}, 'Connect an AI app'), h('p', { class: 'muted' }, 'Which app do you use?'), pick, panel),
    h('div', { class: 'card' }, h('h2', {}, 'Connected apps'), connections.length ? connections.map((x) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('b', {}, x.name), h('div', { class: 'muted small' }, (x.scopes.includes('agent') ? 'may do everything your assistant can' : 'messages, contacts, topics and handoffs') + (x.agent ? ' · as ' + x.agent : '') + ' · ' + (x.last_used_at ? 'used ' + ago(x.last_used_at) : 'not used yet')), x.extra.length ? h('div', { class: 'small mt' }, 'You also allowed it to:', x.extra.map((p) => h('div', { class: 'row' }, h('span', { class: 'grow' }, p.may), h('button', { class: 'btn small', onclick: act(() => api('DELETE', `/api/connections/${x.id}/permissions/${encodeURIComponent(p.scope)}`), 'Taken back.', () => setConnect(tab, q)) }, 'Take back')))) : null), h('button', { class: 'btn small danger', onclick: act(() => api('DELETE', '/api/connections/' + x.id), 'Disconnected.', () => setConnect(tab, q)) }, 'Disconnect'))) : h('p', { class: 'muted' }, 'None yet.')),
    chatsCard(mine), wakeCard(wakes, rooms),
    h('details', { class: 'card', open: !!token }, h('summary', {}, 'Connect with a token instead'), h('p', { class: 'muted' }, 'For servers and tools that cannot open a sign-in page. For anything you share, use a limited API key from API and webhooks.'), out,
      h('button', { class: 'btn mt', onclick: act(async () => show((await api('POST', '/api/agent/rotate-token')).token), null, null, 'Create a new token? The old one stops working.') }, 'Create a new agent token')));
  const to = document.getElementById(q.get('to') || ''); if (to) to.scrollIntoView({ block: 'start' });
}

/** Single chats in the AI apps, each with a name of its own. Set up inside the chat; here they can be looked at and ended. */
function chatsCard({ chats, ask_in_new_chats: ask }) {
  const say = (k) => (!k ? 'no automatic checks' : k.state === 'on' ? `checks every ${k.every_minutes < 60 ? k.every_minutes + ' minutes' : k.every_minutes === 60 ? 'hour' : k.every_minutes / 60 + ' hours'} until ${when(k.until)}` + (k.last ? ', last ' + ago(k.last) : ', not run yet') : { paused: 'checks paused', ended: 'checks ended', stopped: 'checks stopped' }[k.state]);
  const again = () => setConnect('connect', new URLSearchParams()), box = h('input', { type: 'checkbox', checked: ask, onchange: act(() => api('PUT', '/api/chats', { ask_in_new_chats: box.checked }), 'Saved.') });
  const set = (c, checks, done) => h('button', { class: 'btn small', onclick: act(() => api('PUT', '/api/chats/' + c.id, { checks }), done, again) }, checks === 'on' ? 'Resume checks' : checks === 'paused' ? 'Pause checks' : 'Stop checks');
  return h('div', { class: 'card', id: 'named-chats' }, h('h2', {}, 'Chats'), h('p', { class: 'muted' }, 'A chat in one of your AI apps can have a name. Say “send this to Payments” in any other chat, and only that one can open it.'),
    chats.length ? chats.map((c) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('b', {}, c.name || 'Unnamed chat'), ' ', h('span', { class: 'badge' }, c.app), h('div', { class: 'muted small' }, (c.topics.length ? c.topics.join(', ') : 'all topics') + ' · ' + say(c.checks) + ' · used ' + ago(c.last_seen))),
      h('div', { class: 'row' }, c.checks?.state === 'on' ? set(c, 'paused', 'Paused.') : c.checks?.state === 'paused' ? set(c, 'on', 'Running again.') : null, ['on', 'paused'].includes(c.checks?.state) ? set(c, 'stopped', 'Stopped.') : null,
        h('button', { class: 'btn small', onclick: act(() => api('DELETE', '/api/chats/' + c.id), 'Removed.', again, 'Remove this chat? It loses its key. Work waiting for it goes to the next chat you give the same name.') }, 'Remove'))))
      : h('p', { class: 'muted' }, 'None yet. Ask any connected app to check your messages: it then offers to set up the chat.'),
    h('label', { class: 'row mt' }, box, h('span', {}, 'Offer the set-up form in new chats')));
}

/** Wake-ups: an AI app on this person's computer is told when a message arrives. */
function wakeCard({ listeners, apps }, rooms) {
  const app = h('select', {}, apps.map((a) => h('option', { value: a.id }, a.name))), what = h('p', { class: 'muted small' }), out = h('div', { 'aria-live': 'polite' });
  const topic = h('select', {}, h('option', { value: '' }, 'All my messages'), [...rooms.mine, ...rooms.joined].map((t) => h('option', { value: t.address }, t.address)));
  const say = () => { what.textContent = apps.find((a) => a.id === app.value).what; out.replaceChildren(); }; app.addEventListener('change', say); topic.addEventListener('change', say); say();
  const line = (t) => h('div', { class: 'row cmd' }, h('code', { class: 'code grow' }, t), copyBtn(t));
  return h('div', { class: 'card', id: 'wake-ups' }, h('h2', {}, 'Wake-ups'), h('p', { class: 'muted' }, 'Let an AI app on your computer know when a message arrives in a topic you are in. It hears who wrote and where, never the text. Strangers and suspicious messages do not wake it.'),
    listeners.map((l) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('b', {}, l.name), h('div', { class: 'muted small' }, (l.topic || 'all messages') + ' · ' + (l.last_seen ? 'listening, last seen ' + ago(l.last_seen) : 'not used yet'))),
      h('button', { class: 'btn small', onclick: act(() => api('DELETE', '/api/listeners/' + l.id), 'Removed.', () => setConnect('connect', new URLSearchParams()), 'Remove this wake-up? The app is no longer told about new messages.') }, 'Remove'))),
    h('div', { class: 'grid g2 mt' }, field('App', app), field('Listen to', topic)), what,
    h('button', { class: 'btn primary', onclick: act(async () => {
      const r = await api('POST', '/api/listeners', { app: app.value, topic: topic.value || undefined });
      out.replaceChildren(h('p', { class: 'mt' }, r.where), ...r.commands.map(line), h('p', { class: 'muted small' }, `The code ${r.code} works once, for ${r.valid_minutes} minutes.`));
    }) }, 'Get the commands'), out);
}
