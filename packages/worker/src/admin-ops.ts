/**
 * Super-admin operations (/api/admin/*, behind the check in admin-api.ts): the overview page,
 * sign-up funnel, audit trail, live activity, scheduled jobs, announcements and CSV exports.
 * Message contents are never shown here.
 */
import { canSendEmail } from './email.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { analyticsId, type Env, type Vars } from './env.js';
import { DAILY, HOURLY, runJobs } from './jobs.js';
import { launchChecks } from './launch.js';
import { loadSetting, saveSetting } from './settings.js';
import { callbackUrl, PROVIDERS } from './social.js';
import { HttpError, nowIso, parseJson } from './util.js';

export const adminOps = new Hono<Vars>();
const body = async (c: any) => c.req.json().catch(() => ({}));
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
const rows = async (db: D1Database, sql: string, ...b: unknown[]) => (await db.prepare(sql).bind(...b).all<any>()).results;

adminOps.get('/api/admin/overview', async (c) => {
  const db = c.env.DB, d7 = ago(7), d14 = ago(14), d1 = ago(1);
  const one = db.prepare(
    `select (select count(*) from accounts) as users, (select count(*) from accounts where created_at >= ?1) as new_users, (select count(*) from accounts where created_at >= ?2 and created_at < ?1) as new_users_before,
      (select count(distinct account_id) from activity where at >= ?1) as active, (select count(distinct account_id) from activity where at >= ?2 and at < ?1) as active_before,
      (select count(*) from messages where created_at >= ?1) as messages, (select count(*) from messages where created_at >= ?2 and created_at < ?1) as messages_before,
      (select count(*) from error_log where at >= ?3) as errors_24h, (select count(*) from guardian_consents where status = 'confirmed') as guardians,
      (select count(*) from mail_log where status = 'failed' and at >= ?3) as failed_mail,
      (select count(*) from messages) as messages_total`,
  ).bind(d7, d14, d1).all<any>();
  const [n, launch, signups, sent, recent, jobs] = await Promise.all([
    one, launchChecks(db, c.env),
    rows(db, `select substr(created_at,1,10) as d, count(*) as n from accounts where created_at >= ?1 group by d order by d`, ago(30)),
    rows(db, `select substr(created_at,1,10) as d, count(*) as n from messages where created_at >= ?1 group by d order by d`, ago(30)),
    rows(db, `select a.id, a.email, a.created_at, p.handle from accounts a left join participants p on p.account_id = a.id and p.kind <> 'service' order by a.created_at desc limit 6`),
    rows(db, `select name, ran_at, ok from job_runs`),
  ]);
  return c.json({
    ...n.results[0], db_bytes: (n.meta as any)?.size_after ?? null,
    launch: { blockers: launch.blockers, warnings: launch.warnings }, signups_by_day: signups, messages_by_day: sent, recent_signups: recent, failing_jobs: jobs.filter((j) => !j.ok).map((j) => j.name),
  });
});

/** How far people get after signing up. Every step counts people from the same group: those who joined in the range. */
adminOps.get('/api/admin/funnel', async (c) => {
  const days = z.coerce.number().int().min(1).max(730).catch(90).parse(c.req.query('days'));
  const r = (await rows(c.env.DB,
    `with a as (select ac.id, p.id as pid from accounts ac join participants p on p.account_id = ac.id and p.kind <> 'service' where ac.created_at >= ?1)
     select (select count(*) from a) as joined,
       (select count(*) from a where exists (select 1 from agent_clients x where x.participant_id = a.pid)) as connected,
       (select count(*) from a where exists (select 1 from messages m where m.sender_id = a.pid)) as sent,
       (select count(*) from a where exists (select 1 from messages m join thread_participants tp on tp.thread_id = m.thread_id where tp.participant_id = a.pid and m.sender_id <> a.pid)) as received,
       (select count(*) from a where exists (select 1 from activity y where y.account_id = a.id and y.at >= ?2)) as active`, ago(days), ago(7)))[0];
  return c.json({ days, steps: [['Signed up', r.joined], ['Connected an AI app', r.connected], ['Sent a message', r.sent], ['Received a message', r.received], ['Active in the last 7 days', r.active]].map(([k, v]) => ({ k, n: Number(v) })),
    methods: await rows(c.env.DB, `select coalesce(s.provider, 'email') as k, count(*) as n from accounts a left join (select account_id, min(provider) as provider from social_identities group by account_id) s on s.account_id = a.id where a.created_at >= ?1 group by k order by n desc`, ago(days)),
    heaviest: await rows(c.env.DB, `select a.id, a.email, sum(u.n) as n from usage_counters u join accounts a on a.id = u.account_id where u.metric = 'messages' and u.period = ?1 group by a.id order by n desc limit 10`, nowIso().slice(0, 7)) });
});

// ---- tracking --------------------------------------------------------------------------------------------------------------
adminOps.get('/api/admin/audit', async (c) => {
  const before = z.coerce.number().int().min(1).catch(Number.MAX_SAFE_INTEGER).parse(c.req.query('before'));
  const r = await rows(c.env.DB, `select x.id, x.at, x.detail, a.email from activity x join accounts a on a.id = x.account_id where x.action = 'admin_action' and x.id < ?1 order by x.id desc limit 100`, before);
  return c.json({ entries: r.map((e) => ({ ...e, detail: parseJson(e.detail, {}) })), next: r.length === 100 ? r[99].id : null });
});
adminOps.get('/api/admin/activity', async (c) => {
  const days = z.coerce.number().int().min(1).max(180).catch(7).parse(c.req.query('days')), action = String(c.req.query('action') ?? '').slice(0, 60);
  return c.json({
    counts: await rows(c.env.DB, `select action as k, count(*) as n from activity where at >= ?1 group by action order by n desc limit 40`, ago(days)),
    latest: await rows(c.env.DB, `select x.at, x.actor, x.action, a.email, a.id as account_id from activity x join accounts a on a.id = x.account_id where x.at >= ?1 and (?2 = '' or x.action = ?2) order by x.at desc limit 100`, ago(days), action),
  });
});

// ---- operations -------------------------------------------------------------------------------------------------------------
const JOBS = [...HOURLY.map((j) => ({ job: j, every: 'hour' })), ...DAILY.map((j) => ({ job: j, every: 'day' }))];
adminOps.get('/api/admin/jobs', async (c) => {
  const runs = await rows(c.env.DB, `select name, ran_at, ok, detail from job_runs`);
  return c.json({ jobs: JOBS.map(({ job, every }) => { const r = runs.find((x) => x.name === job[0]); return { name: job[0], every, ran_at: r?.ran_at ?? null, ok: r ? !!r.ok : null, detail: r?.detail ?? '' }; }) });
});
adminOps.post('/api/admin/jobs/:name/run', async (c) => {
  const j = JOBS.find((x) => x.job[0] === c.req.param('name'));
  if (!j) throw new HttpError(404, 'not_found', 'no such job');
  await runJobs([j.job], c.env);
  const r = (await rows(c.env.DB, `select ok, detail from job_runs where name = ?1`, j.job[0]))[0];
  return c.json({ ok: !!r?.ok, detail: r?.detail ?? '' });
});

/** Which outside services are connected, and exactly what to set for the ones that are not. Never a secret's value. */
adminOps.get('/api/admin/integrations', async (c) => {
  const e = c.env, base = (e.PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, '');
  const item = (key: string, name: string, what: string, names: (keyof Env)[], extra: Record<string, unknown> = {}) => ({ key, name, what, ready: names.every((n) => !!e[n]), needs: names.map((n) => ({ name: n, set: !!e[n] })), ...extra });
  return c.json({ integrations: [
    ...PROVIDERS.map((p) => item(p, p === 'google' ? 'Google sign-in' : 'GitHub sign-in', `The “Continue with ${p === 'google' ? 'Google' : 'GitHub'}” button`, p === 'google' ? ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] : ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'], { url_label: p === 'google' ? 'Authorised redirect URI' : 'Authorization callback URL', url: callbackUrl(base, p), console: p === 'google' ? 'https://console.cloud.google.com/apis/credentials' : 'https://github.com/settings/developers' })),
    { key: 'zoho', name: 'Zoho Mail', what: 'Sign-in codes, confirmations, and password resets', ready: await canSendEmail(e), needs: [], page: '#/admin/email' },
    { key: 'analytics', name: 'Google Analytics', what: `Usage statistics, only from visitors who accept them. ${analyticsId(e) ?? 'Set GA_MEASUREMENT_ID in wrangler.jsonc'}`, ready: !!analyticsId(e), needs: [], page: 'https://analytics.google.com/' },
  ] });
});

const Announcement = z.object({ text: z.string().trim().max(300).default(''), level: z.enum(['info', 'warn']).default('info'), active: z.boolean().default(false) });
export const loadAnnouncement = async (db: D1Database) => { const a = Announcement.safeParse((await loadSetting(db, 'announcement')) ?? {}); return a.success && a.data.active && a.data.text ? { text: a.data.text, level: a.data.level } : null; };
adminOps.get('/api/admin/announcement', async (c) => c.json({ announcement: Announcement.parse((await loadSetting(c.env.DB, 'announcement')) ?? {}) }));
adminOps.put('/api/admin/announcement', async (c) => { const a = Announcement.parse(await body(c)); await saveSetting(c.env.DB, 'announcement', a); return c.json({ announcement: a }); });

adminOps.put('/api/admin/customers/:id/role', async (c) => {
  const { role } = z.object({ role: z.enum(['user', 'superadmin']) }).parse(await body(c)), id = c.req.param('id');
  if (id === c.get('accountId')) throw new HttpError(422, 'self', 'you cannot change your own role');
  const r = await c.env.DB.prepare(`insert into account_meta (account_id, role, created_at) select id, ?2, ?3 from accounts where id = ?1 on conflict (account_id) do update set role = excluded.role`).bind(id, role, nowIso()).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such customer');
  return c.json({ ok: true });
});
adminOps.post('/api/admin/customers/:id/sign-out', async (c) => { const r = await c.env.DB.prepare(`delete from sessions where account_id = ?1`).bind(c.req.param('id')).run(); return c.json({ ok: true, sessions: r.meta.changes ?? 0 }); });

const EXPORTS: Record<string, string> = {
  customers: `select a.email, p.handle as username, a.created_at as joined, coalesce(ap.plan, '') as plan, m.country from accounts a left join participants p on p.account_id = a.id and p.kind <> 'service' left join account_plans ap on ap.account_id = a.id left join account_meta m on m.account_id = a.id order by a.created_at`,
};
/** A leading = + - @ would run as a formula when the file is opened in a spreadsheet. */
const cell = (v: unknown) => { let s = v == null ? '' : String(v); if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
adminOps.get('/api/admin/export/:kind', async (c) => {
  const sql = Object.hasOwn(EXPORTS, c.req.param('kind')) ? EXPORTS[c.req.param('kind')]! : null;
  if (!sql) throw new HttpError(404, 'not_found', 'customers is the only list');
  const r = await rows(c.env.DB, `${sql} limit 20000`), cols = r.length ? Object.keys(r[0]) : [];
  return c.body([cols, ...r.map((x) => cols.map((k) => x[k]))].map((l) => l.map(cell).join(',')).join('\r\n'), 200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${c.req.param('kind')}-${nowIso().slice(0, 10)}.csv"`, 'cache-control': 'private, no-store' });
});
