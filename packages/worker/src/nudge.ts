/**
 * "Nudge": ask again with one tap about a message nobody has answered, without writing another one.
 *  - The other person gets a notification that says who is waiting, never what about, and the message comes back to the top of
 *    "Waiting on you" and into the inbox of their AI app. Nothing is added to the conversation.
 *  - Only people who have approved the sender, or who share a topic with them, can be nudged. In a topic somebody who blocked the
 *    sender looks like everybody else, and simply gets no notification. People who are away are left alone; only those who
 *    approved the sender are named as away.
 *  - It cannot be used to pester: not in the first 15 minutes, once a day about one message and three times at most, three a
 *    day to one person and thirty a day altogether.
 */
import { z } from 'zod';
import { assertWall, endExpired } from './connections.js';
import { logActivity, type Me } from './core.js';
import { hit } from './db.js';
import { ANSWERS, NUDGED_AGAIN } from './followups.js';
import { noTagSql } from './legacy.js';
import { notifyAccount } from './notify.js';
import { historyCutoff } from './plans.js';
import { oooActive, parsePresence } from './presence.js';
import { screenText } from './screen.js';
import { HttpError, nowIso, untilNext } from './util.js';

const FIRST_MS = 15 * 60_000, AGAIN_MS = 24 * 3600_000, MOST = 3, PEOPLE = 20;
/** SQL: `m` is something one can wait for an answer to. */
const ASKS = `m.intent in ('info','ask','propose','counter','needs_info','needs_human') and ${noTagSql('m', 'auto')} and ${noTagSql('m', 'workflow')} and ${noTagSql('m', 'round')} and ${noTagSql('m', 'commitment')}`;
/** SQL: my (?1) messages `m`, once for every person `p` who can be nudged about it and has not answered. `g` is the nudge so far. */
const OPEN = `from messages m join threads t on t.id = m.thread_id and t.status = 'open' join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id <> m.sender_id and m.id > tp.since_id
  join participants p on p.id = tp.participant_id and p.disabled = 0 and p.kind <> 'service' and p.account_id is not null
  left join topic_rooms rm on rm.thread_id = m.thread_id left join contacts c on c.owner_id = p.id and c.contact_id = m.sender_id left join nudges g on g.message_id = m.id and g.to_id = p.id
  where m.sender_id = ?1 and ${ASKS} and exists (select 1 from thread_participants z where z.thread_id = m.thread_id and z.participant_id = ?1) and (c.status = 'allowed' or rm.thread_id is not null)
    and not exists (select 1 from messages x where x.thread_id = m.thread_id and x.id > m.id and x.sender_id = p.id and ${ANSWERS})`;

interface Row { id: number; created_at: string; pid: string; handle: string; n: number | null; last_at: string | null }
/** When this person may be nudged about this message, or null for never again. */
const nextAt = (r: Pick<Row, 'created_at' | 'n' | 'last_at'>) => ((r.n ?? 0) >= MOST ? null : new Date(r.last_at ? Date.parse(r.last_at) + AGAIN_MS : Date.parse(r.created_at) + FIRST_MS).toISOString());

export interface NudgeState { people: string[]; times: number; last_at: string | null; can: boolean; /** When it is possible, if not now. */ from: string | null }
function stateOf(rows: Row[], now = nowIso()): NudgeState {
  const next = rows.map(nextAt).filter((x): x is string => !!x).sort(), last = rows.map((r) => r.last_at).filter((x): x is string => !!x).sort().at(-1) ?? null;
  const can = !!next[0] && next[0] <= now;
  return { people: rows.map((r) => r.handle), times: Math.max(0, ...rows.map((r) => r.n ?? 0)), last_at: last, can, from: can ? null : (next[0] ?? null) };
}

/** What the chat shows next to messages: a button on my newest one while it has no answer, and "nudged you" on theirs. */
export async function nudgesIn(db: D1Database, me: Me, messages: { id: string | number; mine: boolean }[]): Promise<Map<string, { nudge?: NudgeState; nudged?: { times: number; at: string } }>> {
  const out = new Map<string, { nudge?: NudgeState; nudged?: { times: number; at: string } }>(), mine = messages.filter((m) => m.mine).at(-1), theirs = messages.filter((m) => !m.mine).map((m) => Number(m.id));
  const [open, got] = await Promise.all([
    mine ? db.prepare(`select m.id, m.created_at, p.id as pid, p.handle, g.n, g.last_at ${OPEN} and m.id = ?2 order by p.handle limit ${PEOPLE + 1}`).bind(me.id, Number(mine.id)).all<Row>() : null,
    theirs.length ? db.prepare(`select message_id, n, last_at from nudges where to_id = ?1 and message_id in (select value from json_each(?2))`).bind(me.id, JSON.stringify(theirs)).all<{ message_id: number; n: number; last_at: string }>() : null,
  ]);
  if (mine && open?.results.length && open.results.length <= PEOPLE) out.set(String(mine.id), { nudge: stateOf(open.results) });
  for (const g of got?.results ?? []) out.set(String(g.message_id), { nudged: { times: Number(g.n), at: g.last_at } });
  return out;
}

export const NudgeInput = z.object({ message_id: z.coerce.number().int().positive().optional(), thread_id: z.string().min(1).max(64).optional() }).refine((x) => !!x.message_id !== !!x.thread_id, 'name one message or one conversation');

export async function nudge(db: D1Database, me: Me, raw: unknown, by: 'master' | 'agent' = 'master') {
  const b = NudgeInput.parse(raw);
  if (me.kind === 'service') throw new HttpError(403, 'forbidden', 'not available here');
  await endExpired(db, me.id);
  // A conversation: my newest message in it that somebody has not answered.
  const rows = (await db.prepare(`select m.id, m.created_at, m.thread_id, m.body, t.subject, rm.address, (select count(*) from thread_participants z where z.thread_id = m.thread_id) as size, p.id as pid, p.handle, p.account_id, c.status as rel, (select json from presence pr where pr.account_id = p.account_id) as presence, g.n, g.last_at ${OPEN}
    and ${b.message_id ? 'm.id = ?2' : 'm.thread_id = ?2'} order by m.id desc, p.handle limit ${PEOPLE + 1}`).bind(me.id, b.message_id ?? b.thread_id!).all<Row & { thread_id: string; body: string; subject: string; address: string | null; size: number; account_id: string; rel: string | null; presence: string | null }>()).results;
  const open = rows.filter((r) => r.id === rows[0]?.id), first = open[0];
  if (!first || screenText([first.subject, first.body]).suspicious) throw new HttpError(409, 'nothing_to_nudge', 'there is nobody to nudge here: they have answered, or they have not approved you yet');
  if (open.length > PEOPLE) throw new HttpError(422, 'too_many_people', `a nudge reaches at most ${PEOPLE} people; write a message instead`);
  await assertWall(db, me, open.map((r) => r.pid));
  const now = nowIso(), times = open.map(nextAt), ready = open.filter((_, i) => times[i] && times[i]! <= now);
  if (!ready.length) {
    const next = times.filter((x): x is string => !!x).sort()[0];
    if (!next) throw new HttpError(409, 'nudged_enough', `you have nudged them ${MOST} times about this message; write to them instead`);
    throw new HttpError(409, 'too_early', open.some((r) => r.last_at) ? 'you can nudge once a day about the same message' : 'give them a little time: a nudge is possible 15 minutes after you wrote', Math.max(1, Math.ceil((Date.parse(next) - Date.now()) / 1000)));
  }
  const absent = (r: (typeof ready)[number]) => oooActive(parsePresence(r.presence), now), away = ready.filter((r) => r.rel === 'allowed' && absent(r)), here = ready.filter((r) => !away.includes(r));
  if (!here.length) throw new HttpError(409, 'away', `${away.length === 1 ? '@' + away[0]!.handle + ' is' : 'they are'} away at the moment; your message is waiting for them`);
  if (!(await hit(db, `nudge:${me.id}`, 30, 86400))) throw new HttpError(429, 'too_many_requests', 'at most 30 nudges a day', untilNext(86400));
  const nudged: string[] = [];
  for (const r of here) {
    if (!(await hit(db, `nudge:${me.id}:${r.pid}`, 3, 86400))) continue;
    // The row decides, so two taps at the same moment send one.
    const w = await db.prepare(`insert into nudges (message_id, to_id, from_id, n, first_at, last_at) values (?1,?2,?3,1,?4,?4) on conflict (message_id, to_id) do update set n = n + 1, last_at = excluded.last_at where nudges.n < ${MOST} and nudges.last_at <= ?5`).bind(r.id, r.pid, me.id, now, new Date(Date.parse(now) - AGAIN_MS).toISOString()).run();
    if (!w.meta.changes) continue;
    nudged.push(r.handle);
    if (r.rel === 'blocked' || absent(r)) continue;
    await notifyAccount(db, r.account_id, 'nudge', `${me.handle} is waiting for your answer${first.address ? ` in ${first.address}` : ''}.`, { from: me.handle, path: first.address ? `/app#/topics/${encodeURIComponent(first.address)}` : first.size > 2 ? `/app#/thread/${first.thread_id}` : `/app#/chats/${encodeURIComponent(me.handle)}` });
  }
  if (!nudged.length) throw new HttpError(429, 'too_many_requests', 'you have nudged them three times today; that is enough', untilNext(86400));
  await logActivity(db, me.account_id, by, 'nudged', { thread_id: first.thread_id, people: nudged });
  return { message_id: Number(first.id), thread_id: first.thread_id, nudged, away: away.map((r) => r.handle) };
}

/** Who is asking me again, for the inbox of the AI app. */
export async function nudgesForMe(db: D1Database, me: Me) {
  return (await db.prepare(`select g.message_id, m.thread_id, p.handle as "from", g.n as times, g.last_at as at from nudges g join messages m on m.id = g.message_id join threads t on t.id = m.thread_id and t.status = 'open' join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?1 join participants p on p.id = m.sender_id left join receipts r on r.message_id = m.id and r.participant_id = ?1
    where g.to_id = ?1 and g.last_at > ?2 and (coalesce(r.state, '') <> 'handled' or ${NUDGED_AGAIN}) and not exists (select 1 from contacts b where b.owner_id = ?1 and b.contact_id = m.sender_id and b.status = 'blocked')
      and not exists (select 1 from messages x where x.thread_id = m.thread_id and x.id > m.id and x.sender_id = ?1 and ${ANSWERS}) order by g.last_at desc limit 20`).bind(me.id, new Date(Date.now() - 14 * 86400_000).toISOString()).all<{ message_id: number; thread_id: string; from: string; times: number; at: string }>()).results;
}

/** My questions of the last 60 days that somebody has not answered, one per conversation, newest first. */
export async function unanswered(db: D1Database, me: Me) {
  const cutoff = await historyCutoff(db, me.account_id), since = [new Date(Date.now() - 60 * 86400_000).toISOString(), cutoff ?? ''].sort().at(-1)!;
  const rows = (await db.prepare(`select m.id, m.thread_id, m.created_at, m.deadline, substr(m.body, 1, 300) as body, rm.address, p.id as pid, p.handle, g.n, g.last_at ${OPEN} and m.created_at >= ?2 and (m.intent <> 'info' or m.deadline is not null or instr(m.body, '?') > 0 or g.n > 0) order by m.id desc, p.handle limit 300`).bind(me.id, since).all<Row & { thread_id: string; deadline: string | null; body: string; address: string | null }>()).results;
  const by = new Map<string, typeof rows>();
  for (const r of rows) { const l = by.get(r.thread_id); if (!l) by.set(r.thread_id, [r]); else if (l[0]!.id === r.id) l.push(r); }
  return [...by.values()].slice(0, 30).map((l) => { const m = l[0]!; return { message_id: Number(m.id), thread_id: m.thread_id, topic: m.address, at: m.created_at, deadline: m.deadline, overdue: !!m.deadline && m.deadline < nowIso(), body: m.body, ...(l.length > PEOPLE ? { people: l.slice(0, PEOPLE).map((r) => r.handle), times: 0, last_at: null, can: false, from: null } : stateOf(l)) }; });
}
