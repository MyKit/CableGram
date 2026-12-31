/* The sidebar, colour theme and icons, shared by the app (/app) and the older pages (/app/classic). */
'use strict';
const Shell = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const P = {
    chat: 'M21 12a8 8 0 0 1-8 8H4l1.8-3.2A8 8 0 1 1 21 12z', bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9 M13.7 21a2 2 0 0 1-3.4 0', hand: 'M17 3l4 4-4 4 M21 7H8 M7 21l-4-4 4-4 M3 17h13', chart: 'M4 20V10 M10 20V4 M16 20v-7 M21 20H3',
    plug: 'M12 22v-5 M9 8V2 M15 8V2 M18 8v3a6 6 0 0 1-12 0V8z', shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', tag: 'M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z M7.5 7.5h.01', bot: 'M12 8V4 M4 12a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z M9 15h.01 M15 15h.01',
    list: 'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01', clock: 'M12 7v5l3 2 M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', users: 'M17 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9.5 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M22 21v-2a4 4 0 0 0-3-3.9 M16 3.1a4 4 0 0 1 0 7.8', flow: 'M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M18 9a9 9 0 0 1-9 9',
    store: 'M3 9l1.5-5h15L21 9 M4 9v11h16V9 M3 9h18 M9 20v-6h6v6', gear: 'M4 7h10 M18 7h2 M4 17h2 M10 17h10 M16 9.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5 M8 19.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5', out: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9', back: 'M15 18l-6-6 6-6', menu: 'M4 7h16 M4 12h16 M4 17h16',
    user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M4.5 21a7.5 7.5 0 0 1 15 0', sun: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4', moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z', home: 'M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z', card: 'M3 5h18v14H3z M3 10h18 M7 15h3', file: 'M14 3H6v18h12V7z M14 3v4h4 M9 12h6 M9 16h6', layers: 'M12 3l9 5-9 5-9-5z M3 13l9 5 9-5', check: 'M5 12l5 5L20 7', rocket: 'M5 21V4 M5 4h13l-3 4 3 4H5',
    mail: 'M3 5h18v14H3z M3 6l9 7 9-7', plus: 'M12 5v14 M5 12h14', send: 'M22 2L11 13 M22 2l-7 20-4-9-9-4z', alert: 'M12 9v4 M12 17h.01 M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z', search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.3-4.3', panel: 'M4 4h16v16H4z M9.5 4v16 M16 9.5L13.5 12l2.5 2.5', copy: 'M9 9h11v11H9z M5 15H4V4h11v1', down: 'M12 4v12 M7 11l5 5 5-5 M4 20h16',
  };
  const svg = (paths, size, attrs) => { const s = document.createElementNS(NS, 'svg'); for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', ...attrs })) s.setAttribute(k, v); for (const a of paths) { const p = document.createElementNS(NS, 'path'); for (const [k, v] of Object.entries(a)) p.setAttribute(k, v); s.append(p); } return s; };
  const icon = (n, size = 19) => svg([{ d: P[n] || '' }], size, { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
  /** The marks Google and GitHub ask to be used on their sign-in buttons. */
  const logo = (p) => p === 'google' ? svg([{ fill: '#4285F4', d: 'M22.6 12.2c0-.8-.1-1.5-.2-2.2H12v4.3h5.9a5 5 0 0 1-2.2 3.3v2.8h3.6c2.1-1.9 3.3-4.8 3.3-8.2z' }, { fill: '#34A853', d: 'M12 23c3 0 5.5-1 7.3-2.6l-3.6-2.8a6.7 6.7 0 0 1-10-3.5H2v2.8A11 11 0 0 0 12 23z' }, { fill: '#FBBC05', d: 'M5.7 14.1a6.6 6.6 0 0 1 0-4.2V7.1H2a11 11 0 0 0 0 9.8z' }, { fill: '#EA4335', d: 'M12 5.4c1.6 0 3.1.6 4.2 1.6l3.2-3.2A11 11 0 0 0 2 7.1l3.7 2.8A6.6 6.6 0 0 1 12 5.4z' }], 18)
    : svg([{ fill: 'currentColor', d: 'M12 1.5a10.5 10.5 0 0 0-3.3 20.5c.5.1.7-.2.7-.5v-1.9c-2.9.6-3.5-1.3-3.5-1.3-.5-1.2-1.2-1.5-1.2-1.5-1-.7.1-.7.1-.7 1 .1 1.6 1.1 1.6 1.1.9 1.6 2.5 1.1 3.1.9.1-.7.4-1.1.7-1.4-2.3-.3-4.8-1.2-4.8-5.2 0-1.1.4-2.1 1.1-2.8-.1-.3-.5-1.4.1-2.8 0 0 .9-.3 2.9 1.1a10 10 0 0 1 5.2 0c2-1.4 2.9-1.1 2.9-1.1.6 1.4.2 2.5.1 2.8.7.7 1.1 1.7 1.1 2.8 0 4-2.5 4.9-4.8 5.2.4.3.7 1 .7 2v2.9c0 .3.2.6.7.5A10.5 10.5 0 0 0 12 1.5z' }], 19);

  // ---- colour ----
  const store = (() => { try { return window.localStorage; } catch { return null; } })();
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const theme = () => (store && store.getItem('theme')) || (system.matches ? 'dark' : 'light');
  const paint = () => { document.documentElement.dataset.theme = theme(); };
  system.addEventListener('change', paint); paint();
  const toggle = () => { const t = theme() === 'dark' ? 'light' : 'dark'; if (store) store.setItem('theme', t); document.documentElement.dataset.theme = t; };
  /** Text on the brand colour is white or near-black, whichever reads better. */
  const setBrand = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)), l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    document.documentElement.style.setProperty('--brand', hex); document.documentElement.style.setProperty('--on-brand', 1.05 / (l + 0.05) >= (l + 0.05) / 0.0592 ? '#fff' : '#18181b');
  };

  // ---- panes that fold away (on a computer; a phone shows one thing at a time anyway) ----
  const PANES = { side: 'Menu', list: 'Chat list' };
  const folded = (k) => !!store && store.getItem('pane-' + k) === 'mini';
  const fold = (k, mini) => { document.documentElement.toggleAttribute('data-' + k + '-mini', mini); for (const b of document.querySelectorAll(`[data-fold="${k}"]`)) { const t = (mini ? 'Expand: ' : 'Collapse: ') + PANES[k]; b.setAttribute('aria-expanded', String(!mini)); b.setAttribute('aria-label', t); b.title = t; } };
  for (const k of Object.keys(PANES)) fold(k, folded(k));
  const foldBtn = (k) => { const b = document.createElement('button'), t = (folded(k) ? 'Expand: ' : 'Collapse: ') + PANES[k]; b.type = 'button'; b.className = 'icon-btn fold'; b.dataset.fold = k; b.title = t; b.setAttribute('aria-label', t); b.setAttribute('aria-expanded', String(!folded(k))); b.append(icon('panel')); b.addEventListener('click', () => { const mini = !document.documentElement.hasAttribute('data-' + k + '-mini'); try { store.setItem('pane-' + k, mini ? 'mini' : ''); } catch { /* the choice lasts for this page */ } fold(k, mini); }); return b; };

  // ---- "on its way" line: shown only when an answer takes longer than a blink ----
  let open = 0, timer = 0, wire = null;
  const busy = async (work) => {
    if (!wire) { wire = document.createElement('div'); wire.className = 'wire'; document.body.append(wire); }
    if (++open === 1) timer = setTimeout(() => wire.classList.add('on'), 120);
    try { return await work; } finally { if (--open === 0) { clearTimeout(timer); wire.classList.remove('on'); } }
  };

  // ---- sidebar ----
  const el = (tag, cls, attrs, ...kids) => { const e = document.createElement(tag); if (cls) e.className = cls; for (const [k, v] of Object.entries(attrs || {})) if (v != null) e.setAttribute(k, v); e.append(...kids.flat(9).filter((x) => x != null && x !== false)); return e; };
  const mark = (b, href) => el(href ? 'a' : 'div', 'brandmark', { href }, el('img', '', { src: b.logo_url || '/favicon.svg', alt: '' }), el('span', '', {}, b.name));
  const A = '/app#/', C = '/app/classic#/';
  const appNav = (m, admin) => [
    ['', [['topics', 'Topics', 'tag', A + 'topics'], ['chats', 'Chats', 'chat', A + 'chats'], ['waiting', 'Waiting on you', 'bell', A + 'waiting'], ['requests', 'Requests', 'users', A + 'requests'], m.handoff !== false && ['handoffs', 'Handoffs', 'hand', A + 'handoffs'], ['dashboard', 'Usage', 'chart', A + 'dashboard']]],
    ['Your agent', [['connect', 'Connect an AI app', 'plug', A + 'settings/connect'], ['scope', 'Rules', 'shield', C + 'scope'], ['agents', 'Extra agents', 'bot', C + 'agents'], ['activity', 'Activity log', 'list', C + 'activity']]],
    [' ', [['settings', 'Settings', 'gear', A + 'settings/profile'], admin && ['admin', 'Admin console', 'home', A + 'admin/overview']]],
  ];
  const adminNav = (m) => [
    ['', [['app', 'Back to the app', 'back', A + 'chats'], ['admin:overview', 'Overview', 'home', A + 'admin/overview'], ['admin:analytics', 'Analytics', 'chart', A + 'admin/analytics'], ['admin:customers', 'Customers', 'users', A + 'admin/customers']]],
    ['Run the service', [['admin:reviews', 'Reviews', 'check', A + 'admin/reviews'], ['admin:launch', 'Launch checklist', 'rocket', A + 'admin/launch'], ['admin:operations', 'Jobs and audit', 'list', A + 'admin/operations']]],
    ['Configuration', [['admin:settings', 'Platform settings', 'gear', A + 'admin/settings'], ['admin:email', 'Email', 'mail', A + 'admin/email'], ['admin:integrations', 'Integrations', 'plug', A + 'admin/integrations']]],
  ].filter(Boolean);
  const counter = (k, ctx) => el('span', 'count', { 'data-count': k, hidden: ctx[k] ? null : '' }, String(ctx[k] || ''));
  /** On a phone the things people do every day are at the bottom, within reach of a thumb. The rest is under Me. */
  const TABS = [['topics', 'Topics', 'tag'], ['chats', 'Chats', 'chat'], ['requests', 'Requests', 'users'], ['waiting', 'Waiting', 'bell'], ['me', 'Me', 'user']];
  const tabbar = (active, ctx) => { const on = TABS.some(([k]) => k === active) ? active : 'me'; return el('nav', 'tabbar', { 'aria-label': 'Main' }, TABS.map(([k, l, ic]) => el('a', k === on ? 'on' : '', { href: A + k, 'aria-current': k === on ? 'page' : null }, icon(ic), el('span', '', {}, l), k === 'requests' || k === 'waiting' ? counter(k, ctx) : null))); };
  /** Shows new numbers wherever they appear. */
  const setCount = (k, n) => { for (const c of document.querySelectorAll(`[data-count="${k}"]`)) { c.textContent = String(n || ''); c.hidden = !n; } };
  /** Builds the frame. `ctx`: { brand, modules, session, logout, waiting }. Returns { root, main }. */
  function frame(active, ctx) {
    const inAdmin = active.startsWith('admin:');
    const side = el('aside', 'side', { id: 'side' }, el('div', 'side-top', {}, mark(ctx.brand, '/'), foldBtn('side')));
    for (const [label, items] of inAdmin ? adminNav(ctx.modules) : appNav(ctx.modules, ctx.session.role === 'superadmin')) {
      const list = items.filter(Boolean); if (!list.length) continue;
      if (label.trim()) side.append(el('div', 'nav-label', {}, label)); else if (label) side.append(el('div', 'nav-label', { 'aria-hidden': 'true' }));
      side.append(el('nav', '', { 'aria-label': label.trim() || 'Main' }, list.map(([k, l, ic, href]) => el('a', 'nav-item' + (k === active ? ' on' : ''), { href, title: l, 'data-key': k, 'aria-current': k === active ? 'page' : null }, icon(ic), el('span', '', {}, l), k === 'waiting' || k === 'requests' ? counter(k, ctx) : null))));
    }
    const btn = (label, ic, fn) => { const b = el('button', 'icon-btn', { type: 'button', 'aria-label': label, title: label }, icon(ic)); b.addEventListener('click', fn); return b; };
    const a = ctx.session.agent;
    side.append(el('div', 'side-foot', {}, el('div', 'me', {}, el('b', '', {}, a.display_name || a.handle), el('span', '', {}, '@' + a.handle)), btn('Switch between light and dark', 'moon', toggle), btn('Sign out', 'out', ctx.logout)));
    const close = () => side.classList.remove('open');
    side.addEventListener('click', (e) => { if (e.target.closest('a')) close(); });
    const main = el('main', 'main', { id: 'main' });
    main.addEventListener('click', close); side.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    const bar = el('header', 'mobile-bar', {}, btn('Menu', 'menu', (e) => { e.stopPropagation(); side.classList.toggle('open'); }), mark(ctx.brand));
    return { root: el('div', 'app' + (inAdmin ? ' in-admin' : ''), {}, side, bar, main, inAdmin ? null : tabbar(active, ctx)), main };
  }
  return { icon, logo, busy, setBrand, foldBtn, frame, mark, setCount, toggle };
})();
