import { SendMessage, canonicalContent, type Message, type InboxMessage } from '@cablegram/protocol';
import { tag } from './legacy.js';
import { HttpError, assertNoChatKey, nowIso, parseJson, sha256Hex, uuid, safeError } from './util.js';
import { hit } from './db.js';
import { notifyRecipients } from './notify.js';
import { assertWithin, historyCutoff, record, reserve, release } from './plans.js';
import { claimForRouting, resolveTopicForSend, routeIncoming } from './routing.js';
import { assertCap, assertFeature } from './plans.js';
import { checkEmergency, oooActive, parsePresence } from './presence.js';
import { advance, advanceMany } from './receipts.js';
import { getRuntimeEnv, loadModules, loadSecurity } from './settings.js';
import { listen, wake } from './wake.js';
import { emit } from './devapi.js';
import { notifyAccount } from './notify.js';
import { isEmailVerified } from './account.js';
import { assertMayWrite, contactDecided, endExpired, waitingForMe, endConnection } from './connections.js';
import { assertRoomPost, blockEverywhere, fromTopicStatements, resolveAddressed, roomOfThread, rulesOf, type RoomRules } from './topics.js';

export interface Me {
  id: string;
  handle: string;
  display_name: string;
  kind: string;
  account_id: string | null;
  /** Which connected agent is calling. Null = the default agent. */
  destination_id?: string | null;
  destination_name?: string | null;
  /** What the caller's chatbot/client reported about itself (informational). */
  platform?: { name: string; version: string | null } | null;
  /** Set when the caller authenticated with a scoped API key. */
  scopes?: string[];
  key_id?: string;
  /** Set when an AI app is connected through sign-in: such a connection can ask for more permission. */
  grant_id?: string;
}

const MSG_COLS = `m.id, m.thread_id, m.seq, p.handle as sender, m.intent, m.body, m.items, m.answers, m.deadline, m.in_reply_to, m.metadata, m.created_at, m.prev_hash, m.hash`;
const MSG_FROM = `from messages m join participants p on p.id = m.sender_id`;

export function toMessage(r: any): Message {
  return {
    id: String(r.id),
    thread_id: r.thread_id,
    seq: Number(r.seq),
    sender: r.sender,
    intent: r.intent,
    body: r.body,
    items: parseJson(r.items, []),
    answers: parseJson(r.answers, []),
    deadline: r.deadline ?? null,
    in_reply_to: r.in_reply_to == null ? null : String(r.in_reply_to),
    metadata: parseJson(r.metadata, {}),
    created_at: r.created_at,
    prev_hash: r.prev_hash,
    hash: r.hash,
  };
}

const hashMessage = async (prev: string, m: Parameters<typeof canonicalContent>[0]) => sha256Hex(`${prev}|${canonicalContent(m)}`);
const placeholders = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `?${i + from}`).join(',');

export async function assertMember(db: D1Database, threadId: string, participantId: string) {
  const r = await db.prepare(`select 1 as x from thread_participants where thread_id = ?1 and participant_id = ?2`).bind(threadId, participantId).first();
  // 404, not 403, so non-members cannot probe for thread existence.
  if (!r) throw new HttpError(404, 'not_found', 'thread not found');
}

/** An open thread whose only participants are exactly these two people, most recently active first. */
export async function findDirectThread(db: D1Database, a: string, b: string): Promise<string | null> {
  // Start from the sender's memberships (indexed), never from the whole threads table.
  const r = await db.prepare(
    `select t.id from thread_participants pa
       join thread_participants pb on pb.thread_id = pa.thread_id and pb.participant_id = ?2
       join threads t on t.id = pa.thread_id and t.status = 'open'
     where pa.participant_id = ?1
       and (select count(*) from thread_participants c where c.thread_id = pa.thread_id) = 2
       and not exists (select 1 from topic_rooms r where r.thread_id = pa.thread_id)
     order by t.updated_at desc limit 1`,
  ).bind(a, b).first<{ id: string }>();
  return r?.id ?? null;
}

/** Message-request model: until a recipient approves the sender, the sender gets a few messages per day to them in total. */
const OPEN_TOPIC_DAILY = 20;
async function checkUnsolicited(db: D1Database, senderId: string, recipientIds: string[], max: number, openIds: Set<string> = new Set(), count = true) {
  if (recipientIds.length === 0) return;
  const known = (await db.prepare(`select owner_id from contacts where contact_id = ?1 and status = 'allowed' and owner_id in (${placeholders(recipientIds.length, 2)})`).bind(senderId, ...recipientIds).all<{ owner_id: string }>()).results;
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const strangers = recipientIds.filter((id) => !known.some((k) => k.owner_id === id));
  if (strangers.length === 0) return;
  const sent = (await db.prepare(`select tp.participant_id as id, count(*) as n from messages m join thread_participants tp on tp.thread_id = m.thread_id where m.sender_id = ?1 and m.created_at > ?2 and m.thread_id not in (select thread_id from topic_rooms where thread_id is not null) and tp.participant_id in (${placeholders(strangers.length, 3)}) group by tp.participant_id`).bind(senderId, since, ...strangers).all<{ id: string; n: number }>()).results;
  for (const s of sent) {
    if (Number(s.n) >= (openIds.has(s.id) ? OPEN_TOPIC_DAILY : max)) throw tooMany();
  }
  // Counted in one step as well, so that many at the same moment do not all see the same number.
  if (count) for (const id of strangers) { const open = openIds.has(id); if (!(await hit(db, `stranger:${open ? 'topic:' : ''}${senderId}:${id}`, open ? OPEN_TOPIC_DAILY : max, 86400))) throw tooMany(); }
}
const tooMany = () => new HttpError(429, 'too_many_requests', 'too many messages to someone who has not approved you yet; wait for them to approve you', 3600);

export interface SendResult {
  message: Message;
  thread_created: boolean;
  duplicate: boolean;
}

const stable = (v: unknown): string => Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => JSON.stringify(k) + ':' + stable(x)).join(',')}}` : JSON.stringify(v);
interface Original { subject: string | undefined; metaSubject: unknown }

/**
 * A repeated idempotency key returns the first message, but only for the same request. The same key with a different
 * message is a client bug; answering "sent" would silently drop the new message, so it is refused with 422.
 */
async function replay(db: D1Database, me: Me, prior: any, input: ReturnType<typeof SendMessage.parse>, original: Original): Promise<SendResult> {
  const message = toMessage(prior);
  const { subject: storedMeta, ...meta } = message.metadata as Record<string, unknown>;
  const { subject: _s, ...inputMeta } = input.metadata as Record<string, unknown>;
  let same = message.intent === input.intent && message.body === input.body && stable(message.items) === stable(input.items) && stable(message.answers) === stable(input.answers) && stable(meta) === stable(inputMeta)
    && message.deadline === (input.deadline ? new Date(input.deadline).toISOString() : null) && message.in_reply_to === (input.in_reply_to ?? null);
  if (same && input.thread_id) same = message.thread_id === input.thread_id;
  if (same && !input.thread_id) {
    const t = await db.prepare(`select t.subject, (select group_concat(p.handle, ',') from thread_participants x join participants p on p.id = x.participant_id where x.thread_id = t.id) as handles from threads t where t.id = ?1`).bind(message.thread_id).first<{ subject: string; handles: string }>();
    const others = (h: string[]) => [...new Set(h)].filter((x) => x !== me.handle).sort().join(',');
    same = others(String(t?.handles ?? '').split(',')) === others(input.to ?? []) && [original.subject, original.metaSubject].includes((storedMeta as string | undefined) ?? t?.subject);
  }
  if (!same) throw new HttpError(422, 'idempotency_key_reused', 'this idempotency_key was already used for a different message; use a new key for each new message');
  return { message, thread_created: false, duplicate: true };
}

export async function sendMessage(db: D1Database, me: Me, rawInput: unknown, opts: { maxUnsolicitedPerDay?: number; waitUntil?: (p: Promise<unknown>) => void; /** Server-originated message (bookings): skips the stranger limit, routing and generic notifications. */ system?: boolean; /** The person said yes to this message, so it may also accept a waiting request. */ approved?: boolean; /** The metadata was built by the server, so it may carry the server's own markers. */ trusted?: boolean; /** The id of my own topic this is written from. */ fromTopic?: string } = {}): Promise<SendResult> {
  assertNoChatKey(rawInput);
  const input = SendMessage.parse(await resolveAddressed(db, me, rawInput));
  // "cablegram.*" marks what the server itself knows (a booking, a promise, written by the person). Nobody else may set it.
  if (!opts.system && !opts.trusted) input.metadata = Object.fromEntries(Object.entries(input.metadata).filter(([k]) => !/^(cablegram|parley)\./i.test(k)));
  const original = { subject: input.subject, metaSubject: input.metadata.subject }; // sendMessageInner may rewrite the subject
  if (input.topic) input.metadata = { ...input.metadata, topic: input.topic }; // inside metadata so it is covered by the hash chain
  if (input.fields) input.metadata = { ...input.metadata, fields: input.fields };
  if (input.idempotency_key) {
    const prior = await db.prepare(`select ${MSG_COLS} ${MSG_FROM} where m.sender_id = ?1 and m.idempotency_key = ?2`).bind(me.id, input.idempotency_key).first();
    if (prior) return replay(db, me, prior, input, original);
  }

  if (!opts.system && me.account_id) {
    if ((await loadSecurity(db)).require_email_verification && !(await isEmailVerified(db, me.account_id))) throw new HttpError(403, 'email_not_verified', 'confirm your email address before sending messages (check your inbox for the link)');
  }
  // Reserve the message against the plan allowance atomically; given back if the send fails.
  const metered = !opts.system && !!me.account_id;
  if (metered) await reserve(db, me.account_id!, 'messages');
  try {
    const res = await sendMessageInner(db, me, input, opts, original);
    if (metered && res.duplicate) await release(db, me.account_id!, 'messages');
    return res;
  } catch (e) {
    if (metered) await release(db, me.account_id!, 'messages');
    throw e;
  }
}

async function sendMessageInner(db: D1Database, me: Me, input: ReturnType<typeof SendMessage.parse>, opts: { maxUnsolicitedPerDay?: number; waitUntil?: (p: Promise<unknown>) => void; system?: boolean; approved?: boolean; fromTopic?: string }, original: Original): Promise<SendResult> {
  const maxUnsolicited = opts.maxUnsolicitedPerDay ?? 3;
  const deadline = input.deadline ? new Date(input.deadline).toISOString() : null;
  const ATTEMPTS = 10;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    let threadId = input.thread_id;
    const room = threadId ? await roomOfThread(db, threadId) : null;
    let created = false;
    let accepted: string[] = [];
    let reused = false;
    let openIds = new Set<string>();
    const setup: D1PreparedStatement[] = [];
    const ts = nowIso();

    if (threadId) {
      const t = await db.prepare(`select id, status, created_by from threads where id = ?1`).bind(threadId).first<{ status: string; created_by: string }>();
      if (!t) throw new HttpError(404, 'not_found', 'thread not found');
      await assertMember(db, threadId, me.id);
      if (t.status !== 'open') throw new HttpError(409, 'thread_closed', `thread is ${t.status}`);
      if (room && input.intent === 'cancel') throw new HttpError(422, 'invalid_intent', 'a topic is not cancelled by a message; delete it under Topics');
      if (input.intent === 'cancel' && t.created_by !== me.id) throw new HttpError(403, 'forbidden', 'only the thread creator can cancel');
      const others = (await db.prepare(`select participant_id from thread_participants where thread_id = ?1 and participant_id <> ?2`).bind(threadId, me.id).all<{ participant_id: string }>()).results.map((r) => r.participant_id);
      // A topic has its own rules. A member who blocked the sender does not see the message; the others do.
      if (room) {
        if (!opts.system) await assertRoomPost(db, me, room, others, input, opts.fromTopic);
        if (input.subject) input.metadata = { ...input.metadata, subject: input.subject };
      }
      // A participant who blocked the sender must never receive from them again, in any thread.
      if (!room && !opts.system && others.length) {
        const blk = await db.prepare(`select 1 as x from contacts where contact_id = ?1 and status = 'blocked' and owner_id in (${placeholders(others.length, 2)}) limit 1`).bind(me.id, ...others).first();
        if (blk) throw new HttpError(403, 'cannot_send', 'you cannot send to this conversation');
      }
      if (!room) openIds = await resolveTopicForSend(db, me.id, others, input.topic, input.fields);
      if (!room && !opts.system) await assertMayWrite(db, me, others, input, { open: openIds, group: others.length > 1 ? t.created_by : undefined });
      if (!room && !opts.system) await checkUnsolicited(db, me.id, others, maxUnsolicited, openIds, attempt === 0);
    } else {
      const handles = [...new Set(input.to!)].filter((h) => h !== me.handle);
      if (handles.length === 0) throw new HttpError(422, 'invalid_recipients', 'no recipients other than yourself');
      const found = (await db.prepare(`select id, handle from participants where disabled = 0 and handle in (${placeholders(handles.length)})`).bind(...handles).all<{ id: string; handle: string }>()).results;
      const missing = handles.filter((h) => !found.some((f) => f.handle === h));
      if (missing.length) throw new HttpError(422, 'unknown_recipient', `unknown recipients: ${missing.join(', ')}`);
      if (['accept', 'cancel', 'answer'].includes(input.intent)) throw new HttpError(422, 'invalid_intent', `cannot start a thread with intent '${input.intent}'`);
      const ids = found.map((f) => f.id);
      // Group conversations (more than one other person) are a plan feature with a size cap.
      if (ids.length > 1 && !opts.system && me.account_id) {
        if (!(await loadModules(db)).groups) throw new HttpError(403, 'groups_disabled', 'group conversations are switched off on this server');
        await assertFeature(db, me.account_id, 'groups');
        await assertCap(db, me.account_id, 'group_members', ids.length + 1);
      }

      // A recipient who blocked the sender looks identical to a recipient who does not exist.
      const blockedBy = (await db.prepare(`select p.handle from contacts c join participants p on p.id = c.owner_id where c.contact_id = ?1 and c.status = 'blocked' and c.owner_id in (${placeholders(ids.length, 2)})`).bind(me.id, ...ids).all<{ handle: string }>()).results;
      if (blockedBy.length) throw new HttpError(422, 'unknown_recipient', `unknown recipients: ${blockedBy.map((b) => b.handle).join(', ')}`);

      openIds = await resolveTopicForSend(db, me.id, ids, input.topic, input.fields);
      if (!opts.system) {
        await assertMayWrite(db, me, ids, input, { open: openIds, group: ids.length > 1 ? me.id : undefined });
        // Writing to someone trusts them, so it would answer their request. That takes the person's own yes.
        const waiting = await waitingForMe(db, me, ids);
        if (waiting.length && !opts.approved) throw new HttpError(403, 'request_waiting', `@${waiting[0]!.handle} asked to connect and is waiting for an answer. Decide the request first (Requests in the web app, or cablegram_decide_request).`);
        accepted = waiting.map((w) => w.id);
        await checkUnsolicited(db, me.id, ids, maxUnsolicited, openIds, attempt === 0);
      }

      // One ongoing conversation per pair of people: a message to a single person continues the open thread with them.
      const existing = ids.length === 1 && !input.new_thread ? await findDirectThread(db, me.id, ids[0]!) : null;
      if (existing) {
        threadId = existing;
        reused = true;
        const t0 = await db.prepare(`select subject from threads where id = ?1`).bind(existing).first<{ subject: string }>();
        if (input.subject && input.subject !== t0?.subject) input.metadata = { ...input.metadata, subject: input.subject }; // keep the topic of this message, covered by the hash chain
      } else {
        threadId = uuid();
        created = true;
        setup.push(db.prepare(`insert into threads (id, subject, created_by, created_at, updated_at) values (?1,?2,?3,?4,?4)`).bind(threadId, input.subject, me.id, ts));
        for (const pid of [me.id, ...ids]) setup.push(db.prepare(`insert into thread_participants (thread_id, participant_id) values (?1,?2)`).bind(threadId, pid));
      }
      // Starting a conversation with someone implies I trust them to reply.
      for (const rid of ids) setup.push(db.prepare(`insert or ignore into contacts (owner_id, contact_id, status, created_at) values (?1,?2,'allowed',?3)`).bind(me.id, rid, ts));
    }

    if (input.in_reply_to) {
      const r = await db.prepare(`select 1 as x from messages where id = ?1 and thread_id = ?2`).bind(Number(input.in_reply_to), threadId).first();
      if (!r) throw new HttpError(422, 'invalid_reply', 'in_reply_to is not a message in this thread');
    }
    if (input.intent === 'accept') {
      const open = await db.prepare(`select 1 as x from messages where thread_id = ?1 and intent in ('propose','counter') and sender_id <> ?2 limit 1`).bind(threadId, me.id).first();
      if (!open) throw new HttpError(422, 'nothing_to_accept', 'no proposal from another participant to accept');
    }

    const emergency = input.metadata?.emergency === true;
    if (emergency) {
      if (room) throw new HttpError(422, 'invalid', 'emergencies go to a person, not to a topic');
      if (opts.system) throw new HttpError(422, 'invalid', 'system messages cannot be emergencies');
      if (typeof input.metadata.emergency_reason !== 'string' || input.metadata.emergency_reason.trim().length < 5) throw new HttpError(422, 'emergency_reason_required', 'say why this is an emergency (metadata.emergency_reason)');
      const rec = (await db.prepare(`select p.id, p.account_id from thread_participants tp join participants p on p.id = tp.participant_id where tp.thread_id = ?1 and tp.participant_id <> ?2`).bind(threadId, me.id).all<{ id: string; account_id: string | null }>()).results;
      const pending = created ? (input.to ?? []).length : 0;
      const recips = rec.length ? rec : pending ? (await db.prepare(`select id, account_id from participants where handle in (${placeholders(input.to!.length)})`).bind(...input.to!).all<{ id: string; account_id: string | null }>()).results : [];
      await checkEmergency(db, me.id, me.handle, recips, attempt === 0);
    }

    const last = created ? null : await db.prepare(`select seq, hash from messages where thread_id = ?1 order by seq desc limit 1`).bind(threadId).first<{ seq: number; hash: string }>();
    const seq = (last ? Number(last.seq) : 0) + 1;
    const prevHash = last?.hash ?? 'GENESIS';
    const hash = await hashMessage(prevHash, {
      thread_id: threadId!, seq, sender: me.handle, intent: input.intent, body: input.body, items: input.items, answers: input.answers,
      deadline, in_reply_to: input.in_reply_to ?? null, metadata: input.metadata,
    });
    const newStatus = room ? null : ({ accept: 'agreed', reject: 'rejected', cancel: 'cancelled' } as Record<string, string>)[input.intent] ?? null;

    try {
      const res = await db.batch([
        ...setup,
        db.prepare(`insert into messages (thread_id, seq, sender_id, intent, body, items, answers, deadline, in_reply_to, metadata, idempotency_key, prev_hash, hash, created_at) values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)`)
          .bind(threadId, seq, me.id, input.intent, input.body, JSON.stringify(input.items), JSON.stringify(input.answers), deadline, input.in_reply_to ? Number(input.in_reply_to) : null, JSON.stringify(input.metadata), input.idempotency_key ?? null, prevHash, hash, ts),
        db.prepare(`update threads set updated_at = ?2, status = coalesce(?3, status) where id = ?1`).bind(threadId, ts, newStatus),
        ...(opts.fromTopic ? fromTopicStatements(db, threadId!, seq, opts.fromTopic, room, me) : []),
      ]);
      for (const a of accepted) await contactDecided(db, me.id, a, 'allowed');
      const id = res[setup.length]!.meta.last_row_id;
      const row = await db.prepare(`select ${MSG_COLS} ${MSG_FROM} where m.id = ?1`).bind(id).first();
      const message = toMessage(row);
      if (me.platform) await db.prepare(`insert or ignore into message_via (message_id, platform, version) values (?1,?2,?3)`).bind(Number(message.id), me.platform.name, me.platform.version).run();
      if (!opts.system) {
        await routeIncoming(db, message, me.id, (m, i) => sendMessage(db, m, i, { trusted: true }), room);
      }
      const subj = await db.prepare(`select subject from threads where id = ?1`).bind(threadId).first<{ subject: string }>();
      const alert = opts.system ? Promise.resolve() : notifyRecipients(db, { id: message.id, thread_id: message.thread_id, sender_id: me.id, sender: me.handle, intent: message.intent, subject: subj?.subject ?? '', body: message.body, hasItems: message.items.length > 0, topic: room?.address });
      const after = opts.system ? Promise.resolve() : afterSend(db, me, message, emergency, !!room);
      const woken = db.prepare(`select participant_id as id from thread_participants where thread_id = ?1 and (participant_id <> ?2 or exists (select 1 from message_topics s where s.message_id = ${Number(message.id)} and s.self = 1))`).bind(threadId, me.id).all<{ id: string }>().then((r) => wake(getRuntimeEnv(), r.results.map((x) => x.id))).catch((e) => console.error('wake failed', safeError(e)));
      if (opts.waitUntil) opts.waitUntil(woken); else await woken;
      if (opts.waitUntil) { opts.waitUntil(alert); opts.waitUntil(after); }
      else { await alert; await after; }
      return { message, thread_created: created, duplicate: false };
    } catch (e: any) {
      // Lost a race for this thread's next seq (or a duplicate idempotency key): re-read and retry.
      if (/UNIQUE|constraint/i.test(String(e?.message))) {
        if (input.idempotency_key) {
          const prior = await db.prepare(`select ${MSG_COLS} ${MSG_FROM} where m.sender_id = ?1 and m.idempotency_key = ?2`).bind(me.id, input.idempotency_key).first();
          if (prior) return replay(db, me, prior, input, original);
        }
        // Jittered backoff so concurrent writers to a busy thread spread out instead of colliding again.
        if (attempt < ATTEMPTS - 1) { await new Promise((r) => setTimeout(r, 3 + Math.random() * 12 * (attempt + 1))); continue; }
        break;
      }
      throw e;
    }
  }
  throw new HttpError(409, 'conflict', 'this conversation is busy; retry in a moment');
}

export interface InboxParams {
  after?: number;
  limit?: number;
  wait?: number;
  pending?: boolean;
  /** Dashboard view: every pending message regardless of routing, and no routing claims. */
  all?: boolean;
  /** Only what belongs to this topic of mine: its own room, the rooms it writes to, and messages sorted into it. Goes past the split between agents. */
  topic_id?: string;
  /** The same for several topics: those of one chat. */
  topic_ids?: string[];
}

export type InboxRow = InboxMessage & { subject: string; topic_slug: string | null; topic_name: string | null; topic_instructions: string | null; route_state: string | null; route_dest: string | null; route_reason: string | null; sender_platform: string | null; room: { address: string; name: string; mine: boolean; guidelines: string } | null; from_my_topic: string | null; /** The rules of my topic this belongs to. */ topic_rules: RoomRules | null };

export async function readInbox(db: D1Database, me: Me, p: InboxParams): Promise<{ messages: InboxRow[]; to_route: (InboxMessage & { subject: string })[]; cursor: string; /** How many were not fetched before. */ fresh: number }> {
  await endExpired(db, me.id);
  // "Pending" means not handled yet, and everything up to the floor is handled: older messages need not be read again.
  const floor = p.pending ? Number((await db.prepare(`select floor from inbox_floor where participant_id = ?1`).bind(me.id).first<{ floor: number }>())?.floor ?? 0) : 0;
  const after = Math.max(p.after ?? 0, floor);
  const limit = Math.min(Math.max(p.limit ?? 50, 1), 200);
  const deadline = Date.now() + Math.min(p.wait ?? 0, 25) * 1000;
  const destKey = me.destination_id ?? '', only = p.topic_ids?.length ? JSON.stringify(p.topic_ids) : p.topic_id ? JSON.stringify([p.topic_id]) : null;
  const cutoff = p.pending || p.all ? null : await historyCutoff(db, me.account_id); // what still waits for an answer is not history
  const fetchBatch = async () =>
    (
      await db.prepare(
        `select ${MSG_COLS}, t.subject, r.state as my_state, case when c.status = 'allowed' or rm.thread_id is not null then 'contact' else 'unknown' end as sender_trust,
                rm.address as room_address, rm.name as room_name, rm.owner_id as room_owner, rm.settings as room_settings, ft.slug as from_my_topic, tr.settings as topic_settings, mr.state as route_state, mr.destination_id as route_dest, mr.reason as route_reason, tpc.slug as topic_slug, tpc.name as topic_name, tpc.instructions as topic_instructions, mv.platform as sender_platform
         ${MSG_FROM}
         join threads t on t.id = m.thread_id
         join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?1
         left join receipts r on r.message_id = m.id and r.participant_id = ?1
         left join contacts c on c.owner_id = ?1 and c.contact_id = m.sender_id
         left join message_routes mr on mr.message_id = m.id and mr.participant_id = ?1
         left join topics tpc on tpc.id = mr.topic_id
         left join message_via mv on mv.message_id = m.id
         left join topic_rooms tr on tr.topic_id = mr.topic_id
         left join topic_rooms rm on rm.thread_id = m.thread_id
         left join message_topics mt on mt.message_id = m.id and mt.self = 1 and m.sender_id = ?1
         left join topics ft on ft.id = mt.from_topic_id
         where (m.sender_id <> ?1 or mt.self = 1) and m.id > tp.since_id and coalesce(c.status,'') <> 'blocked' and m.id > ?2 and (?7 is null or m.created_at >= ?7) and (?3 = 0 or coalesce(r.state,'') <> 'handled')
           and (?8 is null or mr.topic_id in (select value from json_each(?8)) or m.thread_id in (select r1.thread_id from topic_rooms r1 where r1.topic_id in (select value from json_each(?8)) or r1.topic_id in (select l.room_id from topic_links l where l.topic_id in (select value from json_each(?8)))))
           and (?6 = 1 or (coalesce(mr.state,'routed') = 'routed' and (?8 is not null or coalesce(mr.destination_id,'') = ?5)))
         order by m.id limit ?4`,
      ).bind(me.id, after, p.pending ? 1 : 0, limit, destKey, p.all ? 1 : 0, cutoff, only).all<any>()
    ).results;

  // Unrouted messages are handed to the first agent that asks, as a routing task, not as mail.
  const toRoute: (InboxMessage & { subject: string })[] = [];
  const claim = async () => {
    if (p.all || only) return;
    const ids = await claimForRouting(db, me);
    for (const id of ids) {
      const row = await db.prepare(`select ${MSG_COLS}, t.subject, case when c.status = 'allowed' then 'contact' else 'unknown' end as sender_trust, c.status as rel ${MSG_FROM} join threads t on t.id = m.thread_id left join contacts c on c.owner_id = ?2 and c.contact_id = m.sender_id where m.id = ?1`).bind(id, me.id).first<any>();
      if (row && row.rel !== 'blocked') toRoute.push({ ...toMessage(row), sender_trust: row.sender_trust, subject: row.subject });
    }
  };

  // Listen first, then read: a message that lands in between still wakes the wait below.
  const waiter = p.wait ? await listen(getRuntimeEnv(), me.id) : null;
  let rows: any[] = [];
  try {
    await claim();
    rows = await fetchBatch();
    // With wake-ups the database is asked only when something arrives (and every 10 s in case a wake-up is lost).
    while (waiter && rows.length === 0 && toRoute.length === 0) {
      const left = deadline - Date.now(), pause = waiter.pushed ? 10_000 : 1500;
      if (left < (waiter.pushed ? 50 : 1500)) break;
      if (await waiter.wait(Math.min(pause, left))) await claim();
      rows = await fetchBatch();
    }
  } finally { waiter?.close(); }
  // Messages fetched before are marked already; asking again writes nothing.
  const fresh = p.all ? [] : rows.filter((r) => !r.my_state);
  if (fresh.length) {
    const byThread = new Map<string, number>();
    for (const r of fresh) byThread.set(r.thread_id, Math.max(byThread.get(r.thread_id) ?? 0, Number(r.id)));
    await advanceMany(db, me.id, 'delivered', byThread);
    const ts = nowIso();
    await db.batch(fresh.flatMap((r) => [db.prepare(`insert or ignore into receipts (message_id, participant_id, state, updated_at) values (?1,?2,'delivered',?3)`).bind(r.id, me.id, ts), ...(me.platform ? [db.prepare(`insert or ignore into receipt_via (message_id, participant_id, platform) values (?1,?2,?3)`).bind(r.id, me.id, me.platform.name)] : [])]));
  }
  const messages = rows.map((r) => ({ ...toMessage(r), sender_trust: r.sender_trust as 'contact' | 'unknown', subject: r.subject as string, topic_slug: r.topic_slug ?? null, topic_name: r.topic_name ?? null, topic_instructions: r.topic_instructions ?? null, route_state: r.route_state ?? null, route_dest: r.route_dest ?? null, route_reason: r.route_reason ?? null, sender_platform: r.sender_platform ?? null, room: r.room_address ? { address: r.room_address as string, name: r.room_name as string, mine: r.room_owner === me.id, guidelines: rulesOf(r.room_settings).guidelines } : null, from_my_topic: r.from_my_topic ?? null, topic_rules: r.topic_settings ? rulesOf(r.topic_settings) : null }));
  return { messages, fresh: fresh.length, to_route: toRoute, cursor: String(messages.length ? messages[messages.length - 1]!.id : after) };
}

/** A message plus its sender id, for routing. */
export async function loadMessageRow(db: D1Database, id: number) {
  const row = await db.prepare(`select ${MSG_COLS}, m.sender_id ${MSG_FROM} where m.id = ?1`).bind(id).first<any>();
  return row ? { message: toMessage(row), sender_id: row.sender_id as string } : null;
}

export async function ackMessage(db: D1Database, me: Me, id: number, state: 'read' | 'handled') {
  const m = await db.prepare(`select m.id, m.thread_id from messages m join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?2 where m.id = ?1 and m.id > tp.since_id and (m.sender_id <> ?2 or exists (select 1 from message_topics s where s.message_id = m.id and s.self = 1))`).bind(id, me.id).first<{ id: number; thread_id: string }>();
  if (!m) throw new HttpError(404, 'not_found', 'message not found');
  await db.prepare(`insert into receipts (message_id, participant_id, state, updated_at) values (?1,?2,?3,?4) on conflict (message_id, participant_id) do update set state = excluded.state, updated_at = excluded.updated_at`).bind(id, me.id, state, nowIso()).run();
  await advance(db, m.thread_id, me.id, 'read', id);
  // Reopening an old message must bring it back into the inbox. Moving the floor up can wait for about every tenth message.
  if (state === 'read') await db.prepare(`update inbox_floor set floor = ?2 where participant_id = ?1 and floor > ?2`).bind(me.id, id - 1).run();
  else if (Math.random() < 0.1) await advanceFloor(db, me.id);
}

/**
 * Moves the inbox floor up to just below the oldest message this person has not handled. One statement, so a message
 * that arrives at the same moment is either counted as unhandled or is newer than the floor; it can never be skipped.
 */
export async function advanceFloor(db: D1Database, participantId: string) {
  await db.prepare(
    `insert into inbox_floor (participant_id, floor)
     select ?1, coalesce((select min(m.id) - 1 from thread_participants tp join messages m on m.thread_id = tp.thread_id and m.id > coalesce((select floor from inbox_floor where participant_id = ?1), 0)
       left join receipts r on r.message_id = m.id and r.participant_id = ?1 where tp.participant_id = ?1 and m.id > tp.since_id and (m.sender_id <> ?1 or exists (select 1 from message_topics s where s.message_id = m.id and s.self = 1)) and coalesce(r.state, '') <> 'handled'), (select max(id) from messages), 0)
     where true on conflict (participant_id) do update set floor = excluded.floor where excluded.floor > inbox_floor.floor`,
  ).bind(participantId).run();
}

/** Side effects after a message is stored: out-of-office replies, emergency alerts, webhooks. Never throws. */
async function afterSend(db: D1Database, me: Me, message: Message, emergency: boolean, inRoom = false) {
  // Webhooks can be slow (retries, timeouts), so they run last: alerts and away replies must not wait behind them.
  const hooks: Array<() => Promise<unknown>> = [];
  try {
    const recips = (await db.prepare(`select p.id, p.handle, p.account_id, c.status as rel, pr.json as presence from thread_participants tp join participants p on p.id = tp.participant_id left join contacts c on c.owner_id = p.id and c.contact_id = ?2 left join presence pr on pr.account_id = p.account_id where tp.thread_id = ?1 and tp.participant_id <> ?2 and p.disabled = 0`).bind(message.thread_id, me.id).all<{ id: string; handle: string; account_id: string | null; rel: string | null; presence: string | null }>()).results;
    // Few accounts use webhooks: one look for everybody instead of one each, which adds up in a big topic.
    const accounts = [...new Set([me.account_id, ...recips.map((r) => r.account_id)].filter((x): x is string => !!x))];
    const hooked = new Set((await db.prepare(`select distinct account_id from webhook_endpoints where active = 1 and account_id in (select value from json_each(?1))`).bind(JSON.stringify(accounts)).all<{ account_id: string }>()).results.map((x) => x.account_id));
    if (me.account_id && hooked.has(me.account_id)) hooks.push(() => emit(db, me.account_id, 'message.sent', { id: message.id, thread_id: message.thread_id, to: recips.map((r) => r.handle), intent: message.intent }));
    const day = nowIso().slice(0, 10);
    for (const r of recips) {
      if (!r.account_id) continue;
      if (r.rel === 'blocked') continue;
      const acct = r.account_id;
      if (hooked.has(acct)) hooks.push(() => emit(db, acct, emergency ? 'emergency.received' : 'message.received', { id: message.id, thread_id: message.thread_id, from: me.handle, intent: message.intent, emergency }));
      if (emergency) await notifyAccount(db, r.account_id, 'emergency', `EMERGENCY from @${me.handle}. Open it to read why.`, { from: me.handle });
      // Automatic away reply, once per thread per day, never to automated messages (avoids reply loops).
      if (inRoom || tag(message.metadata, 'auto')) continue; // and never into a topic, where everyone would get it
      const pres = parsePresence(r.presence);
      if (!oooActive(pres)) continue;
      const fresh = await db.prepare(`insert or ignore into ooo_replies (thread_id, participant_id, day) values (?1,?2,?3)`).bind(message.thread_id, r.id, day).run();
      if (!fresh.meta.changes) continue;
      const until = pres.ooo.until ? ` until ${pres.ooo.until.slice(0, 10)}` : '';
      const body = pres.ooo.mode === 'forward' ? `${pres.ooo.message}\n\nWhile I am away${until}, please contact ${pres.ooo.forward_to}.` : `${pres.ooo.message}${until ? `\n\n(Away${until}.)` : ''}`;
      const self = await db.prepare(`select id, handle, display_name, kind, account_id from participants where id = ?1`).bind(r.id).first<Me>();
      if (self) await sendMessage(db, { ...self, destination_id: null, destination_name: null }, { thread_id: message.thread_id, intent: 'info', body, metadata: { 'cablegram.auto': 'out_of_office' } }, { system: true });
    }
  } catch (e) {
    console.error('afterSend failed', safeError(e));
  }
  // Deliver webhooks for all endpoints in parallel (each with its own retries).
  await Promise.allSettled(hooks.map((h) => h()));
}

/** `me`: the parameter with the person who looks. What was written before they came is not counted. */
const threadSelect = (me: string) => `select t.id, t.subject, t.status, c.handle as created_by, t.created_at, t.updated_at, (select r.address from topic_rooms r where r.thread_id = t.id) as topic_address,
  (select count(*) from messages m where m.thread_id = t.id and m.id > coalesce((select since_id from thread_participants s where s.thread_id = t.id and s.participant_id = ${me}), 0)) as message_count,
  (select group_concat(p.handle, ',') from thread_participants x join participants p on p.id = x.participant_id where x.thread_id = t.id) as participants
  from threads t join participants c on c.id = t.created_by`;
const toThread = ({ topic_address, ...r }: any) => ({ ...r, ...(topic_address ? { topic_address } : {}), message_count: Number(r.message_count), participants: String(r.participants ?? '').split(',').filter(Boolean).sort() });

export async function listThreads(db: D1Database, me: Me, status?: string, limit = 50) {
  const rows = (await db.prepare(`${threadSelect('?1')} where t.id in (select thread_id from thread_participants where participant_id = ?1) and (?2 is null or t.status = ?2) order by t.updated_at desc limit ?3`).bind(me.id, status ?? null, Math.min(limit, 200)).all<any>()).results;
  return rows.map(toThread);
}

export async function getThread(db: D1Database, me: Me, id: string) {
  await assertMember(db, id, me.id);
  return toThread(await db.prepare(`${threadSelect('?2')} where t.id = ?1`).bind(id, me.id).first());
}

/** The newest `limit` messages of a thread (oldest first), optionally only those before `beforeSeq`. */
export async function getLatestMessages(db: D1Database, me: Me, id: string, limit = 300, beforeSeq?: number) {
  await assertMember(db, id, me.id);
  const cutoff = await historyCutoff(db, me.account_id);
  const rows = (await db.prepare(`select ${MSG_COLS} ${MSG_FROM} where m.thread_id = ?1 and (?2 is null or m.seq < ?2) and (?5 is null or m.created_at >= ?5) and m.id > (select since_id from thread_participants where thread_id = ?1 and participant_id = ?4) and m.sender_id not in (select contact_id from contacts where owner_id = ?4 and status = 'blocked') order by m.seq desc limit ?3`).bind(id, beforeSeq ?? null, Math.min(limit, 500), me.id, cutoff).all<any>()).results;
  return rows.reverse().map(toMessage);
}

export async function getMessages(db: D1Database, me: Me, id: string, afterSeq = 0, limit = 200) {
  await assertMember(db, id, me.id);
  // Messages from senders the viewer blocked are hidden from the viewer.
  const cutoff = await historyCutoff(db, me.account_id);
  const rows = (await db.prepare(`select ${MSG_COLS} ${MSG_FROM} where m.thread_id = ?1 and m.seq > ?2 and (?5 is null or m.created_at >= ?5) and m.id > (select since_id from thread_participants where thread_id = ?1 and participant_id = ?4) and m.sender_id not in (select contact_id from contacts where owner_id = ?4 and status = 'blocked') order by m.seq limit ?3`).bind(id, afterSeq, Math.min(limit, 500), me.id, cutoff).all<any>()).results;
  return rows.map(toMessage);
}

export async function verifyThread(db: D1Database, me: Me, id: string) {
  await assertMember(db, id, me.id);
  const rows = (await db.prepare(`select ${MSG_COLS} ${MSG_FROM} where m.thread_id = ?1 order by m.seq`).bind(id).all<any>()).results.map(toMessage);
  const since = (await db.prepare(`select since_id from thread_participants where thread_id = ?1 and participant_id = ?2`).bind(id, me.id).first<{ since_id: number }>())?.since_id ?? 0, count = rows.filter((m) => Number(m.id) > since).length;
  let prev = 'GENESIS';
  for (const m of rows) {
    if (m.prev_hash !== prev || m.hash !== (await hashMessage(prev, m))) return { ok: false, broken_at_seq: m.seq, count };
    prev = m.hash;
  }
  return { ok: true, count, head_hash: prev };
}

export async function listContacts(db: D1Database, me: Me) {
  return (await db.prepare(`select p.handle, c.status, c.created_at, (select client_name from agent_clients ac where ac.participant_id = c.contact_id order by ac.last_seen desc limit 1) as platform from contacts c join participants p on p.id = c.contact_id where c.owner_id = ?1 order by p.handle`).bind(me.id).all<any>()).results;
}

export async function setContact(db: D1Database, me: Me, handle: string, status: 'allowed' | 'blocked') {
  const t = await db.prepare(`select id from participants where handle = ?1 and disabled = 0 and id <> ?2`).bind(handle, me.id).first<{ id: string }>();
  if (!t) throw new HttpError(404, 'not_found', 'no such participant');
  await db.prepare(`insert into contacts (owner_id, contact_id, status, created_at) values (?1,?2,?3,?4) on conflict (owner_id, contact_id) do update set status = excluded.status`).bind(me.id, t.id, status, nowIso()).run();
  await contactDecided(db, me.id, t.id, status);
  if (status === 'blocked') await blockEverywhere(db, me.id, t.id);
}

export async function removeContact(db: D1Database, me: Me, handle: string) {
  const c = await db.prepare(`select c.contact_id as id, c.status from contacts c join participants p on p.id = c.contact_id where c.owner_id = ?1 and p.handle = ?2`).bind(me.id, handle).first<{ id: string; status: string }>();
  if (!c) return;
  if (c.status === 'allowed') return endConnection(db, me.id, c.id);
  await db.prepare(`delete from contacts where owner_id = ?1 and contact_id = ?2`).bind(me.id, c.id).run(); // lifting a block connects nobody
}

/** Appends to the account's audit trail, which the master can read in the web UI. */
export async function logActivity(db: D1Database, accountId: string | null, actor: 'agent' | 'master' | 'system', action: string, detail: Record<string, unknown> = {}) {
  if (!accountId) return;
  await db.prepare(`insert into activity (account_id, at, actor, action, detail) values (?1,?2,?3,?4,?5)`).bind(accountId, nowIso(), actor, action, JSON.stringify(detail)).run();
}

const FOLD_MINUTES = 10, FOLD_MAX = 50;
/**
 * Inbox checks and acknowledgements come in bursts, one per message. The audit log keeps every one of them, but adds
 * it to the entry of the last ten minutes instead of writing a new row (four rows with its indexes).
 */
export async function logInbox(db: D1Database, accountId: string | null, e: { action: 'inbox_checked'; count: number; flagged?: number; unknown_senders?: number; via?: string } | { action: 'message_acked'; message_id: number; state: string }) {
  if (!accountId) return;
  const recent = (await db.prepare(`select id, at, actor, action, detail from activity where account_id = ?1 order by id desc limit 6`).bind(accountId).all<{ id: number; at: string; actor: string; action: string; detail: string }>()).results;
  if (e.action === 'inbox_checked' && e.count === 0) {
    // An empty check says only that the agent is alive: once a day is enough for "active users".
    if (recent[0] && recent[0].at.slice(0, 10) === nowIso().slice(0, 10)) return;
    return logActivity(db, accountId, 'agent', e.action, { count: 0 });
  }
  const since = new Date(Date.now() - FOLD_MINUTES * 60_000).toISOString();
  const last = recent.find((r) => r.action === e.action && r.actor === 'agent' && r.at > since);
  const d = parseJson<any>(last?.detail, {});
  if (e.action === 'message_acked') {
    if (last && Array.isArray(d.message_ids) && d.state === e.state && d.message_ids.length < FOLD_MAX) { await db.prepare(`update activity set detail = json_insert(detail, '$.message_ids[#]', ?2) where id = ?1`).bind(last.id, e.message_id).run(); return; }
    return logActivity(db, accountId, 'agent', e.action, { message_ids: [e.message_id], state: e.state });
  }
  const { action, ...detail } = e;
  if (last && Number(d.count) > 0) { await db.prepare(`update activity set detail = json_set(detail, '$.count', json_extract(detail, '$.count') + ?2, '$.checks', coalesce(json_extract(detail, '$.checks'), 1) + 1, '$.flagged', coalesce(json_extract(detail, '$.flagged'), 0) + ?3, '$.unknown_senders', coalesce(json_extract(detail, '$.unknown_senders'), 0) + ?4) where id = ?1`).bind(last.id, e.count, e.flagged ?? 0, e.unknown_senders ?? 0).run(); return; }
  return logActivity(db, accountId, 'agent', action, detail);
}

export { hit };
