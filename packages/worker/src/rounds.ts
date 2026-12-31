/**
 * Sealed rounds inside a group conversation. The organiser asks one question; everyone answers once, privately; nobody,
 * the organiser included, sees any answer until the round closes. With amounts it is a sealed bid; without, it is a
 * moderated round where people are not swayed by whoever spoke first.
 */
import { z } from 'zod';
import { assertMember, sendMessage, type Me } from './core.js';
import { once } from './followups.js';
import { notifyAccount } from './notify.js';
import { HttpError, nowIso, uuid } from './util.js';
import { assertMayWrite } from './connections.js';

export const RoundInput = z.object({
  thread_id: z.string().min(1).max(64),
  question: z.string().trim().min(3).max(1000),
  wants_amount: z.boolean().default(false).describe('true for a sealed bid: every answer must carry an amount'),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  closes_at: z.string().datetime({ offset: true }),
  reveal: z.enum(['organiser', 'all']).default('organiser').describe('who sees the answers after closing'),
});
export const EntryInput = z.object({ text: z.string().trim().max(4000).default(''), amount: z.string().trim().regex(/^\d{1,13}(\.\d{1,2})?$/, 'a plain number such as 1250 or 1250.50').optional() });
type Row = { id: string; thread_id: string; organiser: string; question: string; wants_amount: number; currency: string | null; closes_at: string; reveal: string; status: string };
type Opts = { waitUntil?: (p: Promise<unknown>) => void };
const isOpen = (r: Row) => r.status === 'open' && r.closes_at > nowIso();

async function load(db: D1Database, me: Me, id: string): Promise<Row> {
  const r = await db.prepare(`select r.* from rounds r join thread_participants tp on tp.thread_id = r.thread_id and tp.participant_id = ?2 where r.id = ?1 and not (tp.since_id > 0 and exists (select 1 from topic_rooms q join topic_members k on k.topic_id = q.topic_id where q.thread_id = r.thread_id and k.participant_id = tp.participant_id and k.decided_at > r.created_at))`).bind(id, me.id).first<Row>();
  if (!r) throw new HttpError(404, 'not_found', 'no such round');
  return r;
}

export async function openRound(db: D1Database, me: Me, raw: unknown, o: Opts = {}) {
  const b = RoundInput.parse(raw), closes = new Date(b.closes_at).toISOString();
  await assertMember(db, b.thread_id, me.id);
  if (Date.parse(closes) < Date.now() + 5 * 60_000 || Date.parse(closes) > Date.now() + 90 * 86400_000) throw new HttpError(422, 'invalid_time', 'closes_at must be between 5 minutes and 90 days from now');
  if (b.wants_amount && !b.currency) throw new HttpError(422, 'invalid_request', 'say which currency the amounts are in');
  const id = uuid();
  await sendMessage(db, me, { thread_id: b.thread_id, intent: 'ask', deadline: closes, body: `Sealed ${b.wants_amount ? 'bids' : 'answers'} until ${closes.slice(0, 16).replace('T', ' ')} UTC: ${b.question}\n\nAnswer with the round tool or in the web app, not in this conversation. Nobody sees any answer before it closes; then ${b.reveal === 'all' ? 'everyone here sees all of them' : 'only the organiser sees them'}.`, metadata: { 'cablegram.round': id }, idempotency_key: `round-${id}` }, { ...o, trusted: true });
  await db.prepare(`insert into rounds (id, thread_id, organiser, question, wants_amount, currency, closes_at, reveal, status, created_at) values (?1,?2,?3,?4,?5,?6,?7,?8,'open',?9)`).bind(id, b.thread_id, me.id, b.question, b.wants_amount ? 1 : 0, b.currency ?? null, closes, b.reveal, nowIso()).run();
  return { id, closes_at: closes };
}

export async function submitEntry(db: D1Database, me: Me, id: string, raw: unknown) {
  const b = EntryInput.parse(raw), r = await load(db, me, id);
  if (r.organiser === me.id) throw new HttpError(422, 'invalid_request', 'the organiser cannot answer their own round');
  if (r.wants_amount && !b.amount) throw new HttpError(422, 'amount_required', `give an amount in ${r.currency}`);
  if (!r.wants_amount && b.amount) throw new HttpError(422, 'invalid_request', 'this round does not ask for an amount');
  if (!b.amount && !b.text) throw new HttpError(422, 'invalid_request', 'write an answer');
  // An answer reaches the organiser, so it needs the same permission as a message.
  const talk = await db.prepare(`select t.created_by, (select count(*) from thread_participants where thread_id = t.id) as n from threads t where t.id = ?1`).bind(r.thread_id).first<{ created_by: string; n: number }>();
  await assertMayWrite(db, me, [r.organiser], { body: b.text ?? '', items: [] }, { group: (talk?.n ?? 0) > 2 ? talk!.created_by : undefined, answering: true });
  const ts = nowIso();
  // Whether it is still open is decided inside the write, so nothing gets in after closing.
  const w = await db.prepare(`insert into round_entries (round_id, participant_id, text, amount, updated_at) select ?1,?2,?3,?4,?5 where exists (select 1 from rounds where id = ?1 and status = 'open' and closes_at > ?5)
    on conflict (round_id, participant_id) do update set text = excluded.text, amount = excluded.amount, updated_at = excluded.updated_at`).bind(id, me.id, b.text, b.amount ?? null, ts).run();
  if (!w.meta.changes) throw new HttpError(409, 'round_closed', 'this round is closed');
  return { submitted: true, sealed_until: r.closes_at, note: 'You can replace your answer until then.' };
}

/** Ends it now. Final: answers become visible and nobody can add or change one, so it cannot be used to peek. */
export async function closeRound(db: D1Database, me: Me, id: string, cancel = false, o: Opts = {}) {
  const r = await load(db, me, id);
  if (r.organiser !== me.id) throw new HttpError(403, 'forbidden', 'only the organiser can close the round');
  if (cancel) {
    // Cancelling destroys the answers unseen.
    const x = await db.prepare(`update rounds set status = 'cancelled' where id = ?1 and status = 'open' and closes_at > ?2`).bind(id, nowIso()).run();
    if (!x.meta.changes) throw new HttpError(409, 'round_closed', 'this round is already closed');
    await db.prepare(`delete from round_entries where round_id = ?1`).bind(id).run();
  } else if (!(await db.prepare(`update rounds set status = 'closed' where id = ?1 and status = 'open'`).bind(id).run()).meta.changes) throw new HttpError(409, 'round_closed', 'this round is already closed');
  await sendMessage(db, me, { thread_id: r.thread_id, intent: 'info', body: cancel ? 'The sealed round was cancelled. No answers were opened.' : 'The sealed round is closed.', metadata: { 'cablegram.round': id } }, { ...o, trusted: true }).catch((e) => { if (!(e instanceof HttpError)) throw e; });
  return viewRound(db, me, id);
}

export async function viewRound(db: D1Database, me: Me, id: string) {
  const r = await load(db, me, id), open = isOpen(r), boss = r.organiser === me.id;
  const all = (await db.prepare(`select e.participant_id, p.handle, e.text, e.amount, e.updated_at from round_entries e join participants p on p.id = e.participant_id where e.round_id = ?1 and e.participant_id not in (select contact_id from contacts where owner_id = ?2 and status = 'blocked') order by cast(e.amount as real), e.updated_at`).bind(id, me.id).all<any>()).results;
  const show = (e: any) => ({ from: e.participant_id === me.id ? 'me' : e.handle, amount: e.amount ?? undefined, untrusted_text: e.text, at: e.updated_at });
  const mine = all.find((e) => e.participant_id === me.id);
  return {
    id, thread_id: r.thread_id, untrusted_question: r.question, wants_amount: !!r.wants_amount, currency: r.currency, closes_at: r.closes_at, reveal: r.reveal, organiser: boss, status: r.status === 'cancelled' ? 'cancelled' : open ? 'open' : 'closed',
    ...(boss || !open ? { answered: all.length } : {}), my_answer: mine ? show(mine) : null,
    answers: !open && r.status !== 'cancelled' && (boss || r.reveal === 'all') ? all.map(show) : null,
  };
}
export async function listRounds(db: D1Database, me: Me) {
  const ids = (await db.prepare(`select r.id from rounds r join thread_participants tp on tp.thread_id = r.thread_id and tp.participant_id = ?1 where 1 = 1 and not (tp.since_id > 0 and exists (select 1 from topic_rooms q join topic_members k on k.topic_id = q.topic_id where q.thread_id = r.thread_id and k.participant_id = tp.participant_id and k.decided_at > r.created_at)) order by r.created_at desc limit 20`).bind(me.id).all<{ id: string }>()).results;
  return Promise.all(ids.map((r) => viewRound(db, me, r.id)));
}

/** Hourly: marks rounds whose time is up and tells the organiser once. */
export async function finishRounds(db: D1Database, now = new Date()) {
  const ts = now.toISOString();
  const rows = (await db.prepare(`select r.id, r.organiser, p.account_id from rounds r join participants p on p.id = r.organiser where r.status = 'open' and r.closes_at <= ?1 limit 200`).bind(ts).all<{ id: string; organiser: string; account_id: string | null }>()).results;
  for (const r of rows) {
    await db.prepare(`update rounds set status = 'closed' where id = ?1 and status = 'open'`).bind(r.id).run();
    if (r.account_id && (await once(db, 'round', r.id, r.organiser, ts))) await notifyAccount(db, r.account_id, 'agent_waiting', 'A sealed round you organised has closed. The answers are ready.');
  }
  return rows.length;
}
