/**
 * Commitments ledger: who promised what to whom, by when. A promise counts only when the person who owes it has agreed:
 * writing down your own promise makes it active at once, writing down someone else's asks them to confirm. Every change
 * is also posted in the conversation, so both sides see the same history and it is covered by the message hash chain.
 */
import { z } from 'zod';
import { sendMessage, type Me } from './core.js';
import { once } from './followups.js';
import { notifyAccount } from './notify.js';
import { HttpError, nowIso, uuid } from './util.js';

export const CommitmentInput = z.object({
  with: z.string().trim().min(1).max(64).describe('the other person\'s username'),
  text: z.string().trim().min(3).max(500),
  owed_by: z.enum(['me', 'them']).describe('who has to do it'),
  due_at: z.string().datetime({ offset: true }).optional(),
});
type Row = { id: string; owed_by: string; owed_to: string; created_by: string; text: string; due_at: string | null; status: string; thread_id: string };
type Opts = { waitUntil?: (p: Promise<unknown>) => void; by?: 'master' };
const day = (iso: string | null) => (iso ? ` (due ${iso.slice(0, 16).replace('T', ' ')} UTC)` : '');
const meta = (id: string, status: string, o: Opts) => ({ 'cablegram.commitment': id, 'cablegram.commitment_status': status, ...(o.by ? { 'cablegram.by': o.by } : {}) });

export async function addCommitment(db: D1Database, me: Me, raw: unknown, o: Opts = {}) {
  const b = CommitmentInput.parse(raw), mine = b.owed_by === 'me';
  const other = await db.prepare(`select id, handle from participants where handle = ?1 and disabled = 0 and id <> ?2`).bind(b.with.toLowerCase(), me.id).first<{ id: string; handle: string }>();
  if (!other) throw new HttpError(422, 'unknown_recipient', `unknown recipient: ${b.with}`);
  const id = uuid(), status = mine ? 'open' : 'proposed', due = b.due_at ? new Date(b.due_at).toISOString() : null;
  // Sending first applies every messaging rule (blocks, stranger limits, allowances) before anything is recorded.
  const r = await sendMessage(db, me, { to: [other.handle], subject: 'Commitment', intent: mine ? 'info' : 'ask', body: mine ? `I commit to: ${b.text}${day(due)}` : `Can you confirm this commitment? You: ${b.text}${day(due)}`, metadata: meta(id, status, o), idempotency_key: `commit-${id}` }, { trusted: true, waitUntil: o.waitUntil });
  await db.prepare(`insert into commitments (id, thread_id, owed_by, owed_to, created_by, text, due_at, status, created_at, updated_at) values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)`).bind(id, r.message.thread_id, mine ? me.id : other.id, mine ? other.id : me.id, me.id, b.text, due, status, nowIso()).run();
  return { id, status, thread_id: r.message.thread_id };
}

/** What each side may do: the person who owes confirms, declines and completes; the one it is owed to can reopen or let them off. */
const MOVES: Record<string, { from: string[]; to: string; who: 'owed_by' | 'owed_to' | 'any'; say: string }> = {
  confirm: { from: ['proposed'], to: 'open', who: 'owed_by', say: 'Confirmed' },
  decline: { from: ['proposed'], to: 'declined', who: 'owed_by', say: 'I cannot commit to this' },
  done: { from: ['open'], to: 'done', who: 'owed_by', say: 'Done' },
  reopen: { from: ['done'], to: 'open', who: 'owed_to', say: 'This is not done yet' },
  cancel: { from: ['proposed', 'open'], to: 'cancelled', who: 'owed_to', say: 'No longer needed' },
};
export const MOVE_NAMES = Object.keys(MOVES) as [string, ...string[]];

export async function moveCommitment(db: D1Database, me: Me, id: string, move: string, o: Opts = {}) {
  const c = await db.prepare(`select * from commitments where id = ?1 and (owed_by = ?2 or owed_to = ?2)`).bind(id, me.id).first<Row>();
  if (!c) throw new HttpError(404, 'not_found', 'no such commitment');
  const m = MOVES[move];
  if (!m) throw new HttpError(422, 'invalid_action', `use one of: ${MOVE_NAMES.join(', ')}`);
  if (m.who !== 'any' && c[m.who] !== me.id) throw new HttpError(403, 'forbidden', m.who === 'owed_by' ? 'only the person who owes this can do that' : 'only the person this is owed to can do that');
  const r = await db.prepare(`update commitments set status = ?2, updated_at = ?3 where id = ?1 and status = ?4`).bind(id, m.to, nowIso(), m.from.includes(c.status) ? c.status : '-').run();
  if (!r.meta.changes) throw new HttpError(409, 'wrong_state', `this commitment is ${c.status}`);
  const other = await db.prepare(`select handle from participants where id = ?1 and disabled = 0`).bind(c.owed_by === me.id ? c.owed_to : c.owed_by).first<{ handle: string }>();
  try {
    // To the person, not the old thread, which may be closed by now.
    if (other) await sendMessage(db, me, { to: [other.handle], subject: 'Commitment', intent: 'info', body: `${m.say}: ${c.text}${day(c.due_at)}`, metadata: meta(id, m.to, o) }, { trusted: true, waitUntil: o.waitUntil });
  } catch (e) {
    // The other side must never miss a change, so if it could not be delivered, undo it and say why.
    await db.prepare(`update commitments set status = ?2 where id = ?1 and status = ?3`).bind(id, c.status, m.to).run();
    throw e;
  }
  return { id, status: m.to };
}

export async function listCommitments(db: D1Database, me: Me, filter: 'active' | 'all' = 'active') {
  const rows = (await db.prepare(`select c.*, d.handle as debtor, k.handle as creditor from commitments c join participants d on d.id = c.owed_by join participants k on k.id = c.owed_to
    where (c.owed_by = ?1 or c.owed_to = ?1) and (?2 = 'all' or c.status in ('proposed','open')) order by c.due_at is null, c.due_at, c.created_at desc limit 200`).bind(me.id, filter).all<any>()).results;
  const now = nowIso();
  return rows.map((c) => ({ id: c.id, owed_by: c.owed_by === me.id ? 'me' : 'them', with: c.owed_by === me.id ? c.creditor : c.debtor, untrusted_text: c.text, due_at: c.due_at, overdue: c.status === 'open' && !!c.due_at && c.due_at < now, status: c.status, thread_id: c.thread_id,
    can: Object.entries(MOVES).filter(([, m]) => m.from.includes(c.status) && (m.who === 'any' || c[m.who] === me.id)).map(([k]) => k) }));
}

export async function remindCommitments(db: D1Database, now = new Date()) {
  const ts = now.toISOString();
  const rows = (await db.prepare(`select c.id, c.due_at, c.owed_by, p.account_id from commitments c join participants p on p.id = c.owed_by and p.disabled = 0 and p.account_id is not null where c.status = 'open' and c.due_at <= ?1 and c.due_at > ?2
    and not exists (select 1 from reminders_sent q where q.kind = 'commitment' and q.ref = c.id and q.participant_id = c.owed_by) order by c.due_at limit 200`).bind(new Date(now.getTime() + 86400_000).toISOString(), new Date(now.getTime() - 7 * 86400_000).toISOString()).all<{ id: string; due_at: string; owed_by: string; account_id: string }>()).results;
  let n = 0;
  for (const r of rows) if (await once(db, 'commitment', r.id, r.owed_by, ts)) { n++; await notifyAccount(db, r.account_id, 'commitment', r.due_at < ts ? 'Something you promised is overdue. Open "Waiting on you" to see it.' : 'Something you promised is due within a day.'); }
  return n;
}
