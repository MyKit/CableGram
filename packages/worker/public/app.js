/* Chat-first web app. No framework. All text from other people goes through textContent (never innerHTML). */
'use strict';
const $app = document.getElementById('app');
const S = { brand: null, modules: {}, announcement: null, waiting: 0, config: null, session: null, convs: [], timer: null, seen: new Set() };

// ---- helpers ----------------------------------------------------------------------------------------------------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(9)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const SVGNS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs, ...kids) { const el = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v); for (const k of kids.flat()) if (k != null) el.append(k.nodeType ? k : document.createTextNode(String(k))); return el; }
const icon = Shell.icon;
function render(...n) { $app.replaceChildren(...n); }
/**
 * Answers to GET requests are remembered in memory, so a screen that was open before appears at once and is then checked against
 * the server (see route). Any change clears them. An answer for a screen that has been left is dropped, or it would paint over the new one.
 */
const memo = new Map();
let nav = 0, opening = null; // opening: the paths the screen being opened has asked for
async function api(method, path, body) {
  if (method !== 'GET') { const r = await Shell.busy(call(method, path, body)); if (path !== '/api/chat/seen') memo.clear(); return r; }
  const mine = nav, list = opening, hit = memo.get(path);
  if (list) { list.set(path, hit); if (hit) return JSON.parse(hit.text); }
  const r = await Shell.busy(call(method, path));
  if (mine !== nav && path !== '/api/session') return new Promise(() => {});
  if (memo.size > 60) memo.delete(memo.keys().next().value);
  memo.set(path, { text: JSON.stringify(r), at: Date.now() });
  return r;
}
/** A connection that drops for a moment should not be the end: reading is tried again, writing never, because it may have arrived. */
async function request(path, init) {
  for (let i = 0; ; i++) {
    try { return await fetch(path, init); } catch (e) { if (init.method !== 'GET' || i === 2) throw e; await new Promise((r) => setTimeout(r, 600 * (i + 1))); }
  }
}
async function call(method, path, body) {
  const res = await request(path, { method, credentials: 'same-origin', headers: { 'x-requested-with': 'cablegram', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error((json && json.error && json.error.message) || res.statusText); e.status = res.status; e.code = json && json.error && json.error.code; Track.failed(method, path, e); throw e; }
  Track.done(method, path, body, json);
  return json;
}
function toast(msg, kind = 'ok') { let t = document.querySelector('.toast'); if (!t) { t = h('div', { class: 'toast' }); document.body.append(t); } const b = h('div', { class: 'banner ' + kind, role: 'status' }, msg); t.append(b); setTimeout(() => b.remove(), 5000); }
const fail = (e) => toast(e.message || String(e), 'bad');
const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const ago = (iso) => { if (!iso) return ''; const s = (Date.now() - new Date(iso)) / 1000; return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd'; };
const initials = (s) => String(s || '?').replace(/[^a-zA-Z0-9]/g, ' ').trim().split(/\s+/).slice(0, 2).map((x) => x[0]).join('').toUpperCase() || '?';
const money = (minor, cur) => (cur === 'USD' ? '$' + (minor / 100).toFixed(2) : '₹' + (minor / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 }));
const fmtLimit = (v) => (v === -1 ? 'Unlimited' : v === true ? 'Yes' : v === false ? 'No' : Number(v).toLocaleString());
let fieldId = 0;
const field = (label, input, hint) => h('div', {}, h('label', { for: (input.id = input.id || 'f' + ++fieldId) }, label, hint ? h('span', { class: 'muted' }, ' ' + hint) : null), input);
const inp = (attrs) => h('input', attrs);
function modal(title, body, actions) {
  const bg = h('div', { class: 'modal-bg', onclick: (e) => { if (e.target === bg) bg.remove(); } }, h('div', { class: 'modal card', role: 'dialog', 'aria-label': title }, h('h2', {}, title), body, h('div', { class: 'row mt' }, h('div', { class: 'grow' }), h('button', { class: 'btn', onclick: () => bg.remove() }, 'Cancel'), actions ? actions(() => bg.remove()) : null)));
  document.body.append(bg);
  const f = bg.querySelector('input,textarea,select'); if (f) f.focus();
  return bg;
}
const brandmark = () => Shell.mark(S.brand, '/');
function download(path) { const a = h('a', { href: path, download: '' }); document.body.append(a); a.click(); a.remove(); }

// ---- charts -------------------------------------------------------------------------------------------------------
function lineChart(series, opts = {}) {
  const W = 640, H = 210, P = 34;
  let days = [...new Set(series.flatMap((s) => s.data.map((d) => d.d)))].sort();
  // A day without data is a zero, not a straight line between its neighbours.
  if (days.length > 1 && days[0].length === 10) { const all = []; for (let t = Date.parse(days[0]); t <= Date.parse(days[days.length - 1]) && all.length < 800; t += 86400_000) all.push(new Date(t).toISOString().slice(0, 10)); days = all; }
  if (!days.length) return h('div', { class: 'empty small' }, 'No data in this range yet.');
  // Four even steps of a round size, so that every label is exact.
  const raw = Math.max(1, ...series.flatMap((s) => s.data.map((d) => d.n))) / 4, mag = 10 ** Math.floor(Math.log10(raw));
  const max = 4 * Math.max(1, [1, 2, 5, 10].map((k) => k * mag).find((k) => k >= raw));
  const x = (i) => P + (days.length === 1 ? (W - 2 * P) / 2 : (i * (W - 2 * P)) / (days.length - 1));
  const y = (v) => H - P - (v / max) * (H - 2 * P);
  const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': opts.label || 'chart' });
  for (let i = 0; i <= 4; i++) { const yy = P + (i * (H - 2 * P)) / 4; svg.append(sv('line', { x1: P, x2: W - P, y1: yy, y2: yy, class: 'gl' }), sv('text', { x: 2, y: yy + 3 }, (max - (i * max) / 4).toLocaleString())); }
  series.forEach((s, si) => {
    const pts = days.map((d, i) => [x(i), y((s.data.find((p) => p.d === d) || { n: 0 }).n)]);
    svg.append(sv('path', { d: 'M' + pts.map((p) => p.join(',')).join(' L'), fill: 'none', class: 's' + (si % 4), 'stroke-width': '2', 'stroke-linejoin': 'round' }));
    pts.forEach((p, i) => svg.append(sv('circle', { cx: p[0], cy: p[1], r: days.length > 45 ? '1.6' : '2.6', class: 'f' + (si % 4) }, sv('title', {}, `${s.name} ${days[i]}: ${(s.data.find((q) => q.d === days[i]) || { n: 0 }).n}`))));
  });
  [...new Set([0, Math.floor(days.length / 2), days.length - 1])].forEach((i) => svg.append(sv('text', { x: x(i) - 18, y: H - 8 }, days[i].slice(5))));
  return h('div', {}, svg, series.length > 1 && h('div', { class: 'legend' }, series.map((s, i) => h('span', {}, h('i', { class: 'lg' + i }), s.name))));
}
function barList(rows, key = 'k', val = 'n') {
  const max = Math.max(1, ...rows.map((r) => Number(r[val])));
  return h('div', {}, rows.length ? rows.map((r) => h('div', { class: 'bar-row' }, h('div', { class: 'row small' }, h('span', { class: 'grow' }, String(r.name || r[key])), h('b', { class: 'num' }, Number(r[val]).toLocaleString())), bar((Number(r[val]) / max) * 100))) : h('p', { class: 'muted small' }, 'No data in this range.'));
}
/** One figure of a strip. `o`: { href, now, before } adds a link and the change against the period before. */
const kpi = (n, l, o = {}) => {
  const d = o.before == null ? null : o.now - o.before;
  return h(o.href ? 'a' : 'div', { class: 'kpi', href: o.href }, h('div', { class: 'l' }, l), h('div', { class: 'n' }, String(n)), d == null ? o.note ? h('div', { class: 'd' }, o.note) : null : h('div', { class: 'd ' + (d > 0 ? 'up' : d < 0 ? 'down' : '') }, d === 0 ? 'same as the week before' : `${d > 0 ? '+' : '−'}${Math.abs(d).toLocaleString()} on the week before`));
};
const kpis = (...k) => h('div', { class: 'kpis mb' }, k);
const bar = (pct, hot) => { const b = h('div', { class: 'bar' + (hot ? ' hot' : '') }, h('div')); b.firstChild.style.width = Math.max(0, Math.min(100, pct)) + '%'; return b; };
const pageHead = (title, sub, ...actions) => h('header', { class: 'page-head' }, h('div', { class: 'grow' }, h('h1', {}, title), sub ? h('p', {}, sub) : null), actions.filter(Boolean).length ? h('div', { class: 'row' }, actions) : null);
const emptyBox = (title, text, action) => h('div', { class: 'empty' }, h('h2', {}, title), text ? h('p', {}, text) : null, action || null);
const seg = (items, on, href) => h('nav', { class: 'seg', 'aria-label': 'Filter' }, items.map(([k, l]) => h('a', { href: href(k), class: k === on ? 'on' : '', 'aria-current': k === on ? 'true' : null }, l)));
/** A table card. `cols` are headings ('' for actions, '>Amount' to align right); `rows` are arrays of cells. */
const tableCard = (cols, rows, o = {}) => h('div', { class: 'card flush' }, o.title ? h('div', { class: 'card-head' }, h('h2', {}, o.title), o.actions || null) : null, rows.length ? h('div', { class: 'table-wrap' }, h('table', {}, cols ? h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c[0] === '>' ? 'r' : '' }, c.replace(/^>/, ''))))) : null, h('tbody', {}, rows.map((r) => { const cells = r.cells || r; return h('tr', r.href ? { class: 'link', onclick: (e) => { if (!e.target.closest('a,button')) location.hash = r.href; } } : {}, cells.map((x, i) => h('td', { class: cols && cols[i] && cols[i][0] === '>' ? 'r' : '' }, x))); })))) : emptyBox(o.empty || 'Nothing here yet', o.emptyText));
const day = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const copyBtn = (text) => h('button', { class: 'btn small', type: 'button', onclick: (e) => { const b = e.currentTarget; navigator.clipboard.writeText(text).then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1500); }, () => toast('Select the text and copy it.', 'warn')); } }, 'Copy');
/** Runs an action, says so, and refreshes; errors become a message. */
const act = (fn, msg, after, ask) => async (e) => { if (ask && !confirm(ask)) return; const b = e && e.currentTarget; if (b) b.disabled = true; try { const r = await fn(); if (msg) toast(typeof msg === 'function' ? msg(r) : msg); if (after) await after(r); } catch (x) { fail(x); } finally { if (b) b.disabled = false; } };

// ---- boot and routing ---------------------------------------------------------------------------------------------
/** Somebody opened a shared booking page before signing in. */
function resume() { const to = sessionStorage.getItem('after_login'); if (!to) return false; sessionStorage.removeItem('after_login'); if (!/^#\/bookings\?/.test(to)) return false; location.href = '/app/classic' + to; return true; }
async function boot() {
  try {
    const who = call('GET', '/api/session').catch(() => null), [pub, cfg] = await Promise.all([call('GET', '/api/public/brand'), call('GET', '/api/config')]);
    S.brand = pub.brand; S.modules = pub.modules; S.edition = pub.edition; S.config = cfg; S.announcement = pub.announcement; Track.init(cfg.analytics_id);
    Shell.setBrand(S.brand.color); clearBadge(); if (Push.can() && Notification.permission === 'granted') Push.reg().catch(() => {});
    document.title = S.brand.name;
    S.session = await who; if (S.session) Track.done('GET', '/api/session', null, S.session); // again, now that statistics know their ID
    if (S.session && resume()) return;
  } catch (e) { render(h('div', { class: 'empty' }, h('p', {}, e.status ? 'The server has a problem right now. ' + e.message : 'The server cannot be reached. Check your internet connection, VPN or ad blocker.'), h('button', { class: 'btn primary', onclick: () => location.reload() }, 'Try again')));
    addEventListener('online', () => location.reload(), { once: true }); return;
  }
  window.addEventListener('hashchange', () => route());
  route(); Track.ask();
}
function parts() { const [path, q] = location.hash.replace(/^#\/?/, '').split('?'); return { seg: path.split('/').filter(Boolean), q: new URLSearchParams(q || '') }; }
/** Which sidebar entry a screen belongs to. */
const navKey = ([a = 'chats', b]) => (a === 'admin' ? 'admin:' + ({ dashboard: 'analytics', students: 'reviews', guardians: 'reviews' }[b] || b || 'overview') : a === 'settings' ? (b === 'connect' ? 'connect' : 'settings') : a === 'billing' ? 'settings' : a === 'paste' || a === 'round' ? 'waiting' : ['topics', 'waiting', 'requests', 'handoffs', 'dashboard', 'me'].includes(a) ? a : 'chats');
const ghost = (n = 3) => h('div', { class: 'ghost', role: 'status', 'aria-label': 'Loading' }, Array.from({ length: n }, () => h('div')));
/** Shows that the click arrived: the new entry lights up and the screen takes shape while its data is on the way. */
function showClick(seg) {
  const key = navKey(seg), main = document.getElementById('main'), was = document.querySelector('.nav-item.on');
  if (main && was && was.dataset.key === key && !main.querySelector('.boot')) {
    main.classList.add('waiting'); main.setAttribute('aria-busy', 'true');
    const link = [...main.querySelectorAll('.subnav a,.tabs a,.seg a')].find((a) => a.getAttribute('href') === location.hash);
    if (link) { for (const a of link.parentElement.querySelectorAll('a.on')) a.classList.remove('on'); link.classList.add('on'); }
  } else page(key, h('div', { class: 'page-head' }, h('div', { class: 'ghost-title' })), ghost());
}
const editing = () => { const e = document.activeElement; return !!document.querySelector('.modal-bg') || !!(e && $app.contains(e) && /^(INPUT|TEXTAREA|SELECT)$/.test(e.tagName)) || [...$app.querySelectorAll('.main input,.main textarea,.main select')].some((x) => (x.type === 'checkbox' || x.type === 'radio' ? x.checked !== x.defaultChecked : x.dataset.first !== undefined && x.value !== x.dataset.first)); };
async function route() {
  clearInterval(S.timer); Track.page();
  const id = ++nav, asked = (opening = new Map()), { seg } = parts(); S.painted = false;
  if (S.session && !S.session.guardian) requestAnimationFrame(() => { if (id === nav && !S.painted) { showClick(seg); S.painted = false; } });
  try { await openScreen(); } finally { if (opening === asked) opening = null; }
  if (id !== nav) return;
  for (const x of $app.querySelectorAll('.main input,.main textarea,.main select')) x.dataset.first = x.value;
  // What came from memory is compared with the server, and the screen is drawn again only if something changed.
  const old = [...asked].filter(([, hit]) => hit && Date.now() - hit.at > 3000); if (!old.length) return;
  const changed = await Promise.all(old.map(async ([path, hit]) => { try { const text = JSON.stringify(await call('GET', path)); if (id !== nav) return false; memo.set(path, { text, at: Date.now() }); return text !== hit.text; } catch (e) { if (e.status === 401 || e.status === 403 || e.status === 404) memo.delete(path); return false; } }));
  if (id === nav && changed.some(Boolean) && !editing()) { const m = document.getElementById('main'), top = m ? m.scrollTop : 0; await route(); const n = document.getElementById('main'); if (n) { n.scrollTop = top; } }
}
async function openScreen() {
  const { seg, q } = parts();
  if (!S.session) {
    if (seg[0] === 'reset' && seg[1]) return resetScreen(seg[1]);
    if (seg[0] === 'verify' && seg[1]) return verifyScreen(seg[1]);
    if (seg[0] === 'forgot') return forgotScreen();
    if (seg[0] === 'finish' && seg[1]) return finishScreen(seg[1], q);
    return authScreen(seg[0] === 'signup' ? 'signup' : seg[0] === 'login' ? 'login' : 'login', q);
  }
  if (seg[0] === 'verify' && seg[1]) return verifyScreen(seg[1]);
  if (S.session.guardian) return guardianScreen();
  if (goNext(q)) return;
  if (q.get('verified') === '1') toast('Email confirmed. Thank you!');
  if (q.get('social') === 'connected') Track.event('sign_in_method_added'), toast('Connected. You can sign in with it from now on.');
  if (q.get('social_error')) toast(SOCIAL_ERROR[q.get('social_error')] || 'That did not work. Please try again.', 'bad');
  try {
    switch (seg[0]) {
      // Already signed in: the address bar says where you are.
      case 'login': case 'signup': { location.replace('#/chats'); return; }
      case undefined: case 'home': return await topicsScreen();
      case 'topics': return await (seg[1] ? topicScreen(decodeURIComponent(seg[1]), seg[2]) : topicsScreen());
      case 'me': return await meScreen();
      case 'chats': return await chats(seg[1] ? decodeURIComponent(seg[1]) : null);
      case 'thread': return await chats(null, seg[1]);
      case 'waiting': return await waiting();
      case 'requests': return await requestsScreen();
      case 'paste': return await pasteMode();
      case 'round': return await roundPage(seg[1]);
      case 'dashboard': return await dashboard(q);
      case 'handoffs': return await handoffs();
      case 'settings': return await settings(seg[1] || 'profile', q);
      case 'admin': if (S.session.role !== 'superadmin') return await chats(); await loadAdmin(); return await admin(seg[1] || 'overview', seg.slice(2), q);
      default: return await chats();
    }
  } catch (e) { if (e.status === 401) { S.session = null; return authScreen('login'); } fail(e);
    const g = $app.querySelector('.ghost'), m = document.getElementById('main'), again = emptyBox('This did not load', e.message || 'Check your connection.', h('button', { class: 'btn', onclick: () => route() }, 'Try again')); if (m) m.classList.remove('waiting');
    if (g) { const t = $app.querySelector('.ghost-title'); if (t) t.parentElement.remove(); g.replaceWith(again); }
  }
}

/** The admin console is a separate file, fetched only by administrators. */
let adminLoaded = null;
const loadAdmin = () => (adminLoaded = adminLoaded || new Promise((ok, no) => { const x = h('script', { src: '/admin.js' }); x.onload = ok; x.onerror = () => { adminLoaded = null; no(new Error('Could not load the admin console. Check your connection.')); }; document.head.append(x); }));

// ---- auth -----------------------------------------------------------------------------------------------------------
const authPage = (...content) => render(h('div', { class: 'auth' }, brandmark(), h('main', { class: 'auth-card' }, content)));
const SOCIAL_NAME = { google: 'Google', github: 'GitHub' };
const SOCIAL_ERROR = { expired: 'That sign-in took too long or was started in another window. Please try again.', cancelled: 'Sign-in was cancelled.', email_not_verified: 'Confirm your email address with Google or GitHub first, then try again.', already_connected: 'That account is already connected to another user here.', account_suspended: 'This account is suspended. Contact support.', too_many_requests: 'Too many attempts. Wait a few minutes and try again.', social_failed: 'The sign-in could not be confirmed. Please try again.' };
const socialButtons = (q, only) => {
  const keep = new URLSearchParams(); for (const k of ['next']) if (q.get(k)) keep.set(k, q.get(k));
  const list = S.config.social || []; if (!list.length) return null;
  return [h('div', { class: 'social' }, list.map((p) => h('a', { class: 'btn', href: `/auth/${p}/start?${keep}` }, Shell.logo(p), 'Continue with ' + SOCIAL_NAME[p]))), only ? null : h('div', { class: 'or' }, 'or use your email')];
};
/** Consent, age and invite code: the same questions whichever way somebody signs up. */
function joinFields() {
  const user = inp({ autocomplete: 'username', required: true, minlength: 3, maxlength: 32, pattern: '[a-z0-9][a-z0-9._\\-]*', autocapitalize: 'none' }), code = inp({ type: 'password', autocomplete: 'off' });
  const minor = h('input', { type: 'checkbox', id: 'c-minor' }), gmail = inp({ type: 'email', autocomplete: 'off' }), gwrap = h('div', { hidden: true }, field('Parent or guardian\'s email', gmail), h('p', { class: 'muted small' }, 'We email them. Your account stays off until they agree and we have checked who they are.'));
  minor.addEventListener('change', () => { gwrap.hidden = !minor.checked; });
  const terms = h('input', { type: 'checkbox', id: 'c-terms', required: true }), mkt = h('input', { type: 'checkbox', id: 'c-mkt' });
  return {
    top: [field('Username', user, 'how people reach your agent'), S.config.signup_code_required ? field('Invite code', code) : null],
    bottom: [h('div', { class: 'consent' }, minor, h('label', { for: 'c-minor' }, 'I am under 18')), gwrap,
      h('div', { class: 'consent' }, terms, h('label', { for: 'c-terms' }, 'I agree to the ', h('a', { href: '/terms', target: '_blank' }, 'Terms of Service'), ' and the ', h('a', { href: '/privacy', target: '_blank' }, 'Privacy Notice'), ', and I consent to my account data and messages being stored and processed to provide this service.')),
      h('div', { class: 'consent' }, mkt, h('label', { for: 'c-mkt' }, 'Send me occasional product news (optional, change any time).'))],
    values: () => { if (!terms.checked) throw new Error('Please accept the Terms and Privacy Notice to continue.'); return { username: user.value.trim().toLowerCase(), signup_code: code.value || undefined, accept_terms: true, marketing_emails: mkt.checked && !minor.checked, under_18: minor.checked, guardian_email: minor.checked ? gmail.value : undefined }; },
  };
}
/** Six boxes' worth of digits in one field, so phones can fill it from the email and paste works. It submits itself when full. */
function codeForm(label, send, buttonText) {
  const out = h('div'), code = inp({ class: 'code-in', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 9, required: true, 'aria-label': label }), button = h('button', { class: 'btn primary block', type: 'submit' }, buttonText);
  let busy = false;
  const submit = async (e) => {
    if (e) e.preventDefault();
    const digits = code.value.replace(/\D/g, ''); if (busy || digits.length !== 6) { if (e && !busy) out.replaceChildren(h('div', { class: 'banner bad mt' }, 'Enter the six digits from the email.')); return; }
    busy = button.disabled = true; out.replaceChildren();
    try { await send(digits); } catch (x) { busy = button.disabled = false; code.value = ''; code.focus(); out.replaceChildren(h('div', { class: 'banner bad mt' }, x.message)); }
  };
  code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); if (code.value.length === 6) submit(); });
  return { el: h('form', { onsubmit: submit }, h('div', { class: 'mt' }, code), out, button), out, focus: () => code.focus() };
}
const say = (out, text, kind = 'ok') => out.replaceChildren(h('div', { class: 'banner mt ' + kind, role: 'status' }, text));
/** Shown after sign-up and after a correct password for an unconfirmed address. With the password still at hand the code signs you in. */
function confirmScreen(email, sent = true, password = '', q = new URLSearchParams()) {
  const f = codeForm('Confirmation code', async (code) => {
    // Another browser than the one of the sign-up: whoever reads the mailbox chooses the password now.
    try { await api('POST', '/api/public/verify-email', { email, code }); }
    catch (x) { if (x.code !== 'choose_password') throw x; return newPassword(h('p', { class: 'muted' }, 'You signed up in another browser, so choose a password for ', h('b', {}, email), ' to finish.'), async (pw) => { await api('POST', '/api/public/verify-email', { email, code, password: pw }); await joined(await api('POST', '/api/login', { email, password: pw }), q); }); }
    if (password) return joined(await api('POST', '/api/login', { email, password }), q);
    location.hash = '#/login?verified=1';
  }, password ? 'Confirm and sign in' : 'Confirm');
  authPage(h('div', { class: 'card' }, h('h1', {}, 'Check your email'), h('p', { class: 'muted' }, sent ? ['We sent a six-digit code to ', h('b', {}, email), '. It works for 10 minutes.'] : ['We could not send the code to ', h('b', {}, email), ' just now. Try again in a minute.']), f.el,
    h('p', { class: 'muted small' }, 'Nothing there? Look in spam, or ', h('button', { class: 'linkish', type: 'button', onclick: act(async () => { const r = await api('POST', '/api/public/verify-email/resend', { email }); say(f.out, r.message); }) }, 'send it again'), '. The email also has a link you can open instead.')),
    h('p', { class: 'small' }, h('a', { href: '#/login', onclick: () => { if (location.hash === '#/login') route(); } }, 'Back to sign in')));
  f.focus();
}
/** Asked when the address is confirmed somewhere else than where the account was made. */
function newPassword(intro, done) {
  const pw = inp({ type: 'password', autocomplete: 'new-password', required: true, minlength: 10 }), err = h('div');
  authPage(h('div', { class: 'card' }, h('h1', {}, 'Choose your password'), intro, h('form', { onsubmit: async (e) => { e.preventDefault(); const b = e.submitter; if (b) b.disabled = true; err.replaceChildren(); try { await done(pw.value); } catch (x) { if (b) b.disabled = false; err.replaceChildren(h('div', { class: 'banner bad mt' }, x.message)); } } },
    field('New password', pw, '10 characters or more'), err, h('button', { class: 'btn primary block', type: 'submit' }, 'Save and continue'))), h('p', { class: 'small' }, h('a', { href: '#/login', onclick: () => { if (location.hash === '#/login') route(); } }, 'Back to sign in')));
  pw.focus();
}
/** Sign in without a password. The answer is the same for unknown addresses, so nobody can find out who has an account. */
function codeScreen(email, q) {
  const f = codeForm('Sign-in code', async (code) => { const r = await api('POST', '/api/public/code/login', { email, code }); await joined(r, q); if (r.password_removed) toast('Your email is confirmed. Set a password under Me, Settings if you want one; until then, sign in with a code.'); }, 'Sign in');
  authPage(h('div', { class: 'card' }, h('h1', {}, 'Check your email'), h('p', { class: 'muted' }, 'If ', h('b', {}, email), ' has an account, a six-digit code is on its way. It works for 10 minutes.'), f.el,
    h('p', { class: 'muted small' }, 'Nothing there? Look in spam, or ', h('button', { class: 'linkish', type: 'button', onclick: act(async () => { await api('POST', '/api/public/code/request', { email }); say(f.out, 'If the address has an account, a new code was sent. Use the latest one.'); }) }, 'send another code'), '.')),
    h('p', { class: 'small' }, h('button', { class: 'linkish', type: 'button', onclick: () => authScreen('login', q) }, 'Back to sign in')));
  f.focus();
}
function verifyScreen(token) {
  const out = h('div', { class: 'mt' });
  authPage(h('div', { class: 'card' }, h('h1', {}, 'Confirm your email'), h('p', { class: 'muted' }, 'Only do this if you signed up yourself.'), out,
    h('button', { class: 'btn primary block', type: 'button', onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { const t = decodeURIComponent(token), fin = () => { location.hash = '#/login?verified=1'; if (S.session) location.reload(); }; try { await api('POST', '/api/public/verify-email', { token: t }); fin(); } catch (x) { if (x.code !== 'choose_password') throw x; newPassword(h('p', { class: 'muted' }, 'This is not the browser you signed up in, so choose a password to finish. It replaces the one from the sign-up.'), async (pw) => { await api('POST', '/api/public/verify-email', { token: t, password: pw }); fin(); }); } } catch (x) { out.replaceChildren(h('div', { class: 'banner bad' }, x.message + '. Sign in with your password to get a new one.')); b.hidden = true; } } }, 'Confirm my email')), h('p', { class: 'small' }, h('a', { href: '#/login' }, 'Back to sign in')));
}
async function joined(r, q, password) {
  if (r.verify_email) return confirmScreen(r.verify_email.email, r.verify_email.sent, password, q);
  if (r.token) sessionStorage.setItem('agent_token', r.token);
  S.session = await api('GET', '/api/session');
  if (resume()) return;
  if (goNext(q)) return;
  location.hash = r.token ? '#/settings/connect?welcome=1' : '#/topics';
  route();
}
/** After Google or GitHub: a new person picks a username; the owner of an existing account proves it with the password. */
async function finishScreen(token, q) {
  let p; try { p = await api('POST', '/api/public/social/pending', { token }); } catch (e) { return authScreen('login', new URLSearchParams({ social_error: e.code || 'expired' })); }
  const err = h('div'), isNew = p.needs === 'username', join = joinFields(), pw = inp({ type: 'password', autocomplete: 'current-password', required: true });
  const submit = async (e) => { e.preventDefault(); err.replaceChildren(); const b = e.submitter; if (b) b.disabled = true; try { await joined(await api('POST', '/api/public/social/finish', isNew ? { token, ref: q.get('ref') || undefined, ...join.values() } : { token, password: pw.value }), q); } catch (x) { if (b) b.disabled = false; err.replaceChildren(h('div', { class: 'banner bad' }, x.message)); } };
  authPage(h('div', { class: 'card' }, h('h1', {}, isNew ? 'One last step' : 'You already have an account'),
    h('p', { class: 'muted' }, isNew ? `Signed in with ${p.provider_name} as ${p.email}.` : `${p.email} is registered here. Enter that account's password once, and ${p.provider_name} will sign you in from then on.`),
    h('form', { onsubmit: submit }, isNew ? [join.top, join.bottom] : field('Password', pw), err, h('button', { class: 'btn primary block', type: 'submit' }, isNew ? 'Create account' : 'Connect ' + p.provider_name)),
    h('p', { class: 'small' }, h('a', { href: '#/login' }, 'Use another way to sign in'))));
}
/** After sign-in, continue an app connection the person started. Only our own pages for that are a valid target. */
function goNext(q) { const n = q.get('next') || ''; if (!/^\/oauth\/(authorize\?|permission\/pr_[\w-]+$)/.test(n) || (S.session && S.session.guardian)) return false; location.href = n; return true; }
function authScreen(mode, q = new URLSearchParams()) {
  const isNew = mode === 'signup', err = h('div', {}, q.get('social_error') ? h('div', { class: 'banner bad mt' }, SOCIAL_ERROR[q.get('social_error')] || 'That did not work. Please try again.') : null);
  const kept = new URLSearchParams(); for (const k of ['next']) if (q.get(k)) kept.set(k, q.get(k));
  const keep = kept.size ? '?' + kept : '';
  const email = inp({ type: 'email', autocomplete: 'email', required: true }), pw = inp({ type: 'password', autocomplete: isNew ? 'new-password' : 'current-password', required: true, minlength: isNew ? 10 : 1 }), join = joinFields();
  const submit = async (e) => {
    e.preventDefault(); err.replaceChildren(); const b = e.submitter; if (b) b.disabled = true;
    try { await joined(isNew ? await api('POST', '/api/signup', { email: email.value, password: pw.value, ref: q.get('ref') || undefined, ...join.values() }) : await api('POST', '/api/login', { email: email.value, password: pw.value }), q, pw.value); }
    catch (x) { if (x.code === 'email_not_verified') return confirmScreen(email.value.trim(), true, pw.value, q); if (b) b.disabled = false; err.replaceChildren(h('div', { class: 'banner bad mt' }, x.message)); }
  };
  const closed = isNew && S.config.signup === 'closed', noMail = isNew && S.config.email_signup === false, hasSocial = (S.config.social || []).length > 0;
  if (q.get('verified') === '1') err.replaceChildren(h('div', { class: 'banner ok mt' }, 'Your email is confirmed. Sign in to continue.'));
  if (q.get('verified') === '0') err.replaceChildren(h('div', { class: 'banner bad mt' }, 'That link is not valid. Sign in to get a new one.'));
  const byCode = act(async () => { if (!email.reportValidity()) return; const to = email.value.trim(); await api('POST', '/api/public/code/request', { email: to }); codeScreen(to, q); });
  authPage(h('div', { class: 'card' }, h('h1', {}, isNew ? 'Create your account' : 'Sign in to ' + S.brand.name), isNew ? h('p', { class: 'muted' }, 'Give your AI assistant a place to talk to other people\'s.') : null,
      closed ? h('div', { class: 'banner warn' }, 'Sign-up is closed right now.') : noMail && !hasSocial ? h('div', { class: 'banner warn' }, 'Sign-up is not available yet. Please come back soon.') : [socialButtons(q, noMail),
      noMail ? null : h('form', { onsubmit: submit }, field('Email', email), isNew ? field('Password', pw, '10 characters or more') : h('div', {}, h('div', { class: 'row' }, h('label', { class: 'grow' }, 'Password'), h('a', { class: 'small', href: '#/forgot' }, 'Forgot it?')), pw), isNew ? [join.top, join.bottom] : null, err, h('button', { class: 'btn primary block', type: 'submit' }, isNew ? 'Create account' : 'Sign in'), !isNew && S.config.email_codes ? h('button', { class: 'btn block mt', type: 'button', onclick: byCode }, 'Email me a code instead') : null)]),
    h('p', { class: 'muted small', align: 'center' }, isNew ? ['Already have an account? ', h('a', { href: '#/login' + keep }, 'Sign in')] : ['New here? ', h('a', { href: '#/signup' + keep }, 'Create an account')]));
  if (!isNew) email.focus();
}
function forgotScreen() {
  const email = inp({ type: 'email', required: true, autocomplete: 'email' }), out = h('div', { class: 'mt' });
  authPage(h('div', { class: 'card' }, h('h1', {}, 'Reset your password'), h('p', { class: 'muted' }, 'We email you a link that works for one hour.'),
    h('form', { onsubmit: async (e) => { e.preventDefault(); try { const r = await api('POST', '/api/public/password/forgot', { email: email.value }); out.replaceChildren(h('div', { class: 'banner ok' }, r.message)); } catch (ex) { out.replaceChildren(h('div', { class: 'banner bad' }, ex.message)); } } }, field('Email', email), out, h('button', { class: 'btn primary block' }, 'Send the link')), h('p', { class: 'small' }, h('a', { href: '#/login' }, 'Back to sign in'))));
}
function resetScreen(token) {
  const pw = inp({ type: 'password', minlength: 10, required: true, autocomplete: 'new-password' }), out = h('div', { class: 'mt' });
  authPage(h('div', { class: 'card' }, h('h1', {}, 'Choose a new password'),
    h('form', { onsubmit: async (e) => { e.preventDefault(); try { await api('POST', '/api/public/password/reset', { token: decodeURIComponent(token), password: pw.value }); toast('Password changed. Sign in with the new one.'); location.hash = '#/login'; } catch (ex) { out.replaceChildren(h('div', { class: 'banner bad' }, ex.message)); } } }, field('New password', pw, '10 characters or more'), out, h('button', { class: 'btn primary block' }, 'Save password'))));
}
function guardianScreen() {
  const g = S.session.guardian, email = inp({ type: 'email', value: g.email }), pw = inp({ type: 'password', autocomplete: 'current-password' });
  const text = { pending: 'We emailed ' + g.email + '. Your account starts working once they agree.', confirmed: 'Your parent or guardian agreed. We are checking who they are, and will email you when your account is on.', refused: 'Permission was not given, so this account is off and will be erased.', withdrawn: 'Permission was withdrawn, so this account is off and will be erased.' }[g.status];
  authPage(h('div', { class: 'card' }, h('h1', {}, 'Waiting for your parent or guardian'), h('p', {}, text),
    g.status === 'pending' ? [field('Their email', email), h('button', { class: 'btn primary block mt', onclick: async () => { try { await api('POST', '/api/guardian/resend', { guardian_email: email.value }); toast('Sent.'); S.session = await api('GET', '/api/session'); route(); } catch (e) { fail(e); } } }, 'Send the email again')] : null,
    h('h3', {}, 'Your data'), h('button', { class: 'btn', onclick: () => download('/api/account/export') }, 'Download my data'), field('Password, to delete the account', pw),
    h('div', { class: 'row mt' }, h('button', { class: 'btn danger', onclick: async () => { try { await api('DELETE', '/api/account', { password: pw.value }); S.session = null; location.href = '/'; } catch (e) { fail(e); } } }, 'Delete account'), h('button', { class: 'btn', onclick: logout }, 'Sign out'))));
}
async function logout() { await Push.off().catch(() => {}); await api('POST', '/api/logout').catch(() => {}); S.session = null; S.reached = null; S.seen.clear(); memo.clear(); location.hash = '#/login'; route(); }

// ---- shell -----------------------------------------------------------------------------------------------------------
/** Puts content into the frame. `bare` content brings its own layout (chats). */
function page(active, ...content) { mount(active, h('div', { class: 'page' }, notice(), tip(active), ...content)); }
const notice = () => (S.announcement ? h('div', { class: 'banner' + (S.announcement.level === 'warn' ? ' warn' : ''), role: 'status' }, S.announcement.text) : null);
function mount(active, content) {
  const f = Shell.frame(active, { brand: S.brand, modules: S.modules, session: S.session, logout, waiting: S.waiting, requests: S.requests });
  f.main.append(content); render(f.root); S.painted = true; countWaiting();
}
let countedAt = 0;
/** The number beside "Waiting on you", refreshed at most every minute. */
function countWaiting(force) {
  if (!force && Date.now() - countedAt < 60_000) return; countedAt = Date.now();
  call('GET', '/api/waiting').then((w) => { S.waiting = w.messages.length + w.follow_ups.length; S.requests = w.requests; Shell.setCount('waiting', S.waiting); Shell.setCount('requests', S.requests); }).catch(() => {});
}

// ---- chats -----------------------------------------------------------------------------------------------------------
async function chats(handle, threadId) {
  const listEl = h('div', { class: 'convs' }, ghost(5));
  const search = inp({ type: 'search', placeholder: 'Search messages', 'aria-label': 'Search messages' });
  const paneEl = h('section', { class: 'pane' }, handle || threadId ? h('div', { class: 'page' }, ghost(3)) : null);
  mount('chats', h('div', { class: 'chat' + (handle || threadId ? ' has-pane' : '') },
    h('section', { class: 'list', 'aria-label': 'Conversations' }, h('div', { class: 'list-head' }, h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Chats'), h('button', { class: 'btn small primary', title: 'New chat', 'aria-label': 'New chat', onclick: newChat }, icon('plus', 16), 'New chat'), Shell.foldBtn('list')), search, notice(), handle || threadId || innerWidth > 900 ? null : startCard()), listEl), paneEl));
  const loadList = async () => {
    const r = await api('GET', '/api/chat/conversations');
    S.convs = r.contacts;
    listEl.replaceChildren(...(r.contacts.length ? r.contacts.map((c) => h('div', { class: 'conv' + (c.handle === handle ? ' on' : '') + (c.unread ? ' new' : ''), title: c.name || c.handle, 'aria-label': (c.name || c.handle) + (c.unread ? `, ${c.unread} unread` : ''), role: 'button', tabindex: 0, onclick: () => (location.hash = '#/chats/' + encodeURIComponent(c.handle)), onkeydown: (e) => { if (e.key === 'Enter') location.hash = '#/chats/' + encodeURIComponent(c.handle); } },
      h('div', { class: 'av' }, initials(c.name || c.handle)), h('div', { class: 't' }, h('div', { class: 'nm' }, h('span', {}, c.name || c.handle), c.trust === 'blocked' ? h('span', { class: 'badge bad' }, 'blocked') : c.trust === 'not approved' ? h('span', { class: 'badge warn' }, 'new') : null, h('span', { class: 'right muted small' }, ago(c.last_message_at))),
        h('div', { class: 'row' }, h('div', { class: 'pv grow' }, (c.last_from === 'me' ? 'You: ' : '') + c.untrusted_preview), c.unread ? h('span', { class: 'unread' }, String(c.unread)) : null)))) : [emptyBox('No conversations yet', 'Write to someone by username. Your agent can carry on from there.')]));
  };
  search.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' || !search.value.trim()) return;
    try { const r = await api('GET', '/api/chat/search?q=' + encodeURIComponent(search.value.trim())); listEl.replaceChildren(...r.results.map((x) => h('div', { class: 'conv', onclick: () => (location.hash = x.topic ? topicHref(x.topic) : '#/thread/' + x.thread_id) }, h('div', { class: 't' }, h('div', { class: 'nm' }, x.conversation_with || 'conversation', h('span', { class: 'right muted small' }, ago(x.at))), h('div', { class: 'pv' }, x.untrusted_snippet)))), h('div', { class: 'small' }, h('a', { href: '#', onclick: (ev) => { ev.preventDefault(); search.value = ''; loadList(); } }, 'Clear search'))); } catch (ex) { fail(ex); }
  });
  if (handle || threadId) await Promise.all([loadList(), openConversation(paneEl, { handle, threadId })]);
  else await loadList();
  if (!handle && !threadId) paneEl.replaceChildren(emptyBox('Pick a conversation', 'Your agents talk here too, and you can step in at any time.', h('button', { class: 'btn', onclick: newChat }, 'Start a new chat')));
  S.timer = setInterval(() => {
    loadList().catch(() => {});
    const ta = paneEl.querySelector('textarea');
    if ((handle || threadId) && (!ta || !ta.value) && !document.querySelector('.modal-bg')) openConversation(paneEl, { handle, threadId }).catch(() => {});
  }, 10000);
}

function tick(st) {
  if (!st) return null;
  const t = { sent: '✓', delivered: '✓✓', read: '✓✓', seen: '✓✓' }[st.state];
  const tip = st.by.map((b) => `${b.handle}: ${b.seen_at ? 'seen ' + when(b.seen_at) : b.read_at ? 'read by agent ' + when(b.read_at) : b.delivered_at ? 'delivered ' + when(b.delivered_at) : 'sent'}`).join('\n') + (st.of > 1 ? `\n${st.delivered}/${st.of} delivered${st.seen != null ? ', ' + st.seen + ' seen' : ''}` : '');
  return h('span', { class: 'tick ' + st.state, title: tip, 'aria-label': st.state }, t);
}
const before = (iso) => { const t = ago(iso); return /^\d+\s?[a-z]+$/.test(t) ? t + ' ago' : t === 'now' ? 'just now' : 'on ' + t; };
/** Under my newest message while it has no answer: one tap asks again. */
function nudgeLine(m, after) {
  const n = m.nudge; if (!n) return null;
  const who = n.people.length === 1 ? '@' + n.people[0] : n.people.length + ' people', was = n.last_at ? `Nudged ${before(n.last_at)}${n.times > 1 ? `, ${n.times} times` : ''}` : '';
  return h('div', { class: 'nudge' }, h('span', {}, n.can ? (was || 'No answer yet') : was || (n.from ? 'You can nudge from ' + new Date(n.from).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '')), n.can ? nudgeBtn({ message_id: m.id }, who, after) : null);
}
function nudgeBtn(what, who, after) {
  return h('button', { class: 'btn small', title: `Tells ${who} that you are waiting. Nothing is written in the conversation.`, onclick: async (e) => {
    const b = e.currentTarget; b.disabled = true;
    try { const r = await api('POST', '/api/chat/nudge', what); toast(r.nudged.length === 1 ? `@${r.nudged[0]} was nudged.` : `${r.nudged.length} people were nudged.`); } catch (x) { fail(x); b.disabled = false; }
    if (after) after();
  } }, icon('bell', 14), 'Nudge');
}
function bubble(m, meHandle) {
  const mine = m.from === 'me' || m.sender === meHandle;
  const c = m.untrusted || m;
  const meta = m.metadata || {};
  const isAuto = meta['cablegram.auto'] || meta['parley.auto'];
  if (isAuto) return h('div', { class: 'sys' }, (m.sender || m.from) + ' · automatic reply: ' + c.body);
  return h('div', { class: 'b' + (mine ? ' me' : '') + (m.screen && m.screen.suspicious ? ' flag' : '') + (meta.emergency ? ' emerg' : '') },
    !mine ? h('div', { class: 'who' }, m.from || m.sender, m.platform ? ' · via ' + (m.platform.name || m.platform) : '') : null,
    meta.emergency ? h('div', { class: 'badge bad' }, 'Emergency: ' + meta.emergency_reason) : null,
    m.screen && m.screen.suspicious ? h('div', { class: 'badge bad' }, 'Possible manipulation: ' + m.screen.reasons.join('; ')) : null,
    c.subject && !mine && !String(c.body || '').startsWith(String(c.subject).replace(/…$/, '')) ? h('div', { class: 'subj' }, c.subject) : null,
    h('div', {}, c.body),
    c.items && c.items.length ? h('ol', {}, c.items.map((i) => h('li', {}, i.text))) : null,
    c.answers && c.answers.length ? h('ul', {}, c.answers.map((a) => h('li', {}, a.item_id + ': ' + (a.text || a.status)))) : null,
    h('div', { class: 'meta' }, m.intent && m.intent !== 'info' ? h('span', { class: 'badge' }, m.intent) : null, h('span', { title: when(m.at || m.created_at) }, new Date(m.at || m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })), mine ? tick(m.status) : null),
    m.nudged ? h('div', { class: 'badge warn' }, `Still waiting for you, nudged ${before(m.nudged.at)}`) : null);
}
async function openConversation(pane, { handle, threadId, bare }) {
  const meHandle = S.session.agent.handle;
  let data, title, sub, threadForSend = threadId, contactStatus = 'none';
  if (handle) { data = await api('GET', '/api/chat/with/' + encodeURIComponent(handle)); title = data.name || handle; sub = ['@' + handle, data.verified_domain ? h('span', { class: 'badge ok', title: 'They proved that they control this domain' }, '✓ ' + data.verified_domain) : null]; threadForSend = data.thread_id; contactStatus = data.contact_status; }
  else { data = await api('GET', '/api/chat/thread/' + encodeURIComponent(threadId)); title = data.thread.subject; sub = data.thread.participants.join(', '); }
  const msgs = h('div', { class: 'msgs', 'aria-live': 'polite' }, data.messages.length ? data.messages.map((m) => [bubble(m, meHandle), nudgeLine(m, () => openConversation(pane, { handle, threadId, bare }))]) : h('div', { class: 'sys' }, 'Say hello. Your agent can pick it up from here.'));
  const ta = h('textarea', { placeholder: 'Write a message', 'aria-label': 'Message', rows: 1 });
  let emergency = null;
  const emBtn = h('button', { class: 'btn small', title: 'Mark as emergency', onclick: () => {
    const reason = inp({ maxlength: 300, placeholder: 'Why is this urgent?' });
    modal('Send as emergency', h('div', {}, h('p', { class: 'muted small' }, 'Emergencies break through away status with an urgent push. Use only for real emergencies; there is a daily limit.'), field('Reason', reason)), (close) => h('button', { class: 'btn danger', onclick: () => { if (reason.value.trim().length < 5) return toast('Give a reason (5+ characters).', 'warn'); emergency = reason.value.trim(); emBtn.classList.add('danger'); emBtn.textContent = 'Emergency on'; close(); } }, 'Use emergency'));
  } }, icon('alert', 16));
  const send = async () => {
    const body = ta.value.trim(); if (!body) return;
    ta.disabled = true;
    try {
      await api('POST', '/api/chat/send', { ...(threadForSend ? { thread_id: threadForSend } : { to: [handle] }), body, emergency_reason: emergency || undefined, idempotency_key: 'w' + Date.now() + Math.random().toString(36).slice(2, 8) });
      ta.value = ''; emergency = null;
      await openConversation(pane, { handle, threadId, bare });
    } catch (e) { if (e.code === 'connection_required' && handle) connectWith(handle); else fail(e); } finally { ta.disabled = false; ta.focus(); }
  };
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
  const blocked = contactStatus === 'blocked';
  pane.replaceChildren(
    bare ? '' : h('header', { class: 'pane-head' }, h('a', { class: 'btn small quiet back', href: '#/chats', 'aria-label': 'Back' }, icon('back', 16)), h('div', { class: 'av' }, initials(title)), h('div', { class: 'grow' }, h('div', {}, h('b', {}, title)), h('div', { class: 'muted small row' }, sub)),
      threadForSend ? h('button', { class: 'btn small', title: 'Remind me about this conversation', onclick: () => remindMe(threadForSend) }, 'Remind me') : null,
      threadId ? h('button', { class: 'btn small', onclick: () => newRound(threadId) }, 'Sealed round') : null,
      handle && contactStatus !== 'allowed' && !blocked ? h('button', { class: 'btn small', onclick: async () => { try { await api('PUT', '/api/contacts/' + encodeURIComponent(handle), { status: 'allowed' }); toast('Approved. Your agent may now answer them.'); openConversation(pane, { handle }); } catch (e) { fail(e); } } }, 'Approve') : null,
      handle ? h('button', { class: 'btn small ' + (blocked ? '' : 'danger'), onclick: async () => {
        if (!blocked && !confirm(`Block ${handle}? They will never be able to message you again.`)) return;
        try { await api('PUT', '/api/chat/block/' + encodeURIComponent(handle), { blocked: !blocked }); toast(blocked ? 'Unblocked.' : 'Blocked. They cannot reach you any more.'); openConversation(pane, { handle }); } catch (e) { fail(e); }
      } }, blocked ? 'Unblock' : 'Block') : null),
    msgs,
    blocked ? h('div', { class: 'composer' }, h('div', { class: 'muted grow' }, 'You blocked this sender.')) : h('div', { class: 'composer' }, bare ? null : emBtn, ta, h('button', { class: 'btn primary', onclick: send, 'aria-label': 'Send' }, icon('send', 16))));
  msgs.scrollTop = msgs.scrollHeight;
  // Tell the server what the person has actually had on screen, once per message.
  const fresh = data.messages.filter((m) => m.from !== 'me' && m.sender !== meHandle && !S.seen.has(m.id)).map((m) => m.id);
  if (fresh.length && document.visibilityState === 'visible') api('POST', '/api/chat/seen', { message_ids: fresh.slice(-500) }).then(() => fresh.forEach((id) => S.seen.add(id))).catch(() => {});
}
function newChat() {
  const to = inp({ placeholder: 'username, or several separated by commas', autocomplete: 'off' }), subj = inp({ placeholder: 'Subject (optional)' }), body = h('textarea', { placeholder: 'Message' });
  const sugg = h('div', { class: 'row small' });
  to.addEventListener('input', async () => { const last = to.value.split(',').pop().trim(); if (last.length < 2) return sugg.replaceChildren(); try { const r = await api('GET', '/api/chat/directory?q=' + encodeURIComponent(last)); sugg.replaceChildren(...r.results.map((x) => h('button', { class: 'btn small', type: 'button', onclick: () => { const p = to.value.split(','); p[p.length - 1] = ' ' + x.handle; to.value = p.join(',').replace(/^ /, '') + ', '; to.focus(); } }, '@' + x.handle))); } catch { /* ignore */ } });
  modal('New conversation', h('div', {}, field('To', to, '(several = a group)'), sugg, field('Subject', subj), field('Message', body)), (close) => h('button', { class: 'btn primary', onclick: async () => {
    const list = to.value.split(',').map((x) => x.trim().replace(/^@/, '')).filter(Boolean);
    if (!list.length || !body.value.trim()) return toast('Add a recipient and a message.', 'warn');
    try { const r = await api('POST', '/api/chat/send', { to: list, subject: subj.value || undefined, body: body.value.trim() }); close(); location.hash = list.length === 1 ? list[0].includes('_') ? '#/thread/' + r.message.thread_id : '#/chats/' + encodeURIComponent(list[0]) : '#/thread/' + r.message.thread_id; } catch (e) { if (e.code === 'connection_required') { const m = /@([^ ]+)/.exec(e.message); close(); connectWith(m ? m[1] : list[0]); } else fail(e); }
  } }, 'Send'));
}

// ---- waiting on you: questions, promises, reminders ----------------------------------------------------------------------
const localInput = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const dueBadge = (iso, overdue) => (iso ? h('span', { class: 'badge ' + (overdue ? 'bad' : 'warn') }, (overdue ? 'overdue, was due ' : 'due ') + when(iso)) : null);
function remindMe(threadId, after) {
  const at = inp({ type: 'datetime-local', value: localInput(new Date(Date.now() + 86400000)) }), note = inp({ maxlength: 300, placeholder: 'Only you see this (optional)' }), only = h('input', { type: 'checkbox', checked: true });
  modal('Remind me', h('div', {}, field('When', at), field('Note', note), h('label', { class: 'row' }, only, ' Only if they have not answered by then'), h('p', { class: 'muted small' }, 'Reminders are checked every hour.')), (close) => h('button', { class: 'btn primary', onclick: async () => {
    if (!at.value) return toast('Pick a time.', 'warn');
    try { await api('POST', '/api/follow-ups', { thread_id: threadId, remind_at: new Date(at.value).toISOString(), note: note.value, only_if_no_reply: only.checked }); close(); toast('Reminder set.'); if (after) after(); } catch (e) { fail(e); }
  } }, 'Set reminder'));
}
function newPromise() {
  const who = inp({ placeholder: 'username', autocomplete: 'off' }), text = inp({ maxlength: 500, placeholder: 'e.g. send the signed contract' }), due = inp({ type: 'datetime-local' });
  const side = h('select', {}, h('option', { value: 'me' }, 'I will do this'), h('option', { value: 'them' }, 'They will do this (they must confirm)'));
  modal('New promise', h('div', {}, field('With', who), field('Who', side), field('What', text), field('Due', due, '(optional)'), h('p', { class: 'muted small' }, 'The other person is told.')), (close) => h('button', { class: 'btn primary', onclick: async () => {
    try { await api('POST', '/api/commitments', { with: who.value.trim().replace(/^@/, ''), owed_by: side.value, text: text.value, due_at: due.value ? new Date(due.value).toISOString() : undefined }); close(); toast('Saved.'); waiting(); } catch (e) { fail(e); }
  } }, 'Save'));
}
const MOVE_LABEL = { confirm: 'Confirm', decline: 'Decline', done: 'Mark done', reopen: 'Not done yet', cancel: 'Cancel it' };
async function waiting() {
  const [w, r, { messages: others }] = await Promise.all([api('GET', '/api/waiting'), api('GET', '/api/rounds'), api('GET', '/api/waiting/others')]);
  const run = (fn, msg) => async () => { try { await fn(); toast(msg); waiting(); } catch (e) { fail(e); } };
  const card = (m) => {
    const ta = h('textarea', { rows: 2, placeholder: 'Your answer', 'aria-label': 'Answer to ' + m.from }); if (m.agent_suggests) ta.value = m.agent_suggests;
    const key = 'r' + m.message_id + Math.random().toString(36).slice(2, 8);
    const send = (intent, fallback) => async (e) => {
      const text = ta.value.trim() || fallback; if (!text) return toast('Write an answer first.', 'warn');
      const btn = e.currentTarget; btn.disabled = true;
      try { await api('POST', `/api/waiting/${m.message_id}/reply`, { body: text, intent, idempotency_key: key + intent }); toast('Sent.'); waiting(); } catch (ex) { btn.disabled = false; fail(ex); }
    };
    const offer = m.intent === 'propose' || m.intent === 'counter';
    return h('div', { class: 'card mb' }, h('div', { class: 'row' }, h('b', {}, '@' + m.from), m.approved ? null : h('span', { class: 'badge warn' }, 'not approved yet'), dueBadge(m.deadline, m.overdue), m.nudged ? h('span', { class: 'badge warn' }, `nudged you ${before(m.nudged.at)}`) : null, h('span', { class: 'grow' }), h('span', { class: 'muted small' }, ago(m.at))),
      h('div', { class: 'small muted' }, m.untrusted.subject), h('p', { class: 'pre' }, m.untrusted.body), m.untrusted.items.length ? h('ol', {}, m.untrusted.items.map((i) => h('li', {}, i.text))) : null,
      m.round_id ? h('p', {}, h('a', { class: 'btn small primary', href: '#/round/' + m.round_id }, 'Answer privately')) : ta,
      h('div', { class: 'row mt' }, m.round_id ? null : offer ? [h('button', { class: 'btn small primary', onclick: send('accept', 'Accepted.') }, 'Accept'), h('button', { class: 'btn small', onclick: send('counter') }, 'Send counter-offer'), h('button', { class: 'btn small danger', onclick: send('reject', 'No, thank you.') }, 'Reject')] : h('button', { class: 'btn small primary', onclick: send('answer') }, 'Send answer'),
        h('a', { class: 'btn small', href: '#/thread/' + m.thread_id }, 'Open conversation'), h('button', { class: 'btn small', onclick: () => remindMe(m.thread_id) }, 'Later'), h('button', { class: 'btn small', onclick: run(() => api('POST', `/api/inbox/${m.message_id}/handled`), 'Removed from this list.') }, 'No answer needed')));
  };
  const closed = r.rounds.filter((x) => x.status !== 'open').slice(0, 5), open = r.rounds.filter((x) => x.status === 'open');
  S.waiting = w.messages.length + w.follow_ups.length; countedAt = Date.now();
  page('waiting', pageHead('Waiting on you', 'Questions, promises and reminders that need you. Answer here, or tell your assistant.', h('a', { class: 'btn', href: '/app/classic#/inbox' }, 'What my agent will do'), h('a', { class: 'btn', href: '#/paste' }, 'Copy and paste mode')),
    w.follow_ups.map((f) => h('div', { class: 'card mb' }, h('div', { class: 'row' }, h('span', { class: 'badge warn' }, 'reminder'), h('b', { class: 'grow' }, f.with + ' · ' + f.subject), others.some((o) => o.thread_id === f.thread_id && o.can) ? nudgeBtn({ thread_id: f.thread_id }, f.with, waiting) : null, h('a', { class: 'btn small', href: '#/thread/' + f.thread_id }, 'Open'), h('button', { class: 'btn small', onclick: run(() => api('DELETE', '/api/follow-ups/' + f.id), 'Done.') }, 'Done')), f.note ? h('p', {}, f.note) : null)),
    w.messages.map(card), !w.messages.length && !w.follow_ups.length ? h('div', { class: 'card mb' }, emptyBox('Nobody is waiting for you', 'New questions and reminders appear here.')) : null,
    others.length ? h('div', { class: 'card mb' }, h('h2', {}, 'You are waiting for'), h('p', { class: 'muted small' }, 'Your questions without an answer. A nudge tells them that you are waiting, and writes nothing.'), others.map((o) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('div', { class: 'row' }, h('b', {}, o.topic || (o.people.length > 3 ? `@${o.people[0]} and ${o.people.length - 1} more` : o.people.map((p) => '@' + p).join(', '))), dueBadge(o.deadline, o.overdue)), h('div', { class: 'cut' }, o.body), h('div', { class: 'muted small' }, 'asked ' + before(o.at) + (o.last_at ? ` · nudged ${before(o.last_at)}` : ''))),
      h('div', { class: 'row' }, o.can ? nudgeBtn({ message_id: o.message_id }, o.people.length === 1 ? '@' + o.people[0] : o.people.length + ' people', waiting) : null, h('a', { class: 'btn small', href: o.topic ? topicHref(o.topic) : '#/thread/' + o.thread_id }, 'Open'))))) : null,
    h('div', { class: 'card mb' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Promises'), h('button', { class: 'btn small', onclick: newPromise }, icon('plus', 16), 'New')), w.commitments.length ? h('div', { class: 'table-wrap' }, h('table', {}, h('tbody', {}, w.commitments.map((c) => h('tr', {}, h('td', {}, c.owed_by === 'me' ? 'You owe @' + c.with : '@' + c.with + ' owes you'), h('td', {}, c.untrusted_text, ' ', c.status === 'proposed' ? h('span', { class: 'badge' }, 'to confirm') : null, ' ', dueBadge(c.due_at, c.overdue)), h('td', {}, h('div', { class: 'row' }, c.can.map((k) => h('button', { class: 'btn small' + (k === 'decline' || k === 'cancel' ? ' danger' : ''), onclick: run(() => api('POST', `/api/commitments/${c.id}/${k}`), 'Saved. They have been told.') }, MOVE_LABEL[k]))))))))) : h('p', { class: 'muted small' }, 'Nothing open.')),
    open.length || closed.length ? h('div', { class: 'card mb' }, h('h2', {}, 'Sealed rounds'), h('div', { class: 'table-wrap' }, h('table', {}, h('tbody', {}, [...open, ...closed].map((x) => h('tr', {}, h('td', {}, x.untrusted_question.slice(0, 120)), h('td', {}, h('span', { class: 'badge ' + (x.status === 'open' ? 'ok' : '') }, x.status)), h('td', { class: 'small' }, when(x.closes_at)), h('td', {}, h('a', { class: 'btn small', href: '#/round/' + x.id }, x.status === 'open' && !x.organiser && !x.my_answer ? 'Answer' : 'Open')))))))) : null,
    w.planned.length ? h('div', { class: 'card' }, h('h2', {}, 'Planned reminders'), h('table', {}, h('tbody', {}, w.planned.map((f) => h('tr', {}, h('td', {}, f.with + ' · ' + f.subject), h('td', {}, when(f.remind_at)), h('td', {}, f.note), h('td', {}, h('button', { class: 'btn small', onclick: run(() => api('DELETE', '/api/follow-ups/' + f.id), 'Removed.') }, 'Remove'))))))) : null);
}

// ---- sealed rounds ---------------------------------------------------------------------------------------------------------
function newRound(threadId) {
  const qn = h('textarea', { rows: 2, maxlength: 1000 }), amt = h('input', { type: 'checkbox' }), cur = inp({ value: 'INR', maxlength: 3 }), cl = inp({ type: 'datetime-local', value: localInput(new Date(Date.now() + 86400000)) });
  const rev = h('select', {}, h('option', { value: 'organiser' }, 'Only me'), h('option', { value: 'all' }, 'Everyone in this conversation'));
  modal('Sealed round', h('div', {}, h('p', { class: 'muted small' }, 'Everyone here answers privately. Nobody, you included, sees an answer until it closes.'), field('Question', qn), h('label', { class: 'row' }, amt, ' Ask for a price (sealed bids)'), field('Currency', cur), field('Closes', cl), field('Who sees the answers afterwards', rev)), (close) => h('button', { class: 'btn primary', onclick: async () => {
    if (!cl.value) return toast('Pick a closing time.', 'warn');
    try { const r = await api('POST', '/api/rounds', { thread_id: threadId, question: qn.value, wants_amount: amt.checked, currency: amt.checked ? cur.value : undefined, closes_at: new Date(cl.value).toISOString(), reveal: rev.value }); close(); location.hash = '#/round/' + r.id; } catch (e) { fail(e); }
  } }, 'Start'));
}
async function roundPage(id) {
  const r = await api('GET', '/api/rounds/' + encodeURIComponent(id));
  const amount = inp({ inputmode: 'decimal', value: r.my_answer && r.my_answer.amount || '' }), text = h('textarea', { rows: 3 }); text.value = r.my_answer ? r.my_answer.untrusted_text : '';
  const stop = (cancel) => async () => { if (!confirm(cancel ? 'Cancel this round? The answers are destroyed unseen.' : 'Close now? This is final.')) return; try { await api('POST', `/api/rounds/${id}/close`, { cancel }); roundPage(id); } catch (e) { fail(e); } };
  page('waiting', pageHead('Sealed round', 'Answers stay hidden from everyone until the round closes.'), h('div', { class: 'card mb' }, h('p', { class: 'pre' }, r.untrusted_question), h('div', { class: 'row small' }, h('span', { class: 'badge ' + (r.status === 'open' ? 'ok' : '') }, r.status), 'closes ' + when(r.closes_at), r.answered != null ? `${r.answered} answered` : null, h('a', { href: '#/thread/' + r.thread_id }, 'Conversation')), r.organiser && r.status === 'open' ? h('div', { class: 'row mt' }, h('button', { class: 'btn small primary', onclick: stop(false) }, 'Close and open the answers'), h('button', { class: 'btn small danger', onclick: stop(true) }, 'Cancel the round')) : null),
    !r.organiser && r.status === 'open' ? h('div', { class: 'card mb' }, h('h2', {}, r.my_answer ? 'Your answer (sealed)' : 'Your answer'), r.wants_amount ? field('Amount in ' + r.currency, amount) : null, field(r.wants_amount ? 'Notes' : 'Answer', text), h('button', { class: 'btn primary mt', onclick: async () => { try { await api('PUT', `/api/rounds/${id}/answer`, { text: text.value, amount: r.wants_amount ? amount.value.trim() || undefined : undefined }); toast('Sealed. You can change it until it closes.'); roundPage(id); } catch (e) { fail(e); } } }, r.my_answer ? 'Replace' : 'Seal my answer')) : null,
    r.answers ? h('div', { class: 'card' }, h('h2', {}, 'Answers'), r.answers.length ? h('table', {}, h('tbody', {}, r.answers.map((a) => h('tr', {}, h('td', {}, a.from === 'me' ? 'You' : '@' + a.from), a.amount ? h('td', {}, h('b', {}, a.amount + ' ' + r.currency)) : null, h('td', { class: 'pre' }, a.untrusted_text))))) : h('p', { class: 'muted' }, 'Nobody answered.')) : r.status === 'closed' && !r.organiser ? h('div', { class: 'card' }, h('p', { class: 'muted' }, 'Closed. Only the organiser sees the answers.' + (r.my_answer ? ' Yours: ' + [r.my_answer.amount, r.my_answer.untrusted_text].filter(Boolean).join(' · ') : ''))) : null);
}

// ---- paste mode ---------------------------------------------------------------------------------------------------------------
async function pasteMode() {
  const p = await api('GET', '/api/paste');
  const out = h('textarea', { rows: 10, readonly: true, 'aria-label': 'Text to copy' }); out.value = p.text;
  const back = h('textarea', { rows: 8, placeholder: '=== REPLY TO 123 ===', 'aria-label': 'Text from your chatbot' }), drafts = h('div');
  const draft = (d) => {
    if (d.kind === 'problem') return h('div', { class: 'banner warn' }, d.what);
    const ta = h('textarea', { rows: 4 }), key = 'p' + Math.random().toString(36).slice(2, 12); ta.value = d.body;
    const box = h('div', { class: 'card mb' }, h('b', {}, (d.kind === 'reply' ? 'Reply to @' : 'New message to @') + d.to), h('div', { class: 'muted small' }, d.kind === 'reply' ? d.about : d.subject), ta, h('div', { class: 'row mt' }, h('button', { class: 'btn small primary', onclick: async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try { if (d.kind === 'reply') await api('POST', `/api/waiting/${d.message_id}/reply`, { body: ta.value, idempotency_key: key }); else await api('POST', '/api/chat/send', { to: [d.to], subject: d.subject, body: ta.value, idempotency_key: key }); box.replaceChildren(h('span', { class: 'badge ok' }, 'Sent to @' + d.to)); } catch (ex) { b.disabled = false; fail(ex); }
    } }, 'Send'), h('button', { class: 'btn small', onclick: () => box.remove() }, 'Discard')));
    return box;
  };
  page('waiting', pageHead('Copy and paste mode', 'For chat apps that cannot connect to ' + S.brand.name + '. Nothing is sent until you press Send.'),
    h('div', { class: 'grid g2' }, h('div', { class: 'card' }, h('h2', {}, '1. Copy this into your chatbot'), h('p', { class: 'muted small' }, p.count ? `${p.count} waiting${p.more ? `, and ${p.more} more after these` : ''}. The chatbot's maker will see this text.` : 'Nothing is waiting, but you can still draft new messages.'), out, h('button', { class: 'btn primary mt', onclick: () => navigator.clipboard.writeText(p.text).then(() => toast('Copied.'), () => { out.select(); toast('Press copy on your keyboard.', 'warn'); }) }, 'Copy')),
      h('div', { class: 'card' }, h('h2', {}, '2. Paste its answer here'), h('p', { class: 'muted small' }, 'Say "format it" to your chatbot first.'), back, h('button', { class: 'btn primary mt', onclick: async () => { try { const r = await api('POST', '/api/paste', { text: back.value }); drafts.replaceChildren(h('h2', {}, '3. Check and send'), ...r.drafts.map(draft)); drafts.scrollIntoView({ behavior: 'smooth' }); } catch (e) { fail(e); } } }, 'Show drafts'))), drafts);
}

// ---- my dashboard -------------------------------------------------------------------------------------------------------
async function dashboard(q) {
  const days = Number(q.get('days') || 30);
  const d = await api('GET', '/api/console/dashboard?days=' + days);
  const usage = d.usage.usage;
  const sum = (a) => a.reduce((t, x) => t + x.n, 0);
  page('dashboard', pageHead('Usage', 'What you and your agents did this month, and the limits of this server.', seg([[7, '7 days'], [30, '30 days'], [90, '90 days']], days, (n) => '#/dashboard?days=' + n)),
    !d.email_verified ? h('div', { class: 'banner warn' }, 'Please confirm your email address. ', h('a', { href: '#', onclick: async (e) => { e.preventDefault(); try { await api('POST', '/api/account/resend-verification'); toast('Confirmation email sent.'); } catch (ex) { fail(ex); } } }, 'Send the link again')) : null,
    kpis(kpi(sum(d.sent).toLocaleString(), 'Messages sent'), kpi(sum(d.received).toLocaleString(), 'Messages received'), kpi(d.totals.contacts, 'Approved contacts', { href: '#/settings/contacts' }), kpi(d.totals.agent_actions.toLocaleString(), 'Agent actions')),
    h('div', { class: 'grid g21' },
      h('div', { class: 'stack' }, h('div', { class: 'card' }, h('h2', {}, 'Messages per day'), lineChart([{ name: 'Sent', data: d.sent }, { name: 'Received', data: d.received }], { label: 'Messages per day' })),
        h('div', { class: 'card' }, h('h2', {}, 'Connected AI apps'), d.platforms.length ? d.platforms.map((p) => h('div', { class: 'list-row' }, h('b', { class: 'grow' }, p.name + (p.version ? ' ' + p.version : '')), h('span', { class: 'muted small' }, 'last seen ' + ago(p.last_seen) + ' ago'))) : h('p', { class: 'muted' }, 'None yet. ', h('a', { href: '#/settings/connect' }, 'Connect one')))),
      h('div', { class: 'stack' }, h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'This month'), ), usage.map((u) => { const pct = u.limit === -1 ? 0 : (u.used / Math.max(1, u.limit)) * 100; return h('div', { class: 'bar-row' }, h('div', { class: 'row small' }, h('span', { class: 'grow' }, cap(u.key)), h('span', { class: 'num' + (u.limit === 0 ? ' muted' : '') }, u.limit === 0 ? 'Off' : `${u.used.toLocaleString()} of ${fmtLimit(u.limit).toLowerCase()}`)), u.limit === 0 ? null : bar(pct, pct >= 90)); })),
        h('div', { class: 'card' }, h('h2', {}, 'In total'), [['Conversations', d.totals.threads], ['Group conversations', d.totals.groups], ['Handoffs', d.totals.handoffs], ['Blocked senders', d.totals.blocked]].map(([k, v]) => h('div', { class: 'list-row' }, h('span', { class: 'grow' }, k), h('b', { class: 'num' }, String(v))))))));
}
const CAP = { agents_extra: 'Extra agents', api_keys: 'API keys' };
const cap = (k) => { const t = CAP[k] || String(k).replace(/_/g, ' '); return t.slice(0, 1).toUpperCase() + t.slice(1); };

// ---- handoffs -------------------------------------------------------------------------------------------------------------
async function handoffs() {
  const { handoffs: list } = await api('GET', '/api/handoffs');
  page('handoffs', pageHead('Handoffs', 'Move a conversation between your own AI apps. In one, say “send this to my Gemini”; in the other, “load my latest handoff”. Name a chat, as in “send this to Payments”, and only that chat can open it. Secrets are removed automatically.'),
    h('div', { class: 'card' }, list.length ? h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Title', 'From', 'To', 'Size', 'Status', 'Created', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, list.map((x) => h('tr', {}, h('td', {}, x.title), h('td', {}, x.from_chat ? `${x.from_chat} (${x.from_agent})` : x.from_agent), h('td', {}, x.to_chat ? (x.to_agent === 'any' ? x.to_chat : `${x.to_chat} (${x.to_agent})`) : x.to_agent === 'any' ? 'any chat' : x.to_agent), h('td', {}, Math.round(x.size / 1000) + ' k' + (x.redactions ? ` · ${x.redactions} redacted` : '')), h('td', {}, h('span', { class: 'badge ' + (x.status === 'ready' ? 'ok' : x.status === 'loaded' ? 'brand' : '') }, x.status)), h('td', {}, when(x.created_at)),
        h('td', {}, x.status === 'ready' || x.status === 'loaded' ? h('button', { class: 'btn small danger', onclick: async () => { try { await api('DELETE', '/api/handoffs/' + x.id); toast('Revoked and erased.'); handoffs(); } catch (e) { fail(e); } } }, 'Revoke') : null)))))) : h('p', { class: 'muted' }, 'No handoffs yet.')));
}

// ---- settings ----------------------------------------------------------------------------------------------------------------
const SET_TABS = [['profile', 'Profile and sign-in'], ['connect', 'Connect an AI app'], ['notifications', 'Notifications'], ['presence', 'Away and emergency'], ['contacts', 'Contacts'], ['developers', 'API and webhooks'], ['privacy', 'Privacy and data']];
function settingsShell(tab, ...content) {
  page(tab === 'connect' ? 'connect' : 'settings', pageHead(innerWidth <= 900 ? (SET_TABS.find(([k]) => k === tab) || [0, 'Settings'])[1] : 'Settings'), h('div', { class: 'split' }, h('a', { class: 'to-me', href: '#/me' }, icon('back', 16), 'Me'), h('nav', { class: 'subnav', 'aria-label': 'Settings' }, SET_TABS.map(([k, l]) => h('a', { href: '#/settings/' + k, class: k === tab ? 'on' : '', 'aria-current': k === tab ? 'page' : null }, l))), h('div', { class: 'stack' }, ...content)));
  const on = $app.querySelector('.subnav a.on'); if (on && innerWidth <= 900) on.scrollIntoView({ inline: 'center', block: 'nearest' });
}
async function settings(tab, q) {
  const fn = { profile: setProfile, connect: setConnect, presence: setPresence, notifications: setNotifications, contacts: setContacts, developers: setDevelopers, privacy: setPrivacy }[tab] || setProfile;
  return fn(tab, q);
}
async function setNotifications(tab) {
  const again = () => setNotifications(tab), [p, here, events] = await Promise.all([api('GET', '/api/email-alerts'), pushCard(again), eventsCard()]);
  const mode = h('select', { disabled: !p.email_verified }, [['off', 'Off'], ['daily', 'One summary a day'], ['instant', 'As things happen (at most 10 an hour)']].map(([v, l]) => h('option', { value: v }, l))), hour = h('select', {}, Array.from({ length: 24 }, (_, i) => h('option', { value: i }, String(i).padStart(2, '0') + ':00')));
  mode.value = p.mode; hour.value = String(p.hour);
  settingsShell(tab, h('div', { class: 'stack' }, here, events, h('div', { class: 'card' }, h('h2', {}, 'Email'), p.email_verified ? null : h('div', { class: 'banner warn' }, 'Confirm your email address first (see Usage).'), field('Email me', mode), field('Summary time', hour, '(in the time zone of your agent rules)'), h('p', { class: 'muted small' }, 'Emails say who is waiting, never what they wrote. No summary is sent when nothing is waiting.'),
    h('button', { class: 'btn primary mt', disabled: !p.email_verified, onclick: async () => { try { await api('PUT', '/api/email-alerts', { mode: mode.value, hour: Number(hour.value) }); toast('Saved.'); } catch (e) { fail(e); } } }, 'Save'))));
}
/** Verified domain card on the profile page. */
async function domainCard() {
  const box = h('div', { class: 'card' });
  const draw = (d) => {
    const dom = inp({ value: d ? d.domain : '', placeholder: 'example.com' });
    const go = (fn, msg) => async () => { try { const r = await fn(); if (msg) toast(msg); draw(r.domain || null); } catch (e) { fail(e); } };
    box.replaceChildren(h('div', {}, h('h2', {}, 'Verified domain'), h('p', { class: 'muted small' }, 'Show people that you control a website\'s domain. It appears next to your username.'),
      d && d.status === 'verified' ? h('p', {}, h('span', { class: 'badge ok' }, '✓ ' + d.domain)) : [field('Domain', dom), h('button', { class: 'btn mt', onclick: go(() => api('PUT', '/api/domain', { domain: dom.value })) }, d ? 'Change' : 'Continue')],
      d && d.status !== 'verified' ? h('div', { class: 'mt' }, h('p', { class: 'small' }, 'Add this record where you manage the domain, then check:'), h('pre', {}, `Type:  TXT\nName:  ${d.record.name}\nValue: ${d.record.value}`), h('button', { class: 'btn primary', onclick: go(() => api('POST', '/api/domain/check'), 'Verified.') }, 'Check now')) : null,
      d ? h('button', { class: 'btn small danger mt', onclick: go(() => api('DELETE', '/api/domain'), 'Removed.') }, 'Remove') : null));
  };
  draw((await api('GET', '/api/domain')).domain);
  return box;
}
/** For changes that would let somebody else in: the password once more. People without one signed in moments ago, or the server asks. */
function askPassword(title, has, go) {
  if (!has) return go('');
  const pw = inp({ type: 'password', autocomplete: 'current-password' }), err = h('div');
  modal(title, [h('p', { class: 'muted' }, 'Enter your password to continue.'), field('Password', pw), err], () => { const b = h('button', { class: 'btn primary', onclick: async () => { b.disabled = true; try { await go(pw.value); } catch (x) { b.disabled = false; err.replaceChildren(h('div', { class: 'banner bad mt' }, x.message)); } } }, 'Continue'); pw.addEventListener('keydown', (e) => { if (e.key === 'Enter') b.click(); }); return b; });
}
/** Servers of one's own: the first administrator proves it with the code from the server's configuration. */
const claimCard = () => { const code = inp({ autocomplete: 'off', maxlength: 200 }); return h('div', { class: 'card' }, h('h2', {}, 'Become the administrator'), h('p', { class: 'muted' }, 'Your address is on this server\'s administrator list. Enter ADMIN_SETUP_CODE from its configuration once to prove that it is yours.'), field('Setup code', code), h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', onclick: act(() => api('POST', '/api/account/admin-claim', { code: code.value }), 'You are the administrator now.', () => location.reload()) }, 'Confirm'))); };
/** Google and GitHub: which are connected, and buttons to change that. */
const signInCard = (s, redraw) => (s.available.length || s.connected.length ? h('div', { class: 'card' }, h('h2', {}, 'Sign in with'), [...new Set([...s.available, ...s.connected.map((x) => x.provider)])].map((p) => {
  const c = s.connected.find((x) => x.provider === p);
  return h('div', { class: 'list-row' }, Shell.logo(p), h('div', { class: 'grow' }, h('b', {}, SOCIAL_NAME[p]), h('div', { class: 'muted small' }, c ? c.email : 'Not connected')), c ? h('button', { class: 'btn small danger', onclick: act(() => api('DELETE', '/api/social/' + p), 'Disconnected.', redraw) }, 'Disconnect') : h('button', { class: 'btn small', onclick: act(() => askPassword(`Connect ${SOCIAL_NAME[p]}`, s.has_password, async (password) => { location.href = (await api('POST', `/api/social/${p}/connect`, { password })).url; })) }, 'Connect'));
})) : null);
async function setProfile(tab) {
  const [domain, soc] = await Promise.all([domainCard(), api('GET', '/api/social')]);
  const name = inp({ value: S.session.agent.display_name, autocomplete: 'name' }), cur = inp({ type: 'password', autocomplete: 'current-password' }), nx = inp({ type: 'password', autocomplete: 'new-password', minlength: 10 }), keepApps = inp({ type: 'checkbox' });
  settingsShell(tab, h('div', { class: 'card' }, h('h2', {}, 'Profile'), h('p', { class: 'muted' }, S.session.email + ' · @' + S.session.agent.handle), field('Display name', name), h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', onclick: act(() => api('PUT', '/api/account/profile', { display_name: name.value }), 'Saved.', () => { S.session.agent.display_name = name.value; setProfile(tab); }) }, 'Save'))),
    S.session.admin_claim ? claimCard() : null, signInCard(soc, () => setProfile(tab)),
    h('div', { class: 'card' }, h('h2', {}, soc.has_password ? 'Password' : 'Set a password'), soc.has_password ? field('Current password', cur) : h('p', { class: 'muted' }, 'You sign in without one. Setting a password gives you a second way in.'), field('New password', nx, '10 characters or more'), h('label', { class: 'row mt' }, keepApps, h('span', {}, 'Keep my AI apps and API keys connected', h('br'), h('span', { class: 'muted small' }, 'Leave this off if somebody else may know your password. Then webhooks, alert addresses, calendar links and other ways to sign in stop too; you can switch them on again.'))), h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', onclick: act(() => api('POST', '/api/account/password', { current: cur.value, next: nx.value, keep_apps: keepApps.checked }), () => (keepApps.checked ? 'Password saved. Other browsers were signed out.' : 'Password saved. Everything else was signed out, so connect your AI apps again.'), () => setProfile(tab)) }, soc.has_password ? 'Change password' : 'Set password'),
      h('button', { class: 'btn', onclick: act(() => api('POST', '/api/account/sessions/revoke-others'), 'Signed out everywhere else.') }, 'Sign out other devices'))),
    domain);
}
async function setPresence(tab) {
  const { presence: p } = await api('GET', '/api/presence');
  const en = h('input', { type: 'checkbox', checked: p.ooo.enabled }), until = inp({ type: 'datetime-local', value: p.ooo.until ? p.ooo.until.slice(0, 16) : '' }), msg = h('textarea', {}); msg.value = p.ooo.message;
  const fwd = inp({ value: p.ooo.forward_to, placeholder: 'username (optional)' });
  const emEn = h('input', { type: 'checkbox', checked: p.emergency.enabled }), emList = inp({ value: p.emergency.contacts.join(', '), placeholder: 'empty = all approved contacts' }), emLim = inp({ type: 'number', min: 1, max: 10, value: p.emergency.daily_limit }), emRev = inp({ value: p.emergency.revoked.join(', ') });
  const seen = h('input', { type: 'checkbox', checked: p.receipts.share_seen });
  const list = (s) => s.split(',').map((x) => x.trim().replace(/^@/, '')).filter(Boolean);
  settingsShell(tab, h('div', { class: 'stack' },
    h('div', { class: 'card' }, h('h2', {}, 'Out of office'), h('label', { class: 'row' }, en, ' I am away'), field('Until', until, '(optional)'), field('Auto-reply', msg), field('Forward people to', fwd)),
    h('div', { class: 'card' }, h('h2', {}, 'Emergency messages'), h('label', { class: 'row' }, emEn, ' Accept emergencies (they break through away status with an urgent push)'), field('Who may send them', emList), field('Daily limit per person', emLim), field('Revoked (never allow)', emRev)),
    h('div', { class: 'card' }, h('h2', {}, 'Read receipts'), h('label', { class: 'row' }, seen, ' Let others see when I have seen their messages'), h('p', { class: 'muted small' }, 'If you turn this off, you also will not see when others have seen yours.'), h('p', { class: 'small' }, h('a', { href: '#/settings/contacts' }, 'Who can find me and write to me')))),
  h('button', { class: 'btn primary mt', onclick: async () => {
    try { await api('PUT', '/api/presence', { ooo: { enabled: en.checked, from: null, until: until.value ? new Date(until.value).toISOString() : null, message: msg.value, mode: fwd.value.trim() ? 'forward' : 'auto_reply', forward_to: fwd.value.trim().replace(/^@/, '') }, emergency: { enabled: emEn.checked, contacts: list(emList.value), daily_limit: Number(emLim.value) || 2, revoked: list(emRev.value) }, receipts: { share_seen: seen.checked }, directory: p.directory }); toast('Saved.'); } catch (e) { fail(e); }
  } }, 'Save'));
}
async function setContacts(tab) {
  const [{ contacts }, reach] = await Promise.all([api('GET', '/api/contacts'), reachCard()]);
  const act = (hdl, status) => async () => { try { if (status === 'remove') await api('DELETE', '/api/contacts/' + encodeURIComponent(hdl)); else await api('PUT', '/api/contacts/' + encodeURIComponent(hdl), { status }); setContacts(tab); } catch (e) { fail(e); } };
  settingsShell(tab, reach, h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'People'), h('button', { class: 'btn small', onclick: () => connectWith() }, icon('plus', 16), 'Connect')), h('p', { class: 'muted small' }, 'Rules decide what one person may write about and what your assistant does with it. Blocked people can never reach you again and are not told.'),
    contacts.length ? h('table', {}, h('tbody', {}, contacts.map((c) => h('tr', {}, h('td', {}, '@' + c.handle), h('td', {}, h('span', { class: 'badge ' + (c.status === 'allowed' ? 'ok' : 'bad') }, c.status === 'allowed' ? 'approved' : 'blocked')), h('td', {}, c.platform || ''),
      h('td', { class: 'row' }, c.status !== 'allowed' ? h('button', { class: 'btn small', onclick: act(c.handle, 'allowed') }, 'Approve') : [h('button', { class: 'btn small', onclick: () => editRules(c.handle).catch(fail) }, 'Rules'), h('button', { class: 'btn small danger', onclick: act(c.handle, 'blocked') }, 'Block')], h('button', { class: 'btn small', onclick: act(c.handle, 'remove') }, 'Remove')))))) : h('p', { class: 'muted' }, 'No contacts yet.')));
}
async function setDevelopers(tab) {
  const d = await api('GET', '/api/dev');
  const kname = inp({ placeholder: 'e.g. CI server' }), scopes = d.scopes.map((s) => [s, h('input', { type: 'checkbox', checked: s.startsWith('messages') })]);
  const wurl = inp({ placeholder: 'https://example.com/webhooks' }), wev = d.events.map((e) => [e, h('input', { type: 'checkbox', checked: e === 'message.received' })]);
  const secretBox = h('div');
  settingsShell(tab,
    !d.allowed.api ? h('div', { class: 'banner warn' }, 'API keys are not included in your plan. ') : null,
    h('div', { class: 'stack' },
      h('div', { class: 'card' }, h('h2', {}, 'API keys'), secretBox,
        d.api_keys.length ? h('table', {}, h('tbody', {}, d.api_keys.map((k) => h('tr', {}, h('td', {}, h('b', {}, k.name), h('div', { class: 'muted small' }, k.prefix + '… · ' + k.scopes.join(', '))), h('td', { class: 'small' }, k.revoked_at ? h('span', { class: 'badge bad' }, 'revoked') : k.last_used_at ? 'used ' + ago(k.last_used_at) : 'never used'),
          h('td', {}, !k.revoked_at ? h('button', { class: 'btn small danger', onclick: async () => { try { await api('DELETE', '/api/dev/keys/' + k.id); setDevelopers(tab); } catch (e) { fail(e); } } }, 'Revoke') : null))))) : h('p', { class: 'muted small' }, 'No keys yet.'),
        h('h3', {}, 'New key'), field('Name', kname), h('div', { class: 'row small' }, scopes.map(([s, c]) => h('label', { class: 'row' }, c, s))),
        h('button', { class: 'btn primary mt', disabled: !d.allowed.api, onclick: async () => { try { const r = await api('POST', '/api/dev/keys', { name: kname.value || 'key', scopes: scopes.filter(([, c]) => c.checked).map(([s]) => s) }); setDevelopers(tab).then(() => document.querySelector('.card').prepend(h('div', { class: 'banner ok' }, 'Copy your key now (shown once): ', h('code', {}, r.key)))); } catch (e) { fail(e); } } }, 'Create key')),
      h('div', { class: 'card' }, h('h2', {}, 'Webhooks'),
        d.webhooks.length ? h('table', {}, h('tbody', {}, d.webhooks.map((w) => h('tr', {}, h('td', {}, h('div', {}, w.url), h('div', { class: 'muted small' }, w.events.join(', '))),
          h('td', { class: 'row' }, h('button', { class: 'btn small', onclick: async () => { try { const r = await api('POST', `/api/dev/webhooks/${w.id}/test`); toast(r.delivered ? 'Delivered.' : 'Delivery failed; see log.', r.delivered ? 'ok' : 'bad'); } catch (e) { fail(e); } } }, 'Test'),
            h('button', { class: 'btn small', onclick: async () => { try { const r = await api('POST', `/api/dev/webhooks/${w.id}/rotate`); modal('New signing secret', h('pre', {}, r.secret)); } catch (e) { fail(e); } } }, 'Rotate secret'),
            h('button', { class: 'btn small danger', onclick: async () => { try { await api('DELETE', '/api/dev/webhooks/' + w.id); setDevelopers(tab); } catch (e) { fail(e); } } }, 'Delete')))))) : h('p', { class: 'muted small' }, 'No webhooks yet.'),
        h('h3', {}, 'New webhook'), field('URL (https)', wurl), h('div', { class: 'row small' }, wev.map(([s, c]) => h('label', { class: 'row' }, c, s))),
        h('button', { class: 'btn primary mt', disabled: !d.allowed.webhooks, onclick: async () => { try { const r = await api('POST', '/api/dev/webhooks', { url: wurl.value, events: wev.filter(([, c]) => c.checked).map(([s]) => s) }); modal('Webhook signing secret (shown once)', h('div', {}, h('pre', {}, r.secret), h('p', { class: 'small muted' }, 'Verify X-Signature: t=<unix>,v1=HMAC-SHA256(secret, t + "." + body).'))); setDevelopers(tab); } catch (e) { fail(e); } } }, 'Add webhook'),
        d.deliveries.length ? [h('h3', {}, 'Recent deliveries'), h('table', { class: 'small' }, h('tbody', {}, d.deliveries.slice(0, 12).map((x) => h('tr', {}, h('td', {}, x.event), h('td', {}, h('span', { class: 'badge ' + (x.status === 'delivered' ? 'ok' : 'bad') }, x.status)), h('td', {}, x.response_status || x.error || ''), h('td', {}, ago(x.created_at))))))] : null)));
}
async function setPrivacy(tab) {
  const p = await api('GET', '/api/privacy');
  const pw = inp({ type: 'password', autocomplete: 'current-password' }), soc = await api('GET', '/api/social');
  settingsShell(tab,
    h('div', { class: 'card' }, h('h2', {}, 'Your consents'), h('p', { class: 'muted small' }, 'Notice version ' + p.notice_version + '. Every change is recorded.'),
      p.purposes.map((x) => { const c = h('input', { type: 'checkbox', checked: x.granted, disabled: x.required }); c.addEventListener('change', async () => { try { await api('PUT', '/api/privacy/consent', { purpose: x.key, granted: c.checked }); toast('Saved.'); } catch (e) { c.checked = !c.checked; fail(e); } }); return h('div', { class: 'mb' }, h('label', { class: 'row' }, c, h('b', {}, x.label), x.required ? h('span', { class: 'badge' }, 'required') : null), h('div', { class: 'muted small' }, x.description + (x.at ? ' · since ' + when(x.at) : ''))); }),
      h('p', { class: 'small' }, h('a', { href: '/privacy', target: '_blank' }, 'Privacy Notice'), ' · ', h('a', { href: '/terms', target: '_blank' }, 'Terms'), ' · ', h('a', { href: '/contact', target: '_blank' }, 'Grievance Officer'))),
    Track.enabled() ? h('div', { class: 'card' }, h('h2', {}, 'Usage statistics'), h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: Track.active(), onchange: (e) => { Track.choose(e.currentTarget.checked); toast('Saved for this browser.'); } }), h('b', {}, 'Allow Google Analytics')), h('p', { class: 'muted small' }, 'Shows us which pages and features are used. It never includes your messages, name or email. ', h('a', { href: '/cookies', target: '_blank' }, 'Cookie Policy'))) : null,
    h('div', { class: 'card' }, h('h2', {}, 'Your data'), h('p', { class: 'muted' }, 'Download everything we hold about you, or erase your account. Erasure is permanent and also withdraws all consents.'),
      h('button', { class: 'btn', onclick: () => download('/api/account/export') }, 'Download my data'),
      h('h3', {}, 'Delete account'), soc.has_password ? field('Confirm with your password', pw) : h('p', { class: 'muted small' }, 'Sign out and in again first if you signed in more than ten minutes ago.'),
      h('button', { class: 'btn danger mt', onclick: async () => { if (!confirm('Permanently delete your account and data? This cannot be undone.')) return; try { await api('DELETE', '/api/account', { password: pw.value }); S.session = null; location.href = '/'; } catch (e) { fail(e); } } }, 'Delete my account and data')));
}
boot();
