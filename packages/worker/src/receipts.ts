/**
 * Message status (sent / delivered / read by agent / seen by person) stored as one read position per participant per
 * thread rather than a row per message per recipient, which keeps writes flat as volume grows.
 */
import { nowIso } from './util.js';
import { hasFeature } from './plans.js';
import { loadPresence, parsePresence } from './presence.js';

type Kind = 'delivered' | 'read' | 'seen';

/** Moves a participant's position forward (never back). `upto` is a message id. */
export async function advance(db: D1Database, threadId: string, participantId: string, kind: Kind, upto: number) {
  await advanceStmt(db, threadId, participantId, kind, upto).run();
}
function advanceStmt(db: D1Database, threadId: string, participantId: string, kind: Kind, upto: number) {
  const ts = nowIso();
  // A message that was read or seen was necessarily delivered too.
  const cols = kind === 'seen' ? ['seen', 'read', 'delivered'] : kind === 'read' ? ['read', 'delivered'] : ['delivered'];
  const sets = cols.map((c) => `${c}_upto = max(${c}_upto, ?3), ${c}_at = case when ?3 > ${c}_upto then ?4 else ${c}_at end`).join(', ');
  return db.prepare(
    `insert into read_positions (thread_id, participant_id, ${cols.map((c) => `${c}_upto, ${c}_at`).join(', ')}) values (?1, ?2, ${cols.map(() => '?3, ?4').join(', ')})
     on conflict (thread_id, participant_id) do update set ${sets}`,
  ).bind(threadId, participantId, upto, ts);
}

export async function advanceMany(db: D1Database, participantId: string, kind: Kind, byThread: Map<string, number>) {
  if (byThread.size) await db.batch([...byThread].map(([t, id]) => advanceStmt(db, t, participantId, kind, id)));
}

export interface Status {
  state: 'sent' | 'delivered' | 'read' | 'seen';
  delivered: number;
  read: number;
  seen: number | null;
  of: number;
  by: { handle: string; delivered_at: string | null; read_at: string | null; seen_at: string | null }[];
}

/**
 * Status of each message `viewer` sent in a thread, as seen by the viewer. Respects the viewer's plan and the
 * recipients' privacy: if either side turned off "seen" receipts, the viewer gets no seen information.
 */
export async function statusesFor(db: D1Database, threadId: string, viewer: { id: string; account_id: string | null }, messageIds: number[]): Promise<Record<string, Status>> {
  return statusesForThreads(db, viewer, new Map([[threadId, messageIds]]));
}
/** The same for several threads at once, with a fixed number of queries. */
export async function statusesForThreads(db: D1Database, viewer: { id: string; account_id: string | null }, byThread: Map<string, number[]>): Promise<Record<string, Status>> {
  const wanted = [...byThread].filter(([, ids]) => ids.length);
  if (!wanted.length || !(await hasFeature(db, viewer.account_id, 'read_receipts'))) return {};
  const viewerShares = viewer.account_id ? (await loadPresence(db, viewer.account_id)).receipts.share_seen : true;
  const all = (await db.prepare(
    `select tp.thread_id, p.handle, pr.json as presence, p.account_id, rp.delivered_upto, rp.delivered_at, rp.read_upto, rp.read_at, rp.seen_upto, rp.seen_at
     from thread_participants tp join participants p on p.id = tp.participant_id left join read_positions rp on rp.thread_id = tp.thread_id and rp.participant_id = tp.participant_id left join presence pr on pr.account_id = p.account_id
     where tp.participant_id <> ?1 and tp.thread_id in (${wanted.map((_, i) => `?${i + 2}`).join(',')})`,
  ).bind(viewer.id, ...wanted.map(([t]) => t)).all<any>()).results;
  const out: Record<string, Status> = {};
  for (const [threadId, messageIds] of wanted) {
  const pos = all.filter((p) => p.thread_id === threadId);
  const share = pos.map((p) => viewerShares && (!p.account_id || parsePresence(p.presence).receipts.share_seen));
  for (const id of messageIds) {
    const by = pos.map((p, i) => ({
      handle: p.handle as string,
      delivered_at: (p.delivered_upto ?? 0) >= id ? p.delivered_at : null,
      read_at: (p.read_upto ?? 0) >= id ? p.read_at : null,
      seen_at: share[i] && (p.seen_upto ?? 0) >= id ? p.seen_at : null,
    }));
    const delivered = by.filter((b) => b.delivered_at).length, read = by.filter((b) => b.read_at).length, seenN = by.filter((b) => b.seen_at).length;
    const anyShare = share.some(Boolean);
    const count = by.length;
    out[String(id)] = {
      state: anyShare && count && seenN === count ? 'seen' : count && read === count ? 'read' : count && delivered === count ? 'delivered' : 'sent',
      delivered, read, seen: anyShare ? seenN : null, of: count, by,
    };
  }
  }
  return out;
}
