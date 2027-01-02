/**
 * "What is waiting on me", reminders and deadlines.
 *  - Follow-up: "remind me on Friday if they have not answered". Private to the person who set it.
 *  - Deadline reminder: one alert when a message to me with a deadline is due within a day and I have not answered.
 * Both run in the hourly job, so a reminder can be up to an hour late. Alerts never contain message text.
 */
import { noTagSql, tag, tagSql } from './legacy.js';
import { z } from 'zod';
import { assertMember, type Me } from './core.js';
import { notifyAccount } from './notify.js';
import { HttpError, nowIso, parseJson, uuid } from './util.js';

const MAX_PENDING = 200;
/** SQL: the message `x` was written by a person or their agent, not by an automatic reply. */
const NOT_AUTOMATIC = `${noTagSql('x', 'auto')} and ${noTagSql('x', 'workflow')}`;
/**
 * SQL: `x` answers `m`. Two people share one ongoing conversation, so a reply to another message, a promise or a sealed
 * round must not make an open question disappear.
 */
export const ANSWERS = `${NOT_AUTOMATIC} and (x.in_reply_to is null or x.in_reply_to = m.id) and ${noTagSql('x', 'commitment')} and ${noTagSql('x', 'round')}`;
/** SQL: nudged (src/nudge.ts) after the person had put the message aside. */
export const NUDGED_AGAIN = `(g.last_at is not null and g.last_at > coalesce(r.updated_at, ''))`;
const NOT_BLOCKED = `not exists (select 1 from contacts b where b.owner_id = ?1 and b.contact_id = m.sender_id and b.status = 'blocked')`;

export const FollowUpInput = z.object({
  thread_id: z.string().min(1).max(64),
  remind_at: z.string().datetime({ offset: true }).describe('ISO time, e.g. 2027-01-08T09:00:00Z'),
  note: z.string().trim().max(300).default(''),
  only_if_no_reply: z.boolean().default(true).describe('Cancel it by itself when the other side answers first.'),
});

export async function createFollowUp(db: D1Database, me: Me, raw: unknown) {
  const b = FollowUpInput.parse(raw);
  await assertMember(db, b.thread_id, me.id);
  const at = new Date(b.remind_at).toISOString();
  if (at <= nowIso()) throw new HttpError(422, 'invalid_time', 'remind_at must be in the future');
  if (Date.parse(at) > Date.now() + 366 * 86400_000) throw new HttpError(422, 'invalid_time', 'remind_at can be at most a year away');
  const id = uuid();
  const r = await db.prepare(`insert into follow_ups (id, account_id, participant_id, thread_id, after_message_id, remind_at, note, only_if_no_reply, status, created_at)
    select ?1,?2,?3,?4,(select coalesce(max(id),0) from messages where thread_id = ?4),?5,?6,?7,'pending',?8 where (select count(*) from follow_ups where account_id = ?2 and status = 'pending') < ?9`)
    .bind(id, me.account_id, me.id, b.thread_id, at, b.note, b.only_if_no_reply ? 1 : 0, nowIso(), MAX_PENDING).run();
  if (!r.meta.changes) throw new HttpError(422, 'limit', `at most ${MAX_PENDING} open follow-ups`);
  return { id, thread_id: b.thread_id, remind_at: at, only_if_no_reply: b.only_if_no_reply };
}

export async function listFollowUps(db: D1Database, me: Me) {
  return (await db.prepare(`select f.id, f.thread_id, f.remind_at, f.note, f.only_if_no_reply, f.status, x.participant_id is null as gone, t.subject,
      (select group_concat(p.handle, ', ') from thread_participants tp join participants p on p.id = tp.participant_id where tp.thread_id = f.thread_id and tp.participant_id <> ?1) as others
    from follow_ups f join threads t on t.id = f.thread_id left join thread_participants x on x.thread_id = f.thread_id and x.participant_id = ?1 where f.participant_id = ?1 and f.status in ('pending','due') order by f.remind_at limit 200`).bind(me.id).all<any>()).results
    .map(({ gone, ...f }) => ({ ...f, ...(gone ? { subject: 'A conversation you are no longer in' } : {}), with: gone ? '' : (f.others ?? ''), others: undefined, only_if_no_reply: !!f.only_if_no_reply }));
}

export async function closeFollowUp(db: D1Database, me: Me, id: string) {
  const r = await db.prepare(`update follow_ups set status = 'done' where id = ?1 and participant_id = ?2 and status in ('pending','due')`).bind(id, me.id).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such follow-up');
}

export async function runFollowUps(db: D1Database, now = new Date()) {
  const ts = now.toISOString();
  const due = (await db.prepare(`select f.id, f.account_id,
      f.only_if_no_reply = 1 and exists (select 1 from messages x where x.thread_id = f.thread_id and x.id > f.after_message_id and x.sender_id <> f.participant_id and ${NOT_AUTOMATIC}) as answered
    from follow_ups f where f.status = 'pending' and f.remind_at <= ?1 order by f.remind_at limit 200`).bind(ts).all<{ id: string; account_id: string; answered: number }>()).results;
  let reminded = 0;
  for (const f of due) {
    // The status change decides who sends the alert, so an overlapping run cannot remind twice.
    const r = await db.prepare(`update follow_ups set status = ?2 where id = ?1 and status = 'pending'`).bind(f.id, f.answered ? 'answered' : 'due').run();
    if (r.meta.changes && !f.answered) { reminded++; await notifyAccount(db, f.account_id, 'follow_up', 'A follow-up you set is due. Open "Waiting on you" to see it.'); }
  }
  const soon = (await db.prepare(`select m.id, tp.participant_id, p.account_id, s.handle as sender from messages m
      join threads t on t.id = m.thread_id and t.status = 'open'
      join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id <> m.sender_id
      join participants p on p.id = tp.participant_id and p.disabled = 0 and p.account_id is not null
      join participants s on s.id = m.sender_id
      left join receipts r on r.message_id = m.id and r.participant_id = tp.participant_id
    where m.id > tp.since_id and m.deadline > ?1 and m.deadline <= ?2 and coalesce(r.state,'') <> 'handled'
      and not exists (select 1 from contacts b where b.owner_id = tp.participant_id and b.contact_id = m.sender_id and b.status = 'blocked')
      and not exists (select 1 from messages x where x.thread_id = m.thread_id and x.id > m.id and x.sender_id = tp.participant_id and ${ANSWERS})
      and not exists (select 1 from reminders_sent q where q.kind = 'deadline' and q.ref = cast(m.id as text) and q.participant_id = tp.participant_id)
    order by m.deadline limit 200`).bind(ts, new Date(now.getTime() + 86400_000).toISOString()).all<{ id: number; participant_id: string; account_id: string; sender: string }>()).results;
  let deadlines = 0;
  for (const d of soon) if (await once(db, 'deadline', String(d.id), d.participant_id, ts)) { deadlines++; await notifyAccount(db, d.account_id, 'deadline', `${d.sender} needs an answer from you within a day.`, { from: d.sender }); }
  return { reminded, answered: due.length - reminded, deadlines };
}

/** True the first time only. */
export async function once(db: D1Database, kind: string, ref: string, participantId: string, ts = nowIso()) {
  return !!(await db.prepare(`insert or ignore into reminders_sent (kind, ref, participant_id, at) values (?1,?2,?3,?4)`).bind(kind, ref, participantId, ts).run()).meta.changes;
}

/** Everything that needs a decision from this person, most urgent first. */
export async function waitingOn(db: D1Database, me: Me) {
  const rows = (await db.prepare(`select m.id, m.thread_id, m.intent, m.body, m.items, m.deadline, m.created_at, m.metadata, t.subject, p.handle as sender, c.status as rel, rd.id as round_id, g.n as nudges, g.last_at as nudged_at
      from messages m join threads t on t.id = m.thread_id and t.status = 'open' join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?1 join participants p on p.id = m.sender_id
      left join contacts c on c.owner_id = ?1 and c.contact_id = m.sender_id left join receipts r on r.message_id = m.id and r.participant_id = ?1 left join nudges g on g.message_id = m.id and g.to_id = ?1
      left join rounds rd on rd.id = ${tagSql('m', 'round')} and rd.thread_id = m.thread_id and rd.organiser = m.sender_id
    where m.sender_id <> ?1 and m.id > tp.since_id and (rd.id is null or (rd.status = 'open' and rd.closes_at > ?2 and not exists (select 1 from round_entries e where e.round_id = rd.id and e.participant_id = ?1))) and (m.intent in ('ask','propose','counter','needs_info','needs_human') or m.deadline is not null or g.n > 0) and (coalesce(r.state,'') <> 'handled' or ${NUDGED_AGAIN}) and ${NOT_BLOCKED}
      and not exists (select 1 from messages x where x.thread_id = m.thread_id and x.id > m.id and x.sender_id = ?1 and ${ANSWERS})
    order by m.deadline is null, m.deadline, g.last_at is null, m.id desc limit 100`).bind(me.id, nowIso()).all<any>()).results;
  const last = me.account_id ? await db.prepare(`select at, body from summaries where account_id = ?1 and at > ?2 order by id desc limit 1`).bind(me.account_id, new Date(Date.now() - 7 * 86400_000).toISOString()).first<{ at: string; body: string }>() : null;
  const asked = parseJson<{ waiting_on_master?: any[] }>(last?.body, {}).waiting_on_master ?? [];
  const now = nowIso();
  const messages = rows.map((r) => {
    const meta = parseJson<Record<string, unknown>>(r.metadata, {});
    return {
      message_id: Number(r.id), thread_id: r.thread_id as string, from: r.sender as string, approved: r.rel === 'allowed', intent: r.intent as string, deadline: r.deadline as string | null, overdue: !!r.deadline && r.deadline < now, at: r.created_at as string,
      /** They asked again with a nudge. */
      nudged: r.nudges ? { times: Number(r.nudges), at: r.nudged_at as string } : undefined,
      booking_id: typeof tag(meta, 'booking') === 'string' ? tag(meta, 'booking') : undefined,
      /** A sealed round: answer it through the round, never in the conversation, where everyone would see it. */
      round_id: (r.round_id ?? undefined) as string | undefined,
      agent_suggests: asked.find((a) => a.thread_id && a.thread_id === r.thread_id)?.suggested_answer as string | undefined,
      untrusted: { subject: typeof meta.subject === 'string' ? meta.subject : r.subject, body: String(r.body).slice(0, 2000), items: parseJson<{ id: string; text: string }[]>(r.items, []) },
    };
  });
  return { messages, follow_ups: (await listFollowUps(db, me)).filter((f) => f.status === 'due') };
}
