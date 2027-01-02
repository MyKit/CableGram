/**
 * Super-admin console API (/api/admin/*): platform dashboard with sections and filters, brand and
 * settings, customers. Only sessions whose email is in SUPERADMIN_EMAILS (or role=superadmin)
 * get through. Every change is written to the acting admin's audit log.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env, Vars } from './env.js';
import { isEmailVerified } from './account.js';
import { logActivity } from './core.js';
import { FEATURES } from './features.js';
import { listPlans, planOf } from './plans.js';
import { loadBrand, loadModules, loadSecurity, saveBrand, saveModules, saveSecurity, saveSetting, Signup, loadSignup } from './settings.js';
import { hit } from './db.js';
import { canSendEmail, mailStatus, saveMail, testMail } from './email.js';
import { sampleRate } from './metrics.js';
import { performanceReport } from './rollup.js';
import { adminOps } from './admin-ops.js';
import { mailCenter } from './mail-center.js';
import { launchChecks } from './launch.js';
import { GuardianSettings, decideGuardian, guardianHolds, listGuardians, loadGuardianSettings } from './guardian.js';
import { HttpError, nowIso, superadmins, untilNext, safeError } from './util.js';

export const adminConsole = new Hono<Vars>();
const body = async (c: any) => c.req.json().catch(() => ({}));

/** Drops the copies of public pages that Cloudflare keeps (no effect elsewhere). They would refresh by themselves a few minutes later. */
async function refreshSite(c: any) {
  let cache: { purge?: (o: { tags: string[] }) => Promise<unknown> } | undefined;
  try { cache = c.executionCtx?.cache; } catch { return; } // no execution context: tests and Node
  if (!cache?.purge) return;
  const purge = () => cache!.purge!({ tags: ['site'] }).catch((e) => console.error('public pages not refreshed', safeError(e)));
  await purge();
  // Other copies of the Worker may still hold the old settings for 3 seconds (src/settings.ts) and could store an old page again.
  c.executionCtx.waitUntil(new Promise((r) => setTimeout(r, 4000)).then(purge));
}

/** Every change by an administrator. The record has the address and not only the account, so it outlives the account. */
async function recordAdmin(c: any) {
  const detail = { method: c.req.method, path: c.req.path };
  await c.env.DB.prepare(`insert into admin_records (at, admin_email, action, detail) values (?1,?2,'admin_action',?3)`).bind(nowIso(), String(c.get('email') ?? ''), JSON.stringify(detail)).run();
  await logActivity(c.env.DB, c.get('accountId'), 'master', 'admin_action', detail);
}
adminConsole.use('/api/admin/*', async (c, next) => {
  if (c.get('role') !== 'superadmin') throw new HttpError(403, 'forbidden', 'super admin only');
  await next();
  if (!['GET', 'HEAD'].includes(c.req.method) && c.res.status < 400) {
    await recordAdmin(c);
    await refreshSite(c); // prices, brand and legal details show on public pages
  }
});

adminConsole.route('/', adminOps);
adminConsole.route('/', mailCenter);

// ---- dashboard -------------------------------------------------------------------------------------------------------
const Range = z.object({ from: z.string().optional(), to: z.string().optional(), plan: z.string().optional(), country: z.string().optional() });
function range(q: Record<string, string>) {
  const r = Range.parse(q);
  const to = r.to ? new Date(r.to + (r.to.length === 10 ? 'T23:59:59.999Z' : '')) : new Date();
  const from = r.from ? new Date(r.from + (r.from.length === 10 ? 'T00:00:00Z' : '')) : new Date(to.getTime() - 30 * 86400_000);
  if (isNaN(+from) || isNaN(+to) || from > to) throw new HttpError(400, 'invalid_range', 'bad date range');
  return { from: from.toISOString(), to: to.toISOString(), plan: r.plan || null, country: r.country?.toUpperCase() || null };
}

adminConsole.get('/api/admin/dashboard/:section', async (c) => {
  const db = c.env.DB;
  const r = range(c.req.query());
  const section = c.req.param('section');
  const q = async (sql: string, ...b: unknown[]) => Number((await db.prepare(sql).bind(...b).first<{ v: number }>())?.v ?? 0);
  const series = async (sql: string, ...b: unknown[]) => (await db.prepare(sql).bind(...b).all<{ d: string; n: number }>()).results.map((x) => ({ d: x.d, n: Number(x.n) }));
  // account filter by plan/country, as SQL fragment over alias a (accounts)
  const acctFilter = `(?3 is null or coalesce((select plan from account_plans ap where ap.account_id = a.id), 'free') = ?3) and (?4 is null or (select country from account_meta am where am.account_id = a.id) = ?4)`;
  const A = [r.from, r.to, r.plan, r.country] as const;

  if (section === 'growth') {
    return c.json({
      total_users: await q(`select count(*) as v from accounts a where ${acctFilter}`, ...A),
      new_signups: await q(`select count(*) as v from accounts a where a.created_at between ?1 and ?2 and ${acctFilter}`, ...A),
      active_users: await q(`select count(distinct act.account_id) as v from activity act join accounts a on a.id = act.account_id where act.at between ?1 and ?2 and ${acctFilter}`, ...A),
      verified_emails: await q(`select count(*) as v from account_meta where email_verified_at is not null`),
      signups_by_day: await series(`select substr(a.created_at,1,10) as d, count(*) as n from accounts a where a.created_at between ?1 and ?2 and ${acctFilter} group by d order by d`, ...A),
      active_by_day: await series(`select substr(act.at,1,10) as d, count(distinct act.account_id) as n from activity act join accounts a on a.id = act.account_id where act.at between ?1 and ?2 and ${acctFilter} group by d order by d`, ...A),
      by_country: (await db.prepare(`select coalesce(nullif(country,''),'unknown') as k, count(*) as n from account_meta group by k order by n desc limit 15`).all<any>()).results,
      connected_platforms: (await db.prepare(`select client_name as k, count(distinct participant_id) as n from agent_clients group by client_name order by n desc limit 10`).all<any>()).results,
    });
  }
  if (section === 'messaging') {
    return c.json({
      messages: await q(`select count(*) as v from messages where created_at between ?1 and ?2`, r.from, r.to),
      messages_by_day: await series(`select substr(created_at,1,10) as d, count(*) as n from messages where created_at between ?1 and ?2 group by d order by d`, r.from, r.to),
      threads_created: await q(`select count(*) as v from threads where created_at between ?1 and ?2`, r.from, r.to),
      groups: await q(`select count(*) as v from (select thread_id from thread_participants group by thread_id having count(*) > 2)`),
      handoffs: await q(`select count(*) as v from handoffs where created_at between ?1 and ?2`, r.from, r.to),
      handoffs_by_day: await series(`select substr(created_at,1,10) as d, count(*) as n from handoffs where created_at between ?1 and ?2 group by d order by d`, r.from, r.to),
      emergencies: await q(`select count(*) as v from messages where created_at between ?1 and ?2 and metadata like '%"emergency":true%'`, r.from, r.to),
      blocks: await q(`select count(*) as v from contacts where status = 'blocked'`),
      flagged_messages_note: 'Suspicious messages are flagged at read time, not stored separately.',
      by_intent: (await db.prepare(`select intent as k, count(*) as n from messages where created_at between ?1 and ?2 group by intent order by n desc`).bind(r.from, r.to).all<any>()).results,
      webhook_deliveries: (await db.prepare(`select status as k, count(*) as n from webhook_deliveries where created_at between ?1 and ?2 group by status`).bind(r.from, r.to).all<any>()).results,
    });
  }
  if (section === 'performance') return c.json(await performanceReport(db, r.from, r.to, sampleRate(c.env)));
  if (section === 'errors') {
    return c.json({
      errors: await q(`select count(*) as v from error_log where at between ?1 and ?2`, r.from, r.to),
      by_day: await series(`select substr(at,1,10) as d, count(*) as n from error_log where at between ?1 and ?2 group by d order by d`, r.from, r.to),
      by_code: (await db.prepare(`select code as k, count(*) as n from error_log where at between ?1 and ?2 group by code order by n desc limit 20`).bind(r.from, r.to).all<any>()).results,
      recent: (await db.prepare(`select at, route, code, message, substr(stack,1,600) as stack from error_log where at between ?1 and ?2 order by id desc limit 100`).bind(r.from, r.to).all<any>()).results,
    });
  }
  if (section === 'logs') {
    const f = z.object({ status: z.enum(['all', 'errors', 'client', 'server']).default('all'), route: z.string().max(100).default(''), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(c.req.query());
    const cond = f.status === 'errors' ? 'and status >= 400' : f.status === 'client' ? 'and status between 400 and 499' : f.status === 'server' ? 'and status >= 500' : '';
    return c.json({ logs: (await db.prepare(`select at, method, route, status, ms, db_ms, db_q, country from request_log where at between ?1 and ?2 ${cond} and (?3 = '' or instr(route, ?3) > 0) order by id desc limit ?4`).bind(r.from, r.to, f.route, f.limit).all<any>()).results });
  }
  throw new HttpError(404, 'not_found', 'unknown section (growth, messaging, performance, errors, logs)');
});

// ---- plans ---------------------------------------------------------------------------------------------------------
adminConsole.get('/api/admin/plans', async (c) => c.json({ plans: await listPlans(c.env.DB), features: FEATURES }));

// ---- settings -----------------------------------------------------------------------------------------------------
adminConsole.get('/api/admin/settings', async (c) => {
  const db = c.env.DB;
  return c.json({ brand: await loadBrand(db, c.env), modules: await loadModules(db, c.env), module_keys: ['groups', 'handoff'], security: await loadSecurity(db, c.env), guardian: await loadGuardianSettings(db), mail: await canSendEmail(c.env), signup: await loadSignup(db, c.env) });
});
adminConsole.put('/api/admin/settings/brand', async (c) => c.json({ brand: await saveBrand(c.env.DB, await body(c)) }));
adminConsole.put('/api/admin/settings/modules', async (c) => { await saveModules(c.env.DB, await body(c)); return c.json({ modules: await loadModules(c.env.DB, c.env) }); });
adminConsole.put('/api/admin/settings/security', async (c) => {
  const b = await body(c);
  if (b?.require_email_verification === true && !(await isEmailVerified(c.env.DB, c.get('accountId')))) throw new HttpError(409, 'confirm_yourself_first', 'confirm your own email address first, or this would lock you out');
  return c.json({ security: await saveSecurity(c.env.DB, b) });
});
adminConsole.put('/api/admin/settings/signup', async (c) => { const s = Signup.parse(await body(c)); await saveSetting(c.env.DB, 'signup', s); return c.json({ signup: s }); });
// ---- email (Zoho Mail) ----
adminConsole.get('/api/admin/mail', async (c) => c.json({ ...(await mailStatus(c.env)), signup: await loadSignup(c.env.DB, c.env), test_to: c.get('email') }));
adminConsole.put('/api/admin/mail', async (c) => { await saveMail(c.env, await body(c)); return c.json(await mailStatus(c.env)); });
/** Only to the administrator's own address, so the console cannot be used to mail strangers. */
adminConsole.post('/api/admin/mail/test', async (c) => {
  if (!(await hit(c.env.DB, `mailtest:${c.get('accountId')}`, 15, 3600))) throw new HttpError(429, 'too_many_requests', 'too many tests; wait a little', untilNext(3600));
  return c.json(await testMail(c.env, c.get('email')));
});
adminConsole.get('/api/admin/guardians', async (c) => c.json({ review: (await loadGuardianSettings(c.env.DB)).review, requests: await listGuardians(c.env.DB, c.req.query('status') ?? 'confirmed') }));
adminConsole.put('/api/admin/settings/guardian', async (c) => { const s = GuardianSettings.parse(await body(c)); await saveSetting(c.env.DB, 'guardian', s); return c.json({ guardian: s }); });
adminConsole.post('/api/admin/guardians/:id/decision', async (c) => {
  const b = z.object({ approve: z.boolean(), note: z.string().trim().min(5, 'write how you checked the guardian\'s identity, or why you refuse').max(300) }).parse(await body(c));
  await decideGuardian(c.env.DB, c.env, c.req.param('id'), b.approve, b.note, c.get('email'));
  return c.json({ ok: true });
});

adminConsole.get('/api/admin/launch', async (c) => c.json(await launchChecks(c.env.DB, c.env)));

/** Admins named in SUPERADMIN_EMAILS have no role stored, and only that secret can remove them. */
const roleOf = (env: Partial<Env>, a: any) => { const fixed = superadmins(env).includes(String(a.email).toLowerCase()); return { role: fixed ? 'superadmin' : a.role ?? 'user', role_fixed: fixed }; };

// ---- customers ------------------------------------------------------------------------------------------------------
adminConsole.get('/api/admin/customers', async (c) => {
  const f = z.object({ q: z.string().max(100).default(''), plan: z.string().max(40).default(''), offset: z.coerce.number().int().min(0).default(0) }).parse(c.req.query());
  const rows = (await c.env.DB.prepare(
    `select a.id, a.email, a.created_at, p.handle, p.disabled, coalesce(ap.plan, '') as plan, m.country, m.email_verified_at, m.role,
      (select max(at) from activity x where x.account_id = a.id) as last_active
     from accounts a left join participants p on p.account_id = a.id and p.kind <> 'service' left join account_plans ap on ap.account_id = a.id left join account_meta m on m.account_id = a.id
     where (?1 = '' or instr(lower(a.email), lower(?1)) > 0 or instr(p.handle, lower(?1)) > 0) and (?2 = '' or coalesce(ap.plan,'') = ?2) order by a.created_at desc limit 50 offset ?3`,
  ).bind(f.q.trim().replace(/^@/, ''), f.plan, f.offset).all<any>()).results;
  return c.json({ customers: rows.map((r) => ({ ...r, ...roleOf(c.env, r) })), next_offset: f.offset + rows.length });
});
adminConsole.get('/api/admin/customers/:id', async (c) => {
  const db = c.env.DB, id = c.req.param('id');
  const a = await db.prepare(`select a.id, a.email, a.created_at, p.handle, p.display_name, p.disabled, m.role, m.email_verified_at, m.country, (select max(at) from activity x where x.account_id = a.id) as last_active, (select group_concat(provider) from social_identities s where s.account_id = a.id) as social, (select count(*) from sessions s where s.account_id = a.id and s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')) as sessions, (select count(*) from messages msg where msg.sender_id = p.id) as messages_sent from accounts a left join account_meta m on m.account_id = a.id left join participants p on p.account_id = a.id and p.kind <> 'service' where a.id = ?1`).bind(id).first();
  if (!a) throw new HttpError(404, 'not_found', 'no such customer');
  const usage = (await db.prepare(`select period, metric, n from usage_counters where account_id = ?1 order by period desc limit 24`).bind(id).all<any>()).results;
  return c.json({ admins: [...new Set([String(c.get('email')).toLowerCase(), ...superadmins(c.env)])], account: { ...a, ...roleOf(c.env, a) }, plan: await planOf(db, id), usage, consents: (await db.prepare(`select purpose, granted, version, at from consents where account_id = ?1 order by id`).bind(id).all<any>()).results });
});
adminConsole.put('/api/admin/customers/:id/disabled', async (c) => {
  const { disabled } = z.object({ disabled: z.boolean() }).parse(await body(c));
  if (c.req.param('id') === c.get('accountId')) throw new HttpError(422, 'self', 'you cannot disable yourself');
  if (!disabled && (await guardianHolds(c.env.DB, c.req.param('id')))) { await c.env.DB.prepare(`delete from suspensions where account_id = ?1`).bind(c.req.param('id')).run(); await recordAdmin(c); throw new HttpError(409, 'guardian_consent_required', 'this account needs a guardian\'s permission first (Reviews > Guardians)'); }
  await c.env.DB.batch([c.env.DB.prepare(`update participants set disabled = ?2 where account_id = ?1`).bind(c.req.param('id'), disabled ? 1 : 0), ...(disabled
    ? [c.env.DB.prepare(`delete from sessions where account_id = ?1`).bind(c.req.param('id')), c.env.DB.prepare(`insert or ignore into suspensions (account_id, at, by_email) values (?1,?2,?3)`).bind(c.req.param('id'), nowIso(), c.get('email'))]
    : [c.env.DB.prepare(`delete from suspensions where account_id = ?1`).bind(c.req.param('id'))])]);
  return c.json({ ok: true });
});
