/* The super-admin console. Loaded after app.js, only for super admins, and it uses the helpers defined there. The server
   checks the role on every request; this file only decides what is drawn. Message contents are never available here. */
'use strict';
const ADMIN_ALIAS = { dashboard: 'analytics', students: 'reviews', guardians: 'reviews' };
const rupees = (paise) => '₹' + Math.round((paise || 0) / 100).toLocaleString('en-IN');
const num = (n) => Number(n || 0).toLocaleString();
const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many || one + 's'}`;
const badge = (text, kind = '') => h('span', { class: 'badge ' + kind }, text);
const STATUS_KIND = { paid: 'ok', active: 'ok', captured: 'ok', approved: 'ok', verified: 'ok', pending: 'warn', past_due: 'bad', failed: 'bad', rejected: 'bad', refused: 'bad', refunded: 'warn', partly_refunded: 'warn' };
const STATUS_TEXT = { past_due: 'Overdue', partly_refunded: 'Partly refunded' };
const status = (s) => badge(STATUS_TEXT[s] || cap(s || 'none'), STATUS_KIND[s] || '');
const adm = (key, title, sub, actions, ...content) => page('admin:' + key, pageHead(title, sub, ...(actions || [])), ...content);
const csv = (kind) => h('button', { class: 'btn', onclick: () => download('/api/admin/export/' + kind) }, icon('down', 16), 'Export CSV');
const person = (id, email, extra) => h('div', {}, id ? h('a', { href: '#/admin/customers/' + id }, email || 'Unknown') : email || '', extra ? h('div', { class: 'muted small' }, extra) : null);
const link = (href, text, cls = 'btn small') => h('a', { class: cls, href }, text);
const check = (label, on, hint) => { const c = h('input', { type: 'checkbox', checked: !!on }); return { el: h('label', { class: 'row' }, c, h('span', {}, label, hint ? h('span', { class: 'muted small' }, h('br'), hint) : null)), get on() { return c.checked; } }; };
const isoDay = (d) => d.toISOString().slice(0, 10);
const query = (o) => String(new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v))));

async function admin(key, args, q) {
  if (key === 'students' || key === 'guardians') args = [key];
  key = ADMIN_ALIAS[key] || key;
  const pages = { overview: adOverview, analytics: adAnalytics, customers: args[0] ? adCustomer : adCustomers, reviews: adReviews, launch: adLaunch, operations: adOperations, settings: adSettings, email: args[0] ? adMail : adEmail, integrations: adIntegrations };
  return (Object.hasOwn(pages, key) ? pages[key] : adOverview)(args[0], q);
}

// ---- overview ---------------------------------------------------------------------------------------------------------
async function adOverview() {
  const d = await api('GET', '/api/admin/overview');
  const todo = [
    [d.launch.blockers, 'bad', `${plural(d.launch.blockers, 'thing')} to fix ${'before you invite people'}`, '#/admin/launch'],
    [d.failing_jobs.length, 'bad', `Scheduled job failing: ${d.failing_jobs.map(cap).join(', ')}`, '#/admin/operations'],
    [d.errors_24h, 'bad', `${plural(d.errors_24h, 'server error')} in the last 24 hours`, '#/admin/analytics/errors'],
    [d.failed_mail, 'warn', `${plural(d.failed_mail, 'email')} failed in the last 24 hours`, '#/admin/email/log?status=failed'],
    [d.guardians, 'warn', `${plural(d.guardians, 'guardian')} to check`, '#/admin/reviews/guardians'],
    [d.launch.warnings, 'warn', plural(d.launch.warnings, 'recommended setup step'), '#/admin/launch'],
  ].filter((x) => x[0]);
  const chart = (title, name, data) => h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, title), h('span', { class: 'muted small' }, 'last 30 days')), lineChart([{ name, data }], { label: title }));
  adm('overview', 'Overview', 'The last seven days, and what needs you.', null,
    kpis(kpi(num(d.users), 'Users', { href: '#/admin/customers', note: `${num(d.new_users)} joined this week` }), kpi(num(d.active), 'Active this week', { now: d.active, before: d.active_before }), kpi(num(d.messages), 'Messages this week', { now: d.messages, before: d.messages_before }),
      ),
    h('div', { class: 'grid g21' },
      h('div', { class: 'stack' }, chart('Messages per day', 'Messages', d.messages_by_day), chart('Sign-ups per day', 'Sign-ups', d.signups_by_day)),
      h('div', { class: 'stack' }, h('div', { class: 'card' }, h('h2', {}, 'Needs attention'), todo.length ? todo.map(([, kind, text, href]) => h('a', { class: 'list-row', href }, h('span', { class: 'dot ' + kind }), h('span', { class: 'grow' }, text))) : h('p', { class: 'muted' }, 'Nothing right now.')),
        h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, 'Newest users'), h('a', { class: 'small', href: '#/admin/customers' }, 'See all')), d.recent_signups.map((u) => h('a', { class: 'list-row', href: '#/admin/customers/' + u.id }, h('div', { class: 'grow' }, h('b', {}, '@' + (u.handle || '')), h('div', { class: 'muted small' }, u.email)), h('span', { class: 'muted small' }, day(u.created_at))))),
        h('div', { class: 'card' }, h('h2', {}, 'Database'), h('div', { class: 'list-row' }, h('span', { class: 'grow' }, 'Messages stored'), h('b', { class: 'num' }, num(d.messages_total))), d.db_bytes ? h('div', { class: 'list-row' }, h('span', { class: 'grow' }, 'Size'), h('b', { class: 'num' }, (d.db_bytes / 1048576).toFixed(1) + ' MB')) : null))));
}

// ---- analytics ----------------------------------------------------------------------------------------------------------
const AN_TABS = [['growth', 'Growth'], ['messaging', 'Messaging'], ['performance', 'Performance'], ['errors', 'Errors'], ['logs', 'Request log'], ['activity', 'Activity']];
async function adAnalytics(section, q) {
  if (!AN_TABS.some(([k]) => k === section)) section = 'growth';
  const from = q.get('from') || isoDay(new Date(Date.now() - 30 * 86400_000)), to = q.get('to') || isoDay(new Date());
  const days = Math.max(1, Math.round((new Date(to) - new Date(from)) / 86400_000)), plan = q.get('plan') || '', country = q.get('country') || '', filter = q.get('status') || '', action = q.get('action') || '';
  const go = (o) => '#/admin/analytics/' + section + '?' + query({ from, to, plan, country, status: filter, action, ...o });
  const growth = section === 'growth';
  const [d, funnel] = await Promise.all([
    section === 'activity' ? api('GET', '/api/admin/activity?' + query({ days: Math.min(180, days), action })) : api('GET', `/api/admin/dashboard/${section}?` + query({ from, to, plan, country, status: filter, route: q.get('route') })),
    growth ? api('GET', '/api/admin/funnel?days=' + Math.min(730, days)) : null, ]);
  const fFrom = inp({ type: 'date', value: from, 'aria-label': 'From' }), fTo = inp({ type: 'date', value: to, 'aria-label': 'To' }), apply = () => { if (fFrom.value && fTo.value) location.hash = go({ from: fFrom.value, to: fTo.value }); };
  fFrom.addEventListener('change', apply); fTo.addEventListener('change', apply);
  let extra = null;
  if (growth) {
    
    const c = inp({ value: country, placeholder: 'Country, e.g. IN', maxlength: 2, 'aria-label': 'Country code', onchange: () => (location.hash = go({ country: c.value.toUpperCase() })) }); extra = [h('div', {}, c)];
  }
  const card = (title, ...c) => h('div', { class: 'card' }, h('h2', {}, title), h('div', { class: 'mt' }, ...c));
  let body;
  if (growth) {
    const top = Math.max(1, funnel.steps[0].n), M = { email: 'Email and password', google: 'Google', github: 'GitHub' };
    body = [kpis(kpi(num(d.total_users), 'Total users'), kpi(num(d.new_signups), 'New sign-ups'), kpi(num(d.active_users), 'Active users'), kpi(num(d.verified_emails), 'Confirmed emails')),
      h('div', { class: 'grid g2' }, card('Sign-ups and active users per day', lineChart([{ name: 'Sign-ups', data: d.signups_by_day }, { name: 'Active', data: d.active_by_day }])),
        h('div', { class: 'card' }, h('h2', {}, 'How far new users get'), h('p', { class: 'muted small' }, 'Everyone who joined in this range, and how many took each step.'), h('div', { class: 'funnel mt' }, funnel.steps.map((s) => h('div', {}, h('div', { class: 'row small' }, h('span', { class: 'grow' }, s.k), h('b', { class: 'num' }, num(s.n)), h('span', { class: 'muted num' }, Math.round((s.n / top) * 100) + '%')), bar((s.n / top) * 100))))),
        card('How they signed up', barList(funnel.methods.map((m) => ({ k: M[m.k] || m.k, n: m.n })))), card('Connected AI apps', barList(d.connected_platforms)), card('Countries', barList(d.by_country)),
        h('div', { class: 'card' }, h('h2', {}, 'Heaviest users this month'), h('p', { class: 'muted small' }, 'By messages sent.'), funnel.heaviest.length ? funnel.heaviest.map((u) => h('a', { class: 'list-row', href: '#/admin/customers/' + u.id }, h('span', { class: 'grow' }, u.email), h('b', { class: 'num' }, num(u.n)))) : h('p', { class: 'muted small' }, 'No messages yet this month.')))];
  } else if (section === 'messaging') {
    const hook = (k) => num((d.webhook_deliveries.find((x) => x.k === k) || { n: 0 }).n);
    body = [kpis(kpi(num(d.messages), 'Messages'), kpi(num(d.threads_created), 'New conversations'), kpi(num(d.groups), 'Group conversations'), kpi(num(d.handoffs), 'Handoffs'), kpi(num(d.emergencies), 'Emergencies'), kpi(num(d.blocks), 'Blocks in total'), kpi(hook('delivered'), 'Webhooks delivered'), kpi(hook('failed'), 'Webhooks failed')),
      h('div', { class: 'grid g2' }, card('Messages and handoffs per day', lineChart([{ name: 'Messages', data: d.messages_by_day }, { name: 'Handoffs', data: d.handoffs_by_day }])), card('By kind of message', barList(d.by_intent)))];
  } else if (section === 'performance') {
    body = [kpis(kpi(num(d.requests), 'Requests', { note: d.sampled ? 'estimated from a sample' : null }), kpi(d.latency.p50 + ' ms', 'Typical response'), kpi(d.latency.p95 + ' ms', 'Slowest 5%'), kpi(d.db.p95 + ' ms', 'Database, slowest 5%'), kpi(d.error_rate + '%', 'Server errors')),
      h('div', { class: 'stack' }, card('Requests per hour', lineChart([{ name: 'Requests', data: d.by_hour.map((x) => ({ d: x.d, n: x.n })) }])), tableCard(['Route', '>Calls', '>Typical ms', '>Slowest 5%', '>Database', '>Errors'], d.routes.map((r) => [h('code', {}, r.route), num(r.n), r.p50, r.p95, r.db_p95, r.errors]), { title: 'Slowest routes', empty: 'No requests in this range' }), h('p', { class: 'muted small' }, d.infrastructure_note))];
  } else if (section === 'errors') {
    body = [h('div', { class: 'grid g2 mb' }, card(plural(d.errors, 'server error') + ' in this range', lineChart([{ name: 'Errors', data: d.by_day }])), card('By code', barList(d.by_code))),
      tableCard(['When', 'Where', 'Code', 'What happened'], d.recent.map((e) => [h('span', { class: 'small' }, when(e.at)), h('code', {}, e.route), badge(e.code, 'bad'), h('div', {}, e.message, e.stack ? h('details', {}, h('summary', { class: 'small muted' }, 'Details'), h('pre', {}, e.stack)) : null)]), { title: 'Most recent', empty: 'No errors in this range' })];
  } else if (section === 'logs') {
    body = [h('div', { class: 'mb' }, seg([['', 'All'], ['errors', 'All errors'], ['client', 'Client errors'], ['server', 'Server errors']], filter === 'all' ? '' : filter, (k) => go({ status: k }))),
      tableCard(['When', 'Request', 'Status', '>Time', '>Database', '>Queries', 'Country'], d.logs.map((l) => [h('span', { class: 'small' }, when(l.at)), h('code', {}, l.method + ' ' + l.route), badge(l.status, l.status >= 500 ? 'bad' : l.status >= 400 ? 'warn' : 'ok'), l.ms + ' ms', l.db_ms + ' ms', l.db_q, l.country || '']), { empty: 'No requests in this range' }), h('p', { class: 'muted small mt' }, 'Only a sample of requests is kept. Server errors are always kept.')];
  } else {
    body = [h('div', { class: 'grid g21' }, tableCard(['When', 'User', 'Who acted', 'What'], d.latest.map((a) => [h('span', { class: 'small' }, when(a.at)), person(a.account_id, a.email), cap(a.actor), cap(a.action)]), { title: action ? cap(action) : 'Latest activity', actions: action ? link(go({ action: '' }), 'Show all') : null, empty: 'No activity in this range' }),
      h('div', { class: 'card' }, h('h2', {}, 'By action'), d.counts.map((a) => h('a', { class: 'list-row', href: go({ action: a.k }) }, h('span', { class: 'grow' }, cap(a.k)), h('b', { class: 'num' }, num(a.n)))))), h('p', { class: 'muted small mt' }, 'Actions only. What people write is never shown here.')];
  }
  const presets = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year']];
  adm('analytics', 'Analytics', null, [seg(presets, days, (n) => go({ from: isoDay(new Date(Date.now() - n * 86400_000)), to: isoDay(new Date()) }))],
    h('nav', { class: 'tabs', 'aria-label': 'Analytics' }, AN_TABS.map(([k, l]) => h('a', { href: `#/admin/analytics/${k}?` + query({ from, to }), class: k === section ? 'on' : '', 'aria-current': k === section ? 'page' : null }, l))),
    h('div', { class: 'row mb' }, h('div', {}, fFrom), h('span', { class: 'muted' }, 'to'), h('div', {}, fTo), extra), ...body);
}

// ---- customers --------------------------------------------------------------------------------------------------------------
async function adCustomers(_a, q) {
  const find = q.get('q') || '', offset = Number(q.get('offset')) || 0;
  const r = await api('GET', '/api/admin/customers?' + new URLSearchParams({ q: find, offset }));
  const search = inp({ type: 'search', placeholder: 'Email or username', value: find, 'aria-label': 'Search customers' });
  const go = (o = 0) => { location.hash = '#/admin/customers?' + query({ q: search.value.trim(), offset: o }); };
  const seen = (iso) => (iso ? ago(iso) + (ago(iso) === 'now' ? '' : ' ago') : 'Never');
  adm('customers', 'People', 'Everyone with an account.', [csv('customers')],
    h('form', { class: 'row mb', onsubmit: (e) => { e.preventDefault(); go(); } }, h('div', { class: 'grow' }, search), h('button', { class: 'btn' }, icon('search', 16), 'Search')),
    tableCard(['Person', 'Country', 'Joined', 'Last active'], r.customers.map((c) => ({ href: '#/admin/customers/' + c.id, cells: [h('div', {}, h('div', { class: 'row' }, h('a', { href: '#/admin/customers/' + c.id }, h('b', {}, c.email)), c.role === 'superadmin' ? badge('Admin', 'brand') : null, c.disabled ? badge('Suspended', 'bad') : null), h('div', { class: 'muted small' }, '@' + (c.handle || '') + (c.email_verified_at ? '' : ' · email not confirmed'))), c.country || '', day(c.created_at), seen(c.last_active)] })), { empty: find ? 'Nobody matches' : 'Nobody yet' }),
    h('div', { class: 'row mt' }, offset ? h('button', { class: 'btn', onclick: () => go(Math.max(0, offset - 50)) }, 'Previous') : null, r.customers.length === 50 ? h('button', { class: 'btn', onclick: () => go(r.next_offset) }, 'Next') : null));
}
async function adCustomer(id) {
  const d = await api('GET', '/api/admin/customers/' + id), a = d.account, self = a.email === S.session.email, url = '/api/admin/customers/' + id;
  const month = new Date().toISOString().slice(0, 7), used = d.usage.filter((u) => u.period === month), line = (k, v) => h('div', { class: 'list-row' }, h('span', { class: 'grow muted' }, k), h('span', {}, v));
  const usage = (u) => { const lim = d.plan.limits[u.metric], pct = lim > 0 ? (u.n / lim) * 100 : 0; return h('div', { class: 'bar-row mt' }, h('div', { class: 'row small' }, h('span', { class: 'grow' }, cap(u.metric)), h('span', { class: 'num' }, lim == null ? num(u.n) : `${num(u.n)} of ${fmtLimit(lim).toLowerCase()}`)), bar(pct, pct >= 90)); };
  const row = (title, text, label, danger, fn, msg, ask) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('b', {}, title), h('div', { class: 'muted small' }, text)), h('button', { class: 'btn small' + (danger ? ' danger' : ''), onclick: act(fn, msg, route, ask) }, label));
  const isAdmin = a.role === 'superadmin';
  adm('customers', a.display_name || '@' + a.handle, h('span', {}, '@' + a.handle + ' · ' + a.email + ' ', isAdmin ? badge('Admin', 'brand') : null, a.disabled ? badge('Suspended', 'bad') : null), [link('#/admin/customers', 'Everyone', 'btn')],
    h('div', { class: 'grid g2 start' },
      h('div', { class: 'stack' },
        h('div', { class: 'card' }, h('h2', {}, 'Account'), line('Joined', day(a.created_at)), line('Last active', a.last_active ? when(a.last_active) : 'Never'), line('Email', a.email_verified_at ? 'Confirmed' : badge('Not confirmed', 'warn')), line('Signs in with', a.social ? a.social.split(',').map((p) => SOCIAL_NAME[p] || p).join(', ') : 'Email and password'), line('Country', a.country || 'Unknown'), line('Messages sent', num(a.messages_sent)), line('Signed-in browsers', num(a.sessions))),
        h('div', { class: 'card' }, h('h2', {}, 'Usage this month'), used.length ? used.map(usage) : h('p', { class: 'muted' }, 'Nothing used yet this month.')),
        h('div', { class: 'card' }, h('h2', {}, 'Consent records'), d.consents.length ? d.consents.map((c) => h('div', { class: 'list-row' }, h('span', { class: 'grow' }, cap(c.purpose)), badge(c.granted ? 'Given' : 'Withdrawn', c.granted ? 'ok' : ''), h('span', { class: 'muted small' }, day(c.at)))) : h('p', { class: 'muted' }, 'None.'))),
      h('div', { class: 'stack' },
        h('div', { class: 'card' }, h('h2', {}, 'Access'), self ? h('p', { class: 'muted' }, 'This is you. Another super admin has to change your role or suspend you.') : [
          row('Sign out everywhere', 'Ends every browser session. Connected AI apps keep working.', 'Sign out', false, () => api('POST', url + '/sign-out'), 'Signed out.'),
          a.role_fixed ? h('div', { class: 'list-row' }, h('div', { class: 'grow' }, h('b', {}, 'Super admin'), h('div', { class: 'muted small' }, 'Named in the SUPERADMIN_EMAILS secret, so it can only be changed there.'))) : isAdmin ? row('Super admin', 'Can see everyone and change settings.', 'Remove', true, () => api('PUT', url + '/role', { role: 'user' }), 'No longer an admin.', `Remove admin access from ${a.email}?`) : row('Make super admin', 'Lets them see everyone and change settings.', 'Make admin', false, () => api('PUT', url + '/role', { role: 'superadmin' }), 'Now a super admin.', `Give ${a.email} full admin access?`),
          a.disabled ? row('Suspended', 'They cannot sign in, and their agents are stopped.', 'Reactivate', false, () => api('PUT', url + '/disabled', { disabled: false }), 'The account is active again.') : row('Suspend', 'Stops sign-in and their agents. Nothing is deleted.', 'Suspend', true, () => api('PUT', url + '/disabled', { disabled: true }), 'Suspended.', `Suspend ${a.email}?`)]))));
}

// ---- running the service -----------------------------------------------------------------------------------------------------------------
async function adReviews(which, q) {
  which = 'guardians';
  const kids = which === 'guardians', s = q.get('status') || (kids ? 'confirmed' : 'pending'), r = await api('GET', '/api/admin/guardians?status=' + encodeURIComponent(s));
  const decide = (url, approve, question) => async () => { const note = question ? prompt(question) : undefined; if (question && !note) return; await act(() => api('POST', url, { approve, note }), 'Saved.', route)(); };
  const buttons = (url, yes, no, noLabel) => [h('button', { class: 'btn small primary', onclick: decide(url, true, yes) }, 'Approve'), h('button', { class: 'btn small danger', onclick: decide(url, false, no) }, noLabel)];
  adm('reviews', 'Reviews', kids ? 'Accounts of people under 18 stay off until a guardian agrees and you have checked who they are.' + (r.review === 'email' ? ' Your setting accepts the emailed link alone.' : '') : '', null,
    
    h('div', { class: 'mb' }, seg(kids ? [['confirmed', 'To check'], ['pending', 'Waiting for guardian'], ['approved', 'Approved'], ['all', 'All']] : [], s, (k) => '#/admin/reviews/guardians?status=' + k)),
    kids ? tableCard(['Account', 'Guardian', 'Status', ''], r.requests.map((x) => [person(x.account_id, '@' + (x.handle || ''), x.email), h('div', {}, x.guardian_name || 'Not answered yet', h('div', { class: 'muted small' }, x.guardian_email + (x.relationship ? ' · ' + x.relationship : ''))), h('div', {}, status(x.status), x.method ? h('div', { class: 'muted small' }, x.method) : null), x.status === 'confirmed' ? h('div', { class: 'row' }, buttons(`/api/admin/guardians/${x.account_id}/decision`, 'How did you check that this person is an adult and the guardian? This is kept as a record.', 'Why is it refused?', 'Refuse')) : '']), { empty: 'Nothing to check' })
      : null);
}
async function adLaunch() {
  const r = await api('GET', '/api/admin/launch'), B = { ok: 'ok', warn: 'warn', blocker: 'bad' }, T = { ok: 'Done', warn: 'Recommended', blocker: 'Required' }, done = r.checks.filter((x) => x.level === 'ok').length;
  adm('launch', 'Launch checklist', `${done} of ${r.checks.length} done. Checked just now against the running service.`, null, h('div', { class: 'banner ' + (r.ready ? 'ok' : 'bad') }, r.ready ? ('You can invite people.') : `${plural(r.blockers, 'item')} must be fixed before you can invite people.`),
    h('div', { class: 'stack' }, [...new Set(r.checks.map((x) => x.group))].map((g) => h('div', { class: 'card' }, h('h2', {}, g), r.checks.filter((x) => x.group === g).map((x) => h('div', { class: 'list-row' }, h('span', { class: 'dot ' + B[x.level] }), h('div', { class: 'grow' }, h('b', {}, x.label), h('div', { class: 'muted small' }, x.detail), x.fix && x.level !== 'ok' ? h('div', { class: 'small' }, x.fix) : null), badge(T[x.level], B[x.level])))))));
}
async function adOperations(tab, q) {
  const audit = tab === 'audit', before = q.get('before'), d = await api('GET', audit ? '/api/admin/audit' + (before ? '?before=' + encodeURIComponent(before) : '') : '/api/admin/jobs');
  adm('operations', 'Jobs and audit', audit ? 'Every change made by a super admin.' : 'Background work that runs by itself.', null, h('nav', { class: 'tabs' }, h('a', { href: '#/admin/operations', class: audit ? '' : 'on' }, 'Scheduled jobs'), h('a', { href: '#/admin/operations/audit', class: audit ? 'on' : '' }, 'Audit trail')),
    audit ? [tableCard(['When', 'Admin', 'Change'], d.entries.map((e) => [when(e.at), e.email, h('code', {}, (e.detail.method || '') + ' ' + String(e.detail.path || '').replace('/api/admin/', ''))]), { empty: 'No changes yet' }), d.next ? h('div', { class: 'mt' }, link('#/admin/operations/audit?before=' + d.next, 'Older', 'btn')) : null]
      : tableCard(['Job', 'Runs', 'Last run', 'Result', ''], d.jobs.map((j) => [h('b', {}, cap(j.name)), 'Every ' + j.every, j.ran_at ? when(j.ran_at) : 'Not yet', j.ok == null ? '' : h('div', {}, badge(j.ok ? 'Worked' : 'Failed', j.ok ? 'ok' : 'bad'), j.detail && !j.ok ? h('div', { class: 'muted small' }, j.detail) : null), h('button', { class: 'btn small', onclick: act(() => api('POST', `/api/admin/jobs/${encodeURIComponent(j.name)}/run`), (r) => (r.ok ? 'Finished.' : 'Failed: ' + r.detail), route, `Run “${cap(j.name)}” now? It does the same work as the scheduled run.`) }, 'Run now')])));
}

// ---- configuration --------------------------------------------------------------------------------------------------------------------------
const ST_TABS = [['brand', 'Brand'], ['modules', 'Modules'], ['access', 'Access and safety'], ['announcement', 'Announcement']];
const MODULE_TEXT = { groups: ['Groups', 'Conversations with more than two people.'], handoff: ['Handoffs', 'Move a conversation between your own AI apps.'] };
async function adSettings(tab) {
  if (!ST_TABS.some(([k]) => k === tab)) tab = 'brand';
  const [s, ann] = await Promise.all([api('GET', '/api/admin/settings'), tab === 'announcement' ? api('GET', '/api/admin/announcement') : null]);
  const save = (fn, after) => h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', onclick: act(fn, 'Saved. It is live now.', after) }, 'Save'));
  const card = (title, text, ...c) => h('div', { class: 'card' }, h('h2', {}, title), text ? h('p', { class: 'muted' }, text) : null, ...c), two = (...c) => h('div', { class: 'grid g2' }, c);
  const refresh = async () => { const r = await api('GET', '/api/public/brand'); S.brand = r.brand; S.modules = r.modules; S.announcement = r.announcement; Shell.setBrand(S.brand.color); route(); };
  let body;
  if (tab === 'brand') {
    const b = s.brand, inline = b.logo_url.startsWith('data:'), f = { name: inp({ value: b.name }), tagline: inp({ value: b.tagline }), description: h('textarea', { value: b.description }), color: inp({ type: 'color', value: b.color }), logo_url: inp({ value: inline ? '' : b.logo_url, placeholder: 'https://' }), support_email: inp({ type: 'email', value: b.support_email }), website: inp({ value: b.website }), twitter: inp({ value: b.twitter }), token_prefix: inp({ value: b.token_prefix }) };
    let logo = inline ? b.logo_url : '';
    const file = inp({ type: 'file', accept: 'image/png,image/svg+xml,image/jpeg,image/webp', onchange: () => { const x = file.files[0]; if (!x) return; if (x.size > 120_000) return toast('The logo must be under 120 KB.', 'warn'); const r = new FileReader(); r.onload = () => { logo = String(r.result); f.logo_url.value = ''; toast('Logo ready. Save to use it.'); }; r.readAsDataURL(x); } });
    f.color.addEventListener('input', () => Shell.setBrand(f.color.value));
    body = card('Brand', 'Used on the front page, in the app and in emails.', field('Name', f.name), field('Tagline', f.tagline), field('Description', f.description), two(field('Accent colour', f.color), field('API key prefix', f.token_prefix, 'new keys only')), two(field('Logo address', f.logo_url), field('Or upload a logo', file, 'under 120 KB')), two(field('Support email', f.support_email), field('Website', f.website)), field('X (Twitter) name', f.twitter), save(() => api('PUT', '/api/admin/settings/brand', { ...Object.fromEntries(Object.entries(f).map(([k, i]) => [k, i.value])), logo_url: f.logo_url.value || logo }), refresh));
  } else if (tab === 'modules') {
    const m = Object.fromEntries(s.module_keys.map((k) => [k, check((MODULE_TEXT[k] || [cap(k)])[0], s.modules[k], (MODULE_TEXT[k] || [])[1])]));
    body = card('Modules', 'Turn whole areas on or off for everyone. Turning one off hides it; nothing is deleted.', Object.values(m).map((x) => x.el), save(() => api('PUT', '/api/admin/settings/modules', Object.fromEntries(Object.entries(m).map(([k, x]) => [k, x.on]))), refresh));
  } else if (tab === 'access') {
    const v = check('Require a confirmed email before signing in', s.security.require_email_verification, 'Google and GitHub sign-ins are already confirmed. Everyone else gets a code by email, so connect your mailbox under Email first.'), g = h('select', {}, h('option', { value: 'manual' }, 'A person checks every guardian (recommended)'), h('option', { value: 'email' }, 'The emailed link is enough')); g.value = s.guardian.review;
    body = [card('Email', null, v.el, save(() => api('PUT', '/api/admin/settings/security', { require_email_verification: v.on }))), card('People under 18', 'Their account stays off until a parent or guardian agrees.', field('How consent is confirmed', g), save(() => api('PUT', '/api/admin/settings/guardian', { review: g.value })))];
  } else {
    const a = ann.announcement, text = h('textarea', { maxlength: 300, value: a.text }), level = h('select', {}, h('option', { value: 'info' }, 'Information'), h('option', { value: 'warn' }, 'Warning')), on = check('Show it now', a.active); level.value = a.level;
    body = card('Announcement', 'A line at the top of every page in the app, for example before maintenance.', field('Text', text, 'up to 300 characters'), field('Kind', level), on.el, save(() => api('PUT', '/api/admin/announcement', { text: text.value, level: level.value, active: on.on }), refresh));
  }
  adm('settings', 'Platform settings', 'Changes apply to everyone as soon as you save.', null, h('div', { class: 'split' }, h('nav', { class: 'subnav', 'aria-label': 'Platform settings' }, ST_TABS.map(([k, l]) => h('a', { href: '#/admin/settings/' + k, class: k === tab ? 'on' : '', 'aria-current': k === tab ? 'page' : null }, l))), h('div', { class: 'stack' }, body)));
}
/** The mailbox that sends every email. The password goes in and never comes back; the server keeps it encrypted. */
const ZOHO_STEPS = [
  ['Add your domain in Zoho Mail', 'In the Zoho Mail admin console, add the domain and create the mailbox you want to send from, for example hello@cablegram.in.'],
  ['Add the DNS records it shows', 'In Cloudflare DNS: the verification TXT, MX, SPF and DKIM records. Without SPF and DKIM the codes land in spam.'],
  ['Create an app password', 'At accounts.zoho.in, open Security, then App Passwords, and generate one named CableGram. Your normal password does not work here when two-step sign-in is on.'],
  ['Paste it here, save, and send a test', 'Use the server for the country your Zoho account is in. SMTP access needs a Zoho plan that includes it.'],
];
const copyTo = (admins) => h('select', {}, h('option', { value: '' }, 'Nobody'), (admins || []).map((e) => h('option', { value: e }, e)));
const MAIL_TABS = [['', 'Mailbox'], ['templates', 'Templates'], ['reminders', 'Reminders'], ['letters', 'Letters'], ['log', 'Log']];
const mailPage = (tab, sub, ...content) => adm('email', 'Email', sub, null, h('nav', { class: 'tabs', 'aria-label': 'Email' }, MAIL_TABS.map(([k, l]) => h('a', { href: '#/admin/email' + (k ? '/' + k : ''), class: k === tab ? 'on' : '', 'aria-current': k === tab ? 'page' : null }, l))), ...content);
const adMail = (tab, q) => ({ templates: mlTemplates, reminders: mlReminders, letters: mlLetters, log: mlLog }[tab] || adEmail)(q);

async function mlTemplates(q) {
  const d = await api('GET', '/api/admin/mail/templates'), t = d.templates.find((x) => x.key === q.get('t')) || d.templates[0];
  const groups = [...new Set(d.templates.map((x) => x.group))], pickT = h('select', { onchange: () => { location.hash = '#/admin/email/templates?t=' + pickT.value; } }, groups.map((g) => h('optgroup', { label: g }, d.templates.filter((x) => x.group === g).map((x) => h('option', { value: x.key }, x.label + (x.changed ? ' (edited)' : ''))))));
  pickT.value = t.key;
  const paras = (a) => (a || []).join('\n\n'), f = { subject: inp({ value: t.words.subject, maxlength: 200 }), title: inp({ value: t.words.title || '', maxlength: 200 }), intro: h('textarea', { rows: 6, value: paras(t.words.intro) }), button: inp({ value: t.words.button || '', maxlength: 40 }), outro: h('textarea', { rows: 4, value: paras(t.words.outro) }) };
  let last = f.intro; for (const x of Object.values(f)) x.addEventListener('focus', () => { last = x; });
  const split = (x) => x.value.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean), words = () => ({ subject: f.subject.value, title: f.title.value, intro: split(f.intro), button: f.button.value, outro: split(f.outro) });
  const frame = h('iframe', { class: 'mail-frame', title: 'Preview of the email' }), note = h('p', { class: 'small', role: 'status' });
  // The server draws the preview, so it is exactly what is sent. It answers with an error text when a placeholder is wrong.
  const show = async () => { const url = `/api/admin/mail/preview/${t.key}?draft=` + encodeURIComponent(JSON.stringify(words())); try { const r = await fetch(url, { headers: { 'x-requested-with': 'cablegram' } }); if (!r.ok) { const j = await r.json().catch(() => ({})); note.textContent = (j.error && j.error.message) || 'The preview does not work right now.'; note.className = 'small bad-text'; return; } note.textContent = ''; frame.src = url; } catch { note.textContent = 'You seem to be offline.'; } };
  let timer; const later = () => { clearTimeout(timer); timer = setTimeout(show, 500); };
  const put = (k) => { const at = last.selectionStart ?? last.value.length, end = last.selectionEnd ?? at; last.setRangeText(`{{${k}}}`, at, end, 'end'); last.focus(); later(); };
  const chip = (k, hint) => h('button', { class: 'btn small', type: 'button', title: hint, onclick: () => put(k) }, `{{${k}}}`);
  mailPage('templates', 'The words of every email. Logo, colours and layout come from your brand settings.', h('div', { class: 'mail-edit' },
    h('div', { class: 'stack', oninput: later }, h('div', { class: 'card' }, field('Email', pickT), h('p', { class: 'muted small' }, t.when), t.changed ? h('p', { class: 'small' }, `Edited by ${t.changed.by} on ${day(t.changed.at)}.`) : null,
      field('Subject', f.subject), field('Heading', f.title), field('Text', f.intro, 'an empty line starts a new paragraph'), field('Button', f.button, 'leave empty for the standard one'), field('Below the button', f.outro),
      h('label', {}, 'Placeholders'), h('p', { class: 'muted small' }, 'Press one to insert it where you are typing. The real value takes its place when the email is sent.'), h('div', { class: 'row wrap' }, Object.entries(t.vars).map(([k, v]) => chip(k, 'Example: ' + v)), d.always.map((k) => chip(k, 'From your brand settings'))), t.must.length ? h('p', { class: 'muted small' }, 'Added by itself if you leave it out: ' + t.must.map((k) => `{{${k}}}`).join(', ')) : null,
      h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', onclick: act(() => api('PUT', '/api/admin/mail/templates/' + t.key, words()), 'Saved. It is used from now on.', () => mlTemplates(q)) }, 'Save'), h('button', { class: 'btn', onclick: act(() => api('POST', `/api/admin/mail/templates/${t.key}/test`, { words: words() }), (r) => (r.ok ? 'Test sent to ' + r.to + '.' : 'The test could not be sent. See the log.')) }, 'Send me a test'), t.changed ? h('button', { class: 'btn danger', onclick: act(() => api('DELETE', '/api/admin/mail/templates/' + t.key), 'Back to the built-in words.', () => mlTemplates(q), 'Throw away your version and use the built-in words?') }, 'Reset') : null))),
    h('div', { class: 'sticky' }, h('div', { class: 'card flush' }, h('div', { class: 'card-head' }, h('h2', {}, 'Preview'), h('span', { class: 'muted small' }, 'with example data')), note, frame))));
  show();
}

const REMIND = { verify: ['Confirm your email', 'To people who signed up and never confirmed. Days after sign-up.'], connect: ['Connect an AI app', 'To people who confirmed but have not connected an app. Days after sign-up.'], idle: ['It has been quiet', 'To people who have not used it for a while. Days since the last visit.'] };
async function mlReminders() {
  const d = await api('GET', '/api/admin/mail/reminders'), r = d.reminders, keys = Object.keys(REMIND);
  const f = Object.fromEntries(keys.map((k) => [k, { on: check(REMIND[k][0], r[k].on, REMIND[k][1]), days: inp({ type: 'number', min: 1, max: 90, value: r[k].days, 'aria-label': 'Days: ' + REMIND[k][0] }) }]));
  mailPage('reminders', 'Sent once a day. Each person gets each reminder at most once, and never more than 100 go out in one run.', h('div', { class: 'card narrow' }, keys.map((k) => h('div', { class: 'list-row' }, h('div', { class: 'grow' }, f[k].on.el), h('div', { class: 'days' }, f[k].days, h('span', { class: 'muted small' }, 'days')), h('a', { class: 'btn small', href: '#/admin/email/templates?t=remind_' + k }, 'Edit words'))),
    h('p', { class: 'muted small mt' }, 'The second and third are friendly nudges, so they carry a link to stop them. Keep them off until you want them.'),
    h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', onclick: act(() => api('PUT', '/api/admin/mail/reminders', { ...r, ...Object.fromEntries(keys.map((k) => [k, { on: f[k].on.on, days: Number(f[k].days.value) }])) }), 'Saved.', () => mlReminders()) }, 'Save'))));
}

async function mlLetters(q) {
  const d = await api('GET', '/api/admin/mail/templates'), list = d.templates.filter((t) => t.letter), pickT = h('select', {}, list.map((t) => h('option', { value: t.key }, t.label)));
  if (list.some((t) => t.key === q.get('t'))) pickT.value = q.get('t');
  const to = h('textarea', { rows: 3, placeholder: '@maya, @ben', value: q.get('to') || '' }), copy = copyTo(d.admins), names = () => to.value.split(/[\s,;]+/).map((x) => x.replace(/^@/, '')).filter(Boolean), edit = h('a', { class: 'btn' }, 'Read and edit the words'), link2 = () => { edit.href = '#/admin/email/templates?t=' + pickT.value; };
  pickT.addEventListener('change', link2); link2();
  const out = h('div');
  mailPage('letters', 'Write to customers you choose. Everyone gets an email of their own and does not see who else got it.', h('div', { class: 'card narrow' }, field('Letter', pickT), field('To', to, 'usernames, up to 50'), field('Send a copy to', copy), out,
    h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', onclick: act(async () => { const n = names(); if (!n.length) throw new Error('Enter at least one username.'); if (!confirm(`Send “${pickT.selectedOptions[0].text}” to ${plural(n.length, 'person', 'people')}? This cannot be taken back.`)) return; const r = await api('POST', '/api/admin/mail/letters', { key: pickT.value, usernames: n, copy_to: copy.value }); const l = (a) => a.map((x) => '@' + x).join(', '); out.replaceChildren(h('div', { class: 'banner mt ' + (r.failed.length ? 'bad' : 'ok'), role: 'status' }, [r.sent.length ? 'Sent to ' + l(r.sent) + '. ' : '', r.failed.length ? 'Could not be sent to ' + l(r.failed) + '. ' : '', r.skipped.length ? 'Skipped, because they asked for no such emails: ' + l(r.skipped) + '.' : ''].join(''))); }) }, 'Send'), edit)));
}

const MAIL_STATUS = { sent: ['Sent', 'ok'], failed: ['Failed', 'bad'], off: ['Not sent', 'warn'] };
async function mlLog(q) {
  const s = q.get('status') || '', find = q.get('q') || '', before = q.get('before') || '', d = await api('GET', '/api/admin/mail/log?' + query({ status: s, q: find, before })), go = (o) => '#/admin/email/log?' + query({ status: s, q: find, ...o });
  const box = inp({ type: 'search', value: find, placeholder: 'Find an email address', 'aria-label': 'Find an email address' });
  mailPage('log', 'What was sent in the last 90 days. The text of an email is not kept, and codes are hidden.',
    kpis(kpi(num(d.week.sent), 'Sent this week'), kpi(num(d.week.failed), 'Failed this week'), kpi(num(d.week.off), 'Not sent, mailbox off')),
    h('div', { class: 'row mb wrap' }, h('nav', { class: 'seg', 'aria-label': 'Status' }, [['', 'All'], ['sent', 'Sent'], ['failed', 'Failed'], ['off', 'Not sent']].map(([k, l]) => h('a', { href: go({ status: k }), class: k === s ? 'on' : '' }, l))), h('form', { class: 'grow', onsubmit: (e) => { e.preventDefault(); location.hash = go({ q: box.value.trim() }); } }, box)),
    tableCard(['When', 'To', 'Email', 'Status'], d.log.map((m) => [h('span', { class: 'nowrap' }, when(m.at)), h('div', {}, person(m.account_id, m.to_email), m.cc ? h('div', { class: 'muted small' }, 'Copy: ' + m.cc) : null), h('div', {}, h('b', {}, m.label), h('div', { class: 'muted small' }, m.subject)), h('div', {}, badge(...(MAIL_STATUS[m.status] || [m.status])), m.error ? h('div', { class: 'muted small' }, m.error) : null)]), { empty: find || s ? 'Nothing matches.' : 'No email was sent yet.' }),
    h('div', { class: 'row mt' }, before ? h('a', { class: 'btn', href: go({}) }, 'Newest') : null, d.more ? h('a', { class: 'btn', href: go({ before: d.log[d.log.length - 1].at }) }, 'Older') : null));
}

async function adEmail() {
  const d = await api('GET', '/api/admin/mail'), own = d.own_server, c = d.config || { server: own ? d.servers[0].host : 'smtppro.zoho.in', user: '', from_email: '', from_name: S.brand.name, enabled: true };
  const server = h('select', {}, d.servers.map((x) => h('option', { value: x.host }, `${x.label} (${x.host})`))); server.value = c.server;
  const user = inp({ type: own ? 'text' : 'email', value: c.user, required: true, autocomplete: 'off', placeholder: 'hello@' + location.hostname }), pw = inp({ type: 'password', autocomplete: 'new-password', required: !d.password_set, placeholder: d.password_set ? 'Saved. Leave empty to keep it.' : '' });
  const from = inp({ type: 'email', value: c.from_email, required: true, autocomplete: 'off' }), name = inp({ value: c.from_name, maxlength: 60 }), on = check('Send email from this mailbox', c.enabled, 'Turn off to pause all email. Codes and resets stop too.');
  user.addEventListener('change', () => { if (!from.value) from.value = user.value; });
  const out = h('div'), open = check('Anyone can sign up', d.signup.open, 'Off: only existing people can sign in. Working email also makes public sign-up work, so decide before you connect it.');
  const save = act(async () => api('PUT', '/api/admin/mail', { server: server.value, user: user.value, password: pw.value, from_email: from.value, from_name: name.value, enabled: on.on }), 'Mailbox saved. Send yourself a test next.', adEmail);
  const test = act(async () => { const r = await api('POST', '/api/admin/mail/test'); out.replaceChildren(h('div', { class: 'banner mt ' + (r.ok ? 'ok' : 'bad'), role: 'status' }, r.ok ? `Sent to ${r.to}. Check that it arrived, and not in spam.` : [r.error, r.detail ? h('div', { class: 'small' }, (own ? 'The mail server said: ' : 'Zoho said: ') + r.detail) : null])); });
  const state = d.error ? badge('Last test failed', 'bad') : d.ready ? badge(d.checked_at ? 'Working' : 'Saved, not tested', d.checked_at ? 'ok' : 'warn') : badge(d.config && !c.enabled ? 'Paused' : 'Not connected', 'warn');
  mailPage('', 'Every email is sent from this mailbox: codes, confirmations, reminders and letters.', h('div', { class: 'grid g21' },
    h('div', { class: 'stack' },
      d.key_ready ? null : h('div', { class: 'banner warn' }, 'The server has no encryption key yet, so a password cannot be saved. Add the SETTINGS_KEY secret first: ', h('code', {}, 'openssl rand -base64 32 | npx wrangler secret put SETTINGS_KEY')),
      h('form', { class: 'card', onsubmit: (e) => { e.preventDefault(); save({ currentTarget: e.submitter }); } }, h('div', { class: 'card-head' }, h('h2', {}, own ? 'Mail account' : 'Zoho mailbox'), state), d.error ? h('p', { class: 'small' }, d.error) : null,
        field('Server', server), h('div', { class: 'grid g2' }, field('Mailbox', user, own ? 'user name on your mail server' : 'you sign in to Zoho with it'), field('App password', pw)), h('div', { class: 'grid g2' }, field('Send from', from, 'the mailbox or its alias'), field('Sender name', name)), on.el, out,
        h('div', { class: 'save-bar' }, h('button', { class: 'btn primary', type: 'submit', disabled: !d.key_ready }, 'Save'), h('button', { class: 'btn', type: 'button', disabled: !d.password_set, onclick: test }, 'Send a test to ' + d.test_to))),
      h('div', { class: 'card' }, h('h2', {}, 'Who can join'), open.el, h('div', { class: 'save-bar' }, h('button', { class: 'btn', onclick: act(() => api('PUT', '/api/admin/settings/signup', { open: open.on }), 'Saved. It is live now.') }, 'Save')))),
    own ? null : h('div', { class: 'card' }, h('h2', {}, 'Set up Zoho once'), h('ol', { class: 'steps' }, ZOHO_STEPS.map(([t, x]) => h('li', {}, h('b', {}, t), h('div', { class: 'muted small' }, x)))), h('div', { class: 'row mt' }, h('a', { class: 'btn small', href: 'https://mailadmin.zoho.in', target: '_blank', rel: 'noopener' }, 'Zoho admin'), h('a', { class: 'btn small', href: 'https://accounts.zoho.in/home#security/app_password', target: '_blank', rel: 'noopener' }, 'App passwords')))));
}
async function adIntegrations() {
  const { integrations } = await api('GET', '/api/admin/integrations');
  const need = (n) => { const cmd = 'npx wrangler secret put ' + n.name; return h('div', { class: 'row' }, h('span', { class: 'dot ' + (n.set ? 'ok' : '') }), h('code', { class: 'code grow' }, cmd), h('span', { class: 'muted small' }, n.set ? 'Set' : 'Missing'), copyBtn(cmd)); };
  adm('integrations', 'Integrations', 'These keys are kept as Cloudflare secrets, so they are never shown or typed here. Run each command in packages/worker and paste the value when asked.', null,
    h('div', { class: 'stack' }, integrations.map((x) => h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', {}, x.name), badge(x.ready ? 'Connected' : x.needs.some((n) => n.set) ? 'Incomplete' : 'Not connected', x.ready ? 'ok' : 'warn'), x.page ? h('a', { class: 'btn small', href: x.page }, 'Set up') : h('a', { class: 'btn small', href: x.console, target: '_blank', rel: 'noopener' }, 'Get the keys')), h('p', { class: 'muted' }, x.what),
      x.url ? [h('label', {}, x.url_label), h('div', { class: 'row' }, h('code', { class: 'code grow' }, x.url), copyBtn(x.url))] : null,
      !x.needs.length ? null : h('details', { open: !x.ready }, h('summary', { class: 'small' }, x.ready ? 'Change the keys' : 'Commands to run'), x.needs.map(need))))));
}
