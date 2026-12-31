/**
 * Email alerts, off until someone turns them on, and only to a confirmed address:
 *  - daily: one summary a day at an hour they choose, and only if something is waiting.
 *  - instant: the same events as push alerts.
 * Emails say who and how many, never what a message contains. Every one carries a link that turns them off.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env, Vars } from './env.js';
import type { Me } from './core.js';
import { hit } from './db.js';
import { sendTemplate } from './email.js';
import { loadPolicy } from './policy.js';
import { listCommitments } from './commitments.js';
import { waitingOn } from './followups.js';
import { loadBrand } from './settings.js';
import { nowIso, randomToken } from './util.js';

export const EmailPrefs = z.object({ mode: z.enum(['off', 'daily', 'instant']).default('off'), hour: z.number().int().min(0).max(23).default(8) });

export async function loadEmailPrefs(db: D1Database, accountId: string) {
  const r = await db.prepare(`select mode, hour from email_prefs where account_id = ?1`).bind(accountId).first<any>();
  return EmailPrefs.parse(r ?? {});
}
export async function saveEmailPrefs(db: D1Database, accountId: string, raw: unknown) {
  const p = EmailPrefs.parse(raw);
  await db.prepare(`insert into email_prefs (account_id, mode, hour, off_token, updated_at) values (?1,?2,?3,?4,?5) on conflict (account_id) do update set mode = excluded.mode, hour = excluded.hour, updated_at = excluded.updated_at`).bind(accountId, p.mode, p.hour, randomToken('off_', 24), nowIso()).run();
  return p;
}
export const stopLine = (env: Partial<Env>, token: string) => { const base = env.PUBLIC_URL?.replace(/\/$/, ''); return base ? `Stop these emails: ${base}/email/off?token=${token}` : 'Change or stop these emails in Settings > Notifications.'; };
/** The token behind "stop these emails" for someone who never opened the email settings. */
export async function stopToken(db: D1Database, accountId: string) {
  await db.prepare(`insert or ignore into email_prefs (account_id, mode, off_token, updated_at) values (?1,'off',?2,?3)`).bind(accountId, randomToken('off_', 24), nowIso()).run();
  return (await db.prepare(`select off_token from email_prefs where account_id = ?1`).bind(accountId).first<{ off_token: string }>())!.off_token;
}

function hourIn(tz: string, now: Date) { try { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', hour: '2-digit', hourCycle: 'h23' }).format(now)); } catch { return now.getUTCHours(); } }
const some = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

export async function sendDigests(db: D1Database, env: Partial<Env>, now = new Date()) {
  const rows = (await db.prepare(`select e.account_id, e.hour, e.off_token, a.email, p.id, p.handle, p.display_name, p.kind from email_prefs e join accounts a on a.id = e.account_id join account_meta v on v.account_id = e.account_id and v.email_verified_at is not null
      join participants p on p.account_id = e.account_id and p.disabled = 0 and p.kind <> 'service'
    where e.mode = 'daily' and coalesce(e.last_sent_at,'') < ?1 order by coalesce(e.last_sent_at,'') limit 500`).bind(new Date(now.getTime() - 20 * 3600_000).toISOString()).all<any>()).results;
  let sent = 0;
  for (const r of rows) {
    if (hourIn((await loadPolicy(db, r.account_id)).timezone, now) !== r.hour) continue;
    const me: Me = { id: r.id, handle: r.handle, display_name: r.display_name, kind: r.kind, account_id: r.account_id };
    const w = await waitingOn(db, me), mine = (await listCommitments(db, me)).filter((c) => c.owed_by === 'me' && (c.status === 'proposed' || (c.due_at && c.due_at < new Date(now.getTime() + 86400_000).toISOString())));
    // Claimed before sending: a crash costs one summary, never a flood.
    await db.prepare(`update email_prefs set last_sent_at = ?2 where account_id = ?1`).bind(r.account_id, now.toISOString()).run();
    const from = [...new Set(w.messages.map((m) => m.from))];
    const lines = [
      w.messages.length ? `- ${some(w.messages.length, 'message')} waiting for your answer, from ${from.slice(0, 5).join(', ')}${from.length > 5 ? ` and ${from.length - 5} more` : ''}${w.messages.some((m) => m.overdue) ? ' (some are overdue)' : ''}` : '',
      w.follow_ups.length ? `- ${some(w.follow_ups.length, 'follow-up')} due` : '',
      mine.length ? `- ${some(mine.length, 'promise')} of yours to confirm or finish` : '',
    ].filter(Boolean);
    if (!lines.length) continue;
    if (await sendTemplate(env, 'digest', r.email, { accountId: r.account_id, path: '/app#/waiting', vars: { count: some(w.messages.length + w.follow_ups.length + mine.length, 'thing'), items: lines.join('\n'), stop: stopLine(env, r.off_token) } })) sent++;
  }
  return { due: rows.length, sent };
}

/** Called by notifyAccount for people who chose instant emails. */
export async function emailAlert(db: D1Database, env: Partial<Env>, accountId: string, text: string, urgent = false): Promise<boolean | null> {
  const r = await db.prepare(`select a.email, e.off_token from email_prefs e join accounts a on a.id = e.account_id join account_meta v on v.account_id = e.account_id and v.email_verified_at is not null where e.account_id = ?1 and e.mode = 'instant'`).bind(accountId).first<{ email: string; off_token: string }>();
  if (!r || (!urgent && !(await hit(db, `mail:${accountId}`, 10, 3600)))) return null; // at most 10 an hour
  return sendTemplate(env, 'alert', r.email, { accountId, path: '/app#/waiting', vars: { headline: text.split(/[.?:]/)[0]!.slice(0, 80), text, stop: stopLine(env, r.off_token) } });
}

/** Opening the link only shows a button, because mail scanners open links on their own. */
export const emailSite = new Hono<Vars>();
const show = async (c: any, inner: string) => { const b = await loadBrand(c.env.DB, c.env), name = b.name.replace(/[&<>"]/g, ''); return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Emails | ${name}</title><link rel="stylesheet" href="/site.css"></head><body><main class="consent-page"><div class="card">${inner}</div></main></body></html>`, 200, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); };
emailSite.get('/email/off', (c) => { const t = c.req.query('token') ?? ''; return show(c, /^off_[\w-]{10,80}$/.test(t) ? `<h3>Stop email alerts?</h3><p>You can turn them on again in Settings.</p><form method="post" action="/email/off"><input type="hidden" name="token" value="${t}"><div class="cta-row"><button class="btn primary">Stop these emails</button></div></form>` : '<h3>This link does not work</h3><p>Change email alerts in Settings after signing in.</p>'); });
emailSite.post('/email/off', async (c) => {
  const f = await c.req.parseBody(), t = typeof f.token === 'string' ? f.token : '';
  await c.env.DB.batch([
    c.env.DB.prepare(`insert or ignore into mail_optout (account_id, at) select account_id, ?2 from email_prefs where off_token = ?1`).bind(t, nowIso()),
    c.env.DB.prepare(`update email_prefs set mode = 'off', updated_at = ?2 where off_token = ?1`).bind(t, nowIso()),
  ]);
  return show(c, '<h3>Done</h3><p>You will not get these emails any more.</p>');
});
