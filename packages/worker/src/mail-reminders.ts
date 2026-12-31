/** Reminder emails. An administrator switches each kind on or off; everyone gets each reminder at most once. */
import { z } from 'zod';
import { stopLine, stopToken } from './digest.js';
import { canSendEmail, sendTemplate } from './email.js';
import type { Env } from './env.js';
import { once } from './followups.js';
import { loadSetting, saveSetting } from './settings.js';

const kind = (on: boolean, days: number, max = 90) => z.object({ on: z.boolean().default(on), days: z.number().int().min(1).max(max).default(days) }).default({ on, days });
export const Reminders = z.object({ verify: kind(true, 1, 14), connect: kind(false, 3, 30), idle: kind(false, 30) });
export type Reminders = z.infer<typeof Reminders>;
export const loadReminders = async (db: D1Database): Promise<Reminders> => { const p = Reminders.safeParse((await loadSetting(db, 'mail_reminders')) ?? {}); return p.success ? p.data : Reminders.parse({}); };
export async function saveReminders(db: D1Database, raw: unknown) { const r = Reminders.parse(raw); await saveSetting(db, 'mail_reminders', r); return r; }

const DAY = 86400_000, MOST = 100; // per kind and run, so one bad setting cannot flood anyone's inbox
/** Daily. `slack` closes the window: switching a reminder on does not write to everyone from years ago. */
export async function sendReminders(db: D1Database, env: Partial<Env>, now = new Date()) {
  const out: Record<string, number> = {};
  if (!(await canSendEmail(env))) return out;
  const s = await loadReminders(db), at = (d: number) => new Date(now.getTime() + d * DAY).toISOString(), ts = now.toISOString(), slack = 5;
  const send = async (key: string, rows: { account_id: string; email: string; ref: string; vars: Record<string, string>; path: string; stop?: boolean }[]) => {
    let n = 0;
    for (const r of rows) {
      if (!r.email || !(await once(db, 'mail:' + key, r.ref, r.account_id, ts))) continue;
      const vars = r.stop ? { ...r.vars, stop: stopLine(env, await stopToken(db, r.account_id)) } : r.vars;
      if (await sendTemplate(env, key, r.email, { accountId: r.account_id, vars, path: r.path })) n++;
    }
    out[key] = n;
  };
  const people = `accounts a join participants p on p.account_id = a.id and p.kind <> 'service' and p.disabled = 0 left join account_meta m on m.account_id = a.id`;
  if (s.verify.on) await send('remind_verify', (await db.prepare(`select a.id, a.email from ${people} where m.email_verified_at is null and a.created_at <= ?1 and a.created_at > ?2 limit ${MOST}`).bind(at(-s.verify.days), at(-s.verify.days - slack)).all<any>()).results.map((r) => ({ account_id: r.id, email: r.email, ref: 'signup', vars: {}, path: '/app#/login' })));
  const willing = `m.email_verified_at is not null and not exists (select 1 from mail_optout o where o.account_id = a.id)`;
  if (s.connect.on) await send('remind_connect', (await db.prepare(`select a.id, a.email, p.handle, p.display_name from ${people} where ${willing} and a.created_at <= ?1 and a.created_at > ?2 and not exists (select 1 from agent_clients x where x.participant_id = p.id) limit ${MOST}`).bind(at(-s.connect.days), at(-s.connect.days - slack)).all<any>()).results.map((r) => ({ account_id: r.id, email: r.email, ref: 'signup', vars: { name: r.display_name || r.handle }, path: '/app#/settings/connect', stop: true })));
  if (s.idle.on) await send('remind_idle', (await db.prepare(`select * from (select a.id, a.email, p.handle, p.display_name, (select max(at) from activity x where x.account_id = a.id and x.actor <> 'system') as last from ${people} where ${willing}) where last <= ?1 and last > ?2 limit ${MOST}`).bind(at(-s.idle.days), at(-s.idle.days - slack)).all<any>()).results.map((r) => ({ account_id: r.id, email: r.email, ref: r.last.slice(0, 10), vars: { name: r.display_name || r.handle }, path: '/app', stop: true })));
  return out;
}
