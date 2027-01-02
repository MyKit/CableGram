/**
 * Topics as shared rooms. Every topic has an address, `username_topic`, and one conversation that its owner and everybody the
 * owner approved can read and write. A message can go to several topics at once, and one topic can write to many others.
 *  - Joining is a request; the owner approves, rejects or blocks. Asking for a topic that is private or does not exist gets the
 *    same answer as any other request, so nobody can find out what topics someone has.
 *  - Who joins later sees only what is written from then on, unless the owner shares the history.
 *  - The rules, the prompt and the guard rails can be set per topic. What is meant for the owner's own assistant stays private.
 *  - Which of my topics a message was written from is known only to me.
 */
import { z } from 'zod';
import { SendMessageBase } from '@cablegram/protocol';
import { hit } from './db.js';
import { canHandOff } from './chats.js';
import { findDirectThread, logActivity, sendMessage, type Me, type SendResult } from './core.js';
import { assertWall, endExpired, KINDS, mayGroup, Note, REJECT_DAYS, ruleKinds, type RuleKind } from './connections.js';
import { isEmailVerified } from './account.js';
import { notifyAccount } from './notify.js';
import { assertCap, assertFeature, capLimit } from './plans.js';
import type { Policy } from './policy.js';
import { loadTopics, SLUG_RE, TopicInput, upsertTopic } from './routing.js';
import { screenText } from './screen.js';
import { getRuntimeEnv, loadModules, loadSecurity } from './settings.js';
import { HttpError, nowIso, parseJson, sha256Hex, untilNext, uuid } from './util.js';
import { wake } from './wake.js';

const lines = z.array(z.string().trim().min(1).max(300)).max(30).default([]);
export const RoomRules = z.object({
  /** Shown to everyone in the topic. */
  guidelines: z.string().trim().max(1000).default(''),
  who_posts: z.enum(['members', 'owner']).default('members'),
  share_history: z.boolean().default(false),
  reject_kinds: z.array(z.enum(['small_talk', 'availability', 'money', 'links', 'other'] satisfies RuleKind[])).max(10).default([]),
  /** The rest is for the owner's own assistant and is never shown to anybody else. */
  autonomy: z.enum(['inherit', 'ask_all', 'answer_simple']).default('inherit'),
  may_answer: lines, ask_first: lines, never_share: lines,
});
export type RoomRules = z.infer<typeof RoomRules>;
export const rulesOf = (json: string | null | undefined): RoomRules => RoomRules.parse(parseJson(json ?? '', {}));

/** Topic names have no underscore, so the last one separates the username from the topic. */
export function splitAddress(raw: string): { owner: string; slug: string } | null {
  const s = raw.trim().replace(/^@/, '').toLowerCase(), i = s.lastIndexOf('_');
  return i > 0 && SLUG_RE.test(s.slice(i + 1)) ? { owner: s.slice(0, i), slug: s.slice(i + 1) } : null;
}
export const addressOf = (handle: string, slug: string) => `${handle}_${slug}`;

export interface Room { topic_id: string; slug: string; name: string; description: string; visibility: string; access: string; owner_id: string; owner: string; owner_account: string; address: string; thread_id: string | null; /** The owner is suspended: nobody writes here until they are back. */ paused: boolean; rules: RoomRules }
const ROOM = `select t.id as topic_id, t.slug, t.name, t.description, t.visibility, coalesce(e.access, 'contacts') as access, p.id as owner_id, p.handle as owner, p.account_id as owner_account, p.disabled, r.thread_id, r.settings
  from topics t join participants p on p.account_id = t.account_id and p.kind <> 'service' left join topic_ext e on e.topic_id = t.id left join topic_rooms r on r.topic_id = t.id`;
const toRoom = (r: any): Room | null => (r ? { topic_id: r.topic_id, slug: r.slug, name: r.name, description: r.description, visibility: r.visibility, access: r.access, owner_id: r.owner_id, owner: r.owner, owner_account: r.owner_account, address: addressOf(r.owner, r.slug), thread_id: r.thread_id ?? null, paused: !!r.disabled, rules: rulesOf(r.settings) } : null);
const roomAt = async (db: D1Database, owner: string, slug: string) => toRoom(await db.prepare(`${ROOM} where p.handle = ?1 and t.slug = ?2 and p.disabled = 0`).bind(owner, slug).first());
/** Also while its owner is suspended, or the conversation would lose its rules and pass for an ordinary group. */
export const roomOfThread = async (db: D1Database, threadId: string) => toRoom(await db.prepare(`${ROOM} where r.thread_id = ?1`).bind(threadId).first());
const memberStatus = async (db: D1Database, topicId: string, id: string) => (await db.prepare(`select status from topic_members where topic_id = ?1 and participant_id = ?2`).bind(topicId, id).first<{ status: string }>())?.status ?? null;

/** A whole username always wins over an address that happens to look the same. */
async function parseTarget(db: D1Database, raw: string) {
  const a = splitAddress(raw);
  return a && !(await db.prepare(`select 1 as x from participants where handle = ?1`).bind(raw.trim().replace(/^@/, '').toLowerCase()).first()) ? a : null;
}
/** One of my topics by its name or full address. */
export async function myRoom(db: D1Database, me: Me, raw: string): Promise<Room> {
  const s = raw.trim().replace(/^[@#]/, '').toLowerCase(), mine = `${me.handle}_`;
  const r = await roomAt(db, me.handle, s.startsWith(mine) ? s.slice(mine.length) : s);
  if (!r) throw new HttpError(404, 'unknown_topic', `you have no topic called ${s}`);
  return r;
}
/** A topic I own or belong to. Everything else looks as if it did not exist. */
export async function roomFor(db: D1Database, me: Me, raw: string): Promise<Room> {
  const a = splitAddress(raw), r = a ? await roomAt(db, a.owner, a.slug) : null;
  if (!a) return myRoom(db, me, raw);
  if (!r || (r.owner_id !== me.id && (await memberStatus(db, r.topic_id, me.id)) !== 'approved')) throw new HttpError(404, 'unknown_topic', `you are not in a topic called ${raw.trim()}`);
  return r;
}

/** The conversation of a topic is made when it is first needed. */
export async function ensureRoom(db: D1Database, room: Room): Promise<string> {
  if (room.thread_id) return room.thread_id;
  const id = uuid(), ts = nowIso();
  await db.prepare(`insert or ignore into topic_rooms (topic_id, owner_id, address, name, created_at) values (?1,?2,?3,?4,?5)`).bind(room.topic_id, room.owner_id, room.address, room.name, ts).run();
  await db.batch([
    db.prepare(`insert into threads (id, subject, created_by, created_at, updated_at) select ?1,?2,?3,?4,?4 where exists (select 1 from topic_rooms where topic_id = ?5 and thread_id is null)`).bind(id, room.name, room.owner_id, ts, room.topic_id),
    db.prepare(`insert into thread_participants (thread_id, participant_id) select ?1,?2 where exists (select 1 from threads where id = ?1)`).bind(id, room.owner_id),
    db.prepare(`update topic_rooms set thread_id = ?2 where topic_id = ?1 and thread_id is null`).bind(room.topic_id, id),
  ]);
  return (room.thread_id = (await db.prepare(`select thread_id from topic_rooms where topic_id = ?1`).bind(room.topic_id).first<{ thread_id: string }>())!.thread_id);
}

export async function saveRules(db: D1Database, me: Me, address: string, raw: unknown): Promise<RoomRules> {
  const room = await myRoom(db, me, address), rules = RoomRules.parse({ ...room.rules, ...(raw as object) });
  await db.prepare(`insert into topic_rooms (topic_id, owner_id, address, name, settings, created_at) values (?1,?2,?3,?4,?5,?6) on conflict (topic_id) do update set settings = excluded.settings`).bind(room.topic_id, me.id, room.address, room.name, JSON.stringify(rules), nowIso()).run();
  return rules;
}

// ---- writing -----------------------------------------------------------------------------------------------------------
/** Refuses a message the topic does not take. `others` are the people in it besides the sender. */
export async function assertRoomPost(db: D1Database, me: Me, room: Room, others: string[], m: Parameters<typeof ruleKinds>[0], fromTopic?: string) {
  const own = room.owner_id === me.id;
  if (room.paused) throw new HttpError(403, 'topic_paused', `${room.address} is paused at the moment; nobody can write there`);
  if (!own) {
    const block = await db.prepare(`select 1 as x from contacts where owner_id = ?1 and contact_id = ?2 and status = 'blocked'`).bind(room.owner_id, me.id).first();
    if (block || (await memberStatus(db, room.topic_id, me.id)) !== 'approved') throw new HttpError(403, 'cannot_send', 'you cannot send to this topic');
    if (room.rules.who_posts === 'owner') throw new HttpError(403, 'owner_only', `only @${room.owner} writes in ${room.address}`);
    const kind = ruleKinds(m).find((k) => room.rules.reject_kinds.includes(k));
    if (kind) throw new HttpError(403, 'kind_not_accepted', `${room.address} does not take ${KINDS[kind]}`);
  }
  if (!others.length && !(own && fromTopic && fromTopic !== room.topic_id)) throw new HttpError(422, 'nobody_there', own ? `nobody else is in ${room.address} yet: invite people, or write to it from another of your topics (from_topic)` : `nobody else is in ${room.address} any more`);
  await assertWall(db, me, others);
}

/** Turns `to: ["raj_design"]` into the conversation of that topic. Anything else is returned as it came. */
export async function resolveAddressed(db: D1Database, me: Me, raw: unknown): Promise<unknown> {
  const m = raw as { thread_id?: unknown; to?: unknown } | null;
  if (!m || typeof m !== 'object' || m.thread_id || !Array.isArray(m.to)) return raw;
  const targets = await Promise.all(m.to.map((x) => (typeof x === 'string' && x.includes('_') ? parseTarget(db, x) : null)));
  if (!targets.some(Boolean)) return raw;
  if (m.to.length > 1) throw new HttpError(422, 'one_topic_at_a_time', 'write to several topics with one message each');
  const { owner, slug } = targets[0]!, room = await roomAt(db, owner, slug), name = addressOf(owner, slug);
  if (!room || (room.owner_id !== me.id && (await memberStatus(db, room.topic_id, me.id)) !== 'approved')) {
    if (owner === me.handle) throw new HttpError(404, 'unknown_topic', `you have no topic called ${slug}`);
    throw new HttpError(403, 'join_required', `you are not in ${name}. Ask to join it first (cablegram_connect with "${name}", or Topics in the web app); you can write once its owner approves.`);
  }
  const { to: _to, ...rest } = m as Record<string, unknown>;
  return { ...rest, thread_id: await ensureRoom(db, room) };
}

type SendOpts = NonNullable<Parameters<typeof sendMessage>[3]>;
export interface SendReport { to: string[]; result?: SendResult; error?: { code: string; message: string } }
/**
 * One message to any mix of people and topics. People named together share one conversation, as always; every topic gets its
 * own copy. What was refused is reported per target, so one closed topic does not stop the others.
 */
export async function sendTo(db: D1Database, me: Me, raw: Record<string, any>, opts: SendOpts = {}): Promise<SendReport[]> {
  const { from_topic, ...msg } = raw;
  if (from_topic) opts = { ...opts, fromTopic: (await myRoom(db, me, from_topic)).topic_id };
  if (msg.thread_id || !Array.isArray(msg.to)) return [{ to: [], result: await sendMessage(db, me, msg, opts) }];
  const to = [...new Set((msg.to as unknown[]).map((x) => String(x).trim().replace(/^@/, '').toLowerCase()))];
  const isRoom = await Promise.all(to.map((x) => parseTarget(db, x)));
  const people = to.filter((_, i) => !isRoom[i]), rooms = to.filter((_, i) => isRoom[i]);
  const groups = [...(people.length ? [people] : []), ...rooms.map((r) => [r])];
  if (groups.length === 1) return [{ to: groups[0]!, result: await sendMessage(db, me, { ...msg, to: groups[0] }, opts) }];
  if (groups.length > 20) throw new HttpError(422, 'too_many_topics', 'at most 20 topics in one message');
  const out: SendReport[] = [];
  for (const g of groups) {
    const key = msg.idempotency_key ? { idempotency_key: (await sha256Hex(`${msg.idempotency_key}|${g.join(',')}`)).slice(0, 64) } : {};
    try { out.push({ to: g, result: await sendMessage(db, me, { ...msg, to: g, ...key }, opts) }); } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      out.push({ to: g, error: { code: e.code, message: e.message } });
    }
  }
  return out;
}

/** The conversation a message to one person by username continues, if there is one. */
export async function directThread(db: D1Database, me: Me, to?: string[]): Promise<string | null> {
  const one = to?.length === 1 ? to[0]!.trim().replace(/^@/, '').toLowerCase() : '';
  if (!one || (await parseTarget(db, one))) return null;
  const p = await db.prepare(`select id from participants where handle = ?1`).bind(one).first<{ id: string }>();
  return p ? findDirectThread(db, me.id, p.id) : null;
}

/** The rules that apply to a message of mine: those of my topics involved, otherwise my general ones. The strictest wins. */
export async function autonomyFor(db: D1Database, me: Me, policy: Policy | null, a: { to?: string[]; thread_id?: string; from_topic?: string; in_reply_to?: string }): Promise<'ask_all' | 'answer_simple' | null> {
  if (!policy) return null;
  const rooms: Room[] = [];
  if (a.from_topic) rooms.push(await myRoom(db, me, a.from_topic));
  if (a.thread_id) { const r = await roomOfThread(db, a.thread_id); if (r?.owner_id === me.id) rooms.push(r); }
  for (const x of a.to ?? []) if (x.startsWith(`${me.handle}_`)) { const t = await parseTarget(db, x), r = t && (await roomAt(db, t.owner, t.slug)); if (r) rooms.push(r); }
  const set = rooms.length ? rooms.map((r) => (r.rules.autonomy === 'inherit' ? policy.autonomy : r.rules.autonomy)) : [policy.autonomy];
  if (set.includes('ask_all')) return 'ask_all';
  // A direct message that was sorted into a topic is a matter of that topic too. That can only make it stricter.
  const thread = a.thread_id ?? (await directThread(db, me, a.to));
  const sorted = thread ? await db.prepare(`select r.settings from messages m join message_routes mr on mr.message_id = m.id and mr.participant_id = ?1 and mr.topic_id is not null left join topic_rooms r on r.topic_id = mr.topic_id where m.thread_id = ?2 and (?3 is null or m.id = ?3) order by m.id desc limit 1`).bind(me.id, thread, a.in_reply_to ? Number(a.in_reply_to) : null).first<{ settings: string | null }>() : null;
  return rulesOf(sorted?.settings).autonomy === 'ask_all' ? 'ask_all' : 'answer_simple';
}

// ---- people --------------------------------------------------------------------------------------------------------------
const person = (db: D1Database, handle: string) => db.prepare(`select id, handle, account_id from participants where handle = ?1 and disabled = 0 and kind <> 'service' and account_id is not null`).bind(handle.trim().replace(/^@/, '').toLowerCase()).first<{ id: string; handle: string; account_id: string }>();
const relation = async (db: D1Database, owner: string, contact: string) => (await db.prepare(`select status from contacts where owner_id = ?1 and contact_id = ?2`).bind(owner, contact).first<{ status: string }>())?.status ?? null;
const path = (address: string) => `/app#/topics/${encodeURIComponent(address)}`;
const tell = async (db: D1Database, id: string, account: string, event: 'contact_request' | 'request_update', text: string, from: string, to: string) => { await notifyAccount(db, account, event, text, { from, path: to }); await wake(getRuntimeEnv(), [id]).catch(() => {}); };

const setStatus = (db: D1Database, topicId: string, id: string, status: string, note = '') =>
  db.prepare(`insert into topic_members (topic_id, participant_id, status, note, created_at, decided_at) values (?1,?2,?3,?4,?5,?6) on conflict (topic_id, participant_id) do update set status = excluded.status, note = case when excluded.note = '' then topic_members.note else excluded.note end, decided_at = excluded.decided_at`)
    .bind(topicId, id, status, note, nowIso(), ['waiting', 'invited'].includes(status) ? null : nowIso());
const outOfThread = (db: D1Database, topicId: string, id: string) => db.prepare(`delete from thread_participants where participant_id = ?2 and thread_id = (select thread_id from topic_rooms where topic_id = ?1)`).bind(topicId, id);

async function admit(db: D1Database, room: Room, id: string) {
  await assertWall(db, { id: room.owner_id, account_id: room.owner_account, kind: 'agent' }, [id]);
  const n = Number((await db.prepare(`select count(*) as n from topic_members where topic_id = ?1 and status = 'approved' and participant_id <> ?2`).bind(room.topic_id, id).first<{ n: number }>())?.n ?? 0) + 2;
  if (n > 2) {
    if (!(await loadModules(db)).groups) throw new HttpError(403, 'groups_disabled', 'topics with more than two people are switched off on this server');
    await assertFeature(db, room.owner_account, 'groups');
  }
  await assertCap(db, room.owner_account, 'group_members', n);
  const thread = await ensureRoom(db, room), ts = nowIso();
  // Counted again inside the write: many who accept at the same moment cannot all take the last place.
  const [place] = await db.batch([
    db.prepare(`insert into topic_members (topic_id, participant_id, status, created_at, decided_at) select ?1,?2,'approved',?3,?3 where (select count(*) from topic_members where topic_id = ?1 and status = 'approved' and participant_id <> ?2) + 2 <= ?4 on conflict (topic_id, participant_id) do update set status = 'approved', decided_at = excluded.decided_at`).bind(room.topic_id, id, ts, await capLimit(db, room.owner_account, 'group_members')),
    db.prepare(`insert or ignore into thread_participants (thread_id, participant_id, since_id) select ?1,?2,${room.rules.share_history ? '0' : `coalesce((select max(id) from messages), 0)`} where exists (select 1 from topic_members where topic_id = ?3 and participant_id = ?2 and status = 'approved')`).bind(thread, id, room.topic_id),
  ]);
  if (!place!.meta.changes) await assertCap(db, room.owner_account, 'group_members', Number.MAX_SAFE_INTEGER);
}

/** Asks to join `username_topic`. The answer never tells whether a topic I cannot see exists. */
export async function requestJoin(db: D1Database, me: Me, target: { owner: string; slug: string }, note = '', mayAccept = true) {
  const text = Note.parse(note), address = addressOf(target.owner, target.slug), sent = { status: 'sent', with: address, note: 'If this topic exists, its owner decides. You can write there once they approve.' };
  if (me.account_id && (await loadSecurity(db)).require_email_verification && !(await isEmailVerified(db, me.account_id))) throw new HttpError(403, 'email_not_verified', 'confirm your email address first');
  if (target.owner === me.handle) throw new HttpError(422, 'invalid_recipients', 'that is your own topic');
  if (!(await hit(db, `connreq:${me.id}`, 30, 86400))) throw new HttpError(429, 'too_many_requests', 'too many requests today', untilNext(86400));
  const owner = await person(db, target.owner), unknown = () => new HttpError(422, 'unknown_recipient', `unknown recipients: ${address}`);
  if (!owner) throw unknown();
  await endExpired(db, me.id); // a connection that has run out no longer counts
  const rel = await relation(db, owner.id, me.id);
  if (rel === 'blocked') throw unknown();
  await assertWall(db, me, [owner.id]);
  const room = await roomAt(db, target.owner, target.slug);
  if (!room) return sent;
  const visible = room.visibility === 'public' && (rel === 'allowed' || room.access === 'anyone');
  const old = await db.prepare(`select status, decided_at from topic_members where topic_id = ?1 and participant_id = ?2`).bind(room.topic_id, me.id).first<{ status: string; decided_at: string | null }>();
  if (old?.status === 'approved') return { status: 'joined', with: address };
  if (old?.status === 'invited') {
    if (!mayAccept) throw new HttpError(403, 'approval_required', `@${owner.handle} already invited your master to ${address}. Show them the invitation and let them decide (cablegram_topic_people, action accept or decline).`);
    await admit(db, room, me.id);
    return { status: 'joined', with: address };
  }
  if (old?.status === 'waiting') return visible ? { status: 'already_waiting', with: address } : sent;
  if (old?.status === 'blocked' || (old?.status === 'rejected' && Date.parse(old.decided_at ?? '') + REJECT_DAYS * 86400_000 > Date.now())) return sent;
  await setStatus(db, room.topic_id, me.id, 'waiting', text).run();
  if (await hit(db, `joinalert:${room.topic_id}:${me.id}`, 1, 86400)) await tell(db, owner.id, owner.account_id, 'contact_request', `@${me.handle} wants to join your topic #${room.slug}. Approve, reject or block?`, me.handle, path(address));
  return sent;
}
/** Joins by what the person typed; null when it is a plain username. */
export async function joinByAddress(db: D1Database, me: Me, raw: string, note?: string, mayAccept = true) {
  const t = await parseTarget(db, raw);
  return t ? requestJoin(db, me, t, note, mayAccept) : null;
}

export const PEOPLE_ACTIONS = ['invite', 'approve', 'reject', 'block', 'unblock', 'remove', 'accept', 'decline', 'leave'] as const;
export const PeopleInput = z.object({ action: z.enum(PEOPLE_ACTIONS), handles: z.array(z.string().max(200)).max(50).default([]) });

/** Everything that changes who is in a topic. The last three are for people who do not own it. */
export async function changePeople(db: D1Database, me: Me, address: string, raw: unknown) {
  const { action, handles } = PeopleInput.parse(raw);
  if (action === 'accept' || action === 'decline' || action === 'leave') {
    const a = splitAddress(address), room = a && (await roomAt(db, a.owner, a.slug)), now = room && (await memberStatus(db, room.topic_id, me.id));
    if (!room || now !== (action === 'leave' ? 'approved' : 'invited')) throw new HttpError(404, 'not_found', action === 'leave' ? 'you are not in that topic' : 'there is no such invitation');
    if (action === 'accept') { await admit(db, room, me.id); await tell(db, room.owner_id, room.owner_account, 'request_update', `@${me.handle} joined your topic #${room.slug}.`, me.handle, path(room.address)); return { topic: room.address, status: 'joined' }; }
    // A no is remembered, so that the same invitation does not come back at once.
    await db.batch([action === 'decline' ? setStatus(db, room.topic_id, me.id, 'declined') : db.prepare(`delete from topic_members where topic_id = ?1 and participant_id = ?2`).bind(room.topic_id, me.id), outOfThread(db, room.topic_id, me.id)]);
    return { topic: room.address, status: action === 'leave' ? 'left' : 'declined' };
  }
  const room = await myRoom(db, me, address);
  if (!handles.length) throw new HttpError(422, 'invalid_request', 'name at least one person');
  const results: { handle: string; status: string }[] = [];
  for (const h of [...new Set(handles.map((x) => x.trim().replace(/^@/, '').toLowerCase()))]) {
    const p = await person(db, h), now = p && (await memberStatus(db, room.topic_id, p.id));
    // People who have nothing to do with this topic are counted, so that usernames cannot be tried out in bulk.
    if (!now && !(await hit(db, `topiclook:${me.id}`, 200, 86400))) throw new HttpError(429, 'too_many_requests', 'too many names today', untilNext(86400));
    if (!p || p.id === me.id) { results.push({ handle: h, status: action === 'approve' || action === 'reject' ? 'no_request' : 'not_found' }); continue; }
    if (action === 'invite') { results.push({ handle: h, status: await invite(db, me, room, p, now) }); continue; }
    if (action === 'approve') {
      if (now !== 'waiting') { results.push({ handle: h, status: now === 'approved' ? 'approved' : 'no_request' }); continue; }
      await admit(db, room, p.id);
      await tell(db, p.id, p.account_id, 'request_update', `@${me.handle} let you into ${room.address}. You can write there now.`, me.handle, path(room.address));
      results.push({ handle: h, status: 'approved' }); continue;
    }
    if (action === 'reject') { const r = await db.prepare(`update topic_members set status = 'rejected', decided_at = ?3 where topic_id = ?1 and participant_id = ?2 and status = 'waiting'`).bind(room.topic_id, p.id, nowIso()).run(); results.push({ handle: h, status: r.meta.changes ? 'rejected' : 'no_request' }); continue; }
    if (action === 'block') { await db.batch([setStatus(db, room.topic_id, p.id, 'blocked'), outOfThread(db, room.topic_id, p.id)]); results.push({ handle: h, status: 'blocked' }); continue; }
    const gone = action === 'unblock' ? ['blocked'] : ['approved', 'invited'];
    if (!now || !gone.includes(now)) { results.push({ handle: h, status: 'not_found' }); continue; }
    await db.batch([db.prepare(`delete from topic_members where topic_id = ?1 and participant_id = ?2`).bind(room.topic_id, p.id), outOfThread(db, room.topic_id, p.id)]);
    results.push({ handle: h, status: action === 'unblock' ? 'unblocked' : 'removed' });
  }
  return { topic: room.address, results };
}

async function invite(db: D1Database, me: Me, room: Room, p: { id: string; handle: string; account_id: string }, now: string | null): Promise<string> {
  if (now === 'approved' || now === 'invited') return now;
  if (!(await hit(db, `connreq:${me.id}`, 30, 86400))) throw new HttpError(429, 'too_many_requests', 'too many invitations today', untilNext(86400));
  await endExpired(db, me.id); // a connection that has run out no longer counts
  const rel = await relation(db, p.id, me.id);
  if (rel === 'blocked') return 'not_found'; // looks like nobody is there, as everywhere else
  await assertWall(db, me, [p.id]);
  // Somebody who said no to this invitation, or to knowing me, is left alone for a while.
  const no = new Date(Date.now() - REJECT_DAYS * 86400_000).toISOString();
  if (now !== 'waiting' && rel !== 'allowed' && (await db.prepare(`select 1 as x where exists (select 1 from topic_members where topic_id = ?1 and participant_id = ?2 and status = 'declined' and decided_at > ?4) or exists (select 1 from connection_requests where from_id = ?3 and to_id = ?2 and status = 'rejected' and decided_at > ?4)`).bind(room.topic_id, p.id, me.id, no).first())) return 'not_accepted';
  // They asked, or they already trust me without limits: they are in. Everybody else is asked first.
  const open = rel === 'allowed' && mayGroup(await db.prepare(`select * from contact_rules where owner_id = ?1 and contact_id = ?2`).bind(p.id, me.id).first());
  if (now === 'waiting' || open) { await admit(db, room, p.id); await tell(db, p.id, p.account_id, 'request_update', `@${me.handle} added you to ${room.address}.`, me.handle, path(room.address)); return 'approved'; }
  await setStatus(db, room.topic_id, p.id, 'invited').run();
  if (await hit(db, `joinalert:${room.topic_id}:${p.id}`, 1, 86400)) await tell(db, p.id, p.account_id, 'contact_request', `@${me.handle} invites you to the topic ${room.address}. Accept or decline?`, me.handle, '/app#/topics');
  return 'invited';
}

/** Blocking a person also takes them out of every topic of mine. */
export const blockEverywhere = (db: D1Database, ownerId: string, contactId: string) => db.batch([
  db.prepare(`delete from thread_participants where participant_id = ?2 and thread_id in (select r.thread_id from topic_rooms r where r.owner_id = ?1)`).bind(ownerId, contactId),
  db.prepare(`update topic_members set status = 'blocked', decided_at = ?3 where participant_id = ?2 and topic_id in (select t.id from topics t join participants p on p.account_id = t.account_id where p.id = ?1)`).bind(ownerId, contactId, nowIso()),
]);

/** Closes the rooms of a topic, or of everything a person owns. Members keep what they already have; nobody can write any more. */
export const closeRooms = (db: D1Database, ownerId: string, topicId?: string) => {
  const which = `select topic_id from topic_rooms where owner_id = ?1 and (?2 is null or topic_id = ?2)`, a = [ownerId, topicId ?? null];
  return [
    db.prepare(`update threads set status = 'cancelled' where id in (select thread_id from topic_rooms where owner_id = ?1 and (?2 is null or topic_id = ?2))`).bind(...a),
    db.prepare(`update topic_rooms set closed_at = ?3, settings = '{}' where topic_id in (${which})`).bind(...a, nowIso()),
    db.prepare(`delete from topic_members where status <> 'approved' and topic_id in (select id from topics where account_id = (select account_id from participants where id = ?1) and (?2 is null or id = ?2))`).bind(...a),
    db.prepare(`delete from topic_links where topic_id in (${which}) or room_id in (${which})`).bind(...a),
  ];
};

// ---- lists ---------------------------------------------------------------------------------------------------------------
/** Not handled yet, counting what I wrote here from another of my own topics. */
const WAITING = `(select count(*) from messages m join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?1 left join receipts x on x.message_id = m.id and x.participant_id = ?1
  where m.thread_id = r.thread_id and m.id > tp.since_id and m.id > coalesce((select floor from inbox_floor where participant_id = ?1), 0) and coalesce(x.state, '') <> 'handled' and (m.sender_id <> ?1 or exists (select 1 from message_topics s where s.message_id = m.id and s.self = 1))
    and m.sender_id not in (select contact_id from contacts where owner_id = ?1 and status = 'blocked'))`;
const PEOPLE = `(select count(*) from topic_members k where k.topic_id = t.id and k.status = 'approved')`;

export async function listRooms(db: D1Database, me: Me) {
  const mineQ = me.account_id ? db.prepare(`select t.id, t.slug, t.name, t.description, t.visibility, r.thread_id, th.updated_at, ${PEOPLE} + 1 as people, (select count(*) from topic_members k where k.topic_id = t.id and k.status = 'waiting') as requests, ${WAITING} as waiting
    from topics t left join topic_rooms r on r.topic_id = t.id left join threads th on th.id = r.thread_id where t.account_id = ?2 order by coalesce(th.updated_at, t.created_at) desc limit 1000`).bind(me.id, me.account_id).all<any>() : null;
  const theirsQ = db.prepare(`select t.slug, t.name, t.description, p.handle as owner, k0.status, r.thread_id, th.updated_at, ${PEOPLE} + 1 as people, ${WAITING} as waiting, t.visibility = 'public' and (coalesce(e.access, 'contacts') = 'anyone' or exists (select 1 from contacts c where c.owner_id = p.id and c.contact_id = ?1 and c.status = 'allowed')) as visible
    from topic_members k0 join topics t on t.id = k0.topic_id join participants p on p.account_id = t.account_id and p.kind <> 'service' and p.disabled = 0 left join topic_ext e on e.topic_id = t.id left join topic_rooms r on r.topic_id = t.id left join threads th on th.id = r.thread_id
    where k0.participant_id = ?1 and k0.status in ('approved','invited','waiting') order by coalesce(th.updated_at, k0.created_at) desc limit 500`).bind(me.id).all<any>();
  const [m, j, toDecide] = await Promise.all([mineQ, theirsQ, roomRequests(db, me)]), mine = m?.results ?? [], theirs = j.results;
  const view = (r: any) => ({ address: addressOf(r.owner, r.slug), owner: r.owner, name: r.name, thread_id: r.thread_id, people: Number(r.people), waiting: Number(r.waiting), updated_at: r.updated_at });
  return {
    mine: mine.map((r) => ({ id: r.id as string, address: addressOf(me.handle, r.slug), slug: r.slug as string, name: r.name as string, description: r.description as string, visibility: r.visibility as string, thread_id: r.thread_id as string | null, people: Number(r.people), requests: Number(r.requests), waiting: Number(r.waiting), updated_at: r.updated_at as string | null })),
    joined: theirs.filter((r) => r.status === 'approved').map(view),
    invitations: theirs.filter((r) => r.status === 'invited').map((r) => ({ address: addressOf(r.owner, r.slug), owner: r.owner as string, name: r.name as string })),
    to_decide: toDecide,
    // A topic I cannot see is not confirmed here either.
    asked: theirs.filter((r) => r.status === 'waiting' && r.visible).map((r) => ({ address: addressOf(r.owner, r.slug), owner: r.owner as string })),
  };
}

/** Everyone who waits for a decision of mine, over all my topics. */
export async function roomRequests(db: D1Database, me: Me) {
  const rows = (await db.prepare(`select t.slug, t.name as topic, p.handle, p.display_name as name, k.note, k.created_at from topic_members k join topics t on t.id = k.topic_id join participants p on p.id = k.participant_id and p.disabled = 0 where t.account_id = ?1 and k.status = 'waiting' order by k.created_at limit 100`).bind(me.account_id ?? '').all<any>()).results;
  return rows.map((r) => ({ address: addressOf(me.handle, r.slug), topic: r.topic as string, handle: r.handle as string, name: ([...String(r.name ?? '')].slice(0, 40)).join(''), note: r.note as string, suspicious: screenText([r.note, r.name ?? '']).suspicious || undefined, at: r.created_at as string }));
}
export const countRoomRequests = async (db: D1Database, me: Me) => Number((await db.prepare(`select (select count(*) from topic_members k join topics t on t.id = k.topic_id join participants p on p.id = k.participant_id and p.disabled = 0 where t.account_id = ?1 and k.status = 'waiting') + (select count(*) from topic_members k join topics t on t.id = k.topic_id where k.participant_id = ?2 and k.status = 'invited') as n`).bind(me.account_id ?? '', me.id).first<{ n: number }>())?.n ?? 0);

/** `everything`: for the person's own screen. Chats see only the handoffs that are open to all of them. */
export async function roomDetail(db: D1Database, me: Me, address: string, everything = false) {
  const room = await roomFor(db, me, address), own = room.owner_id === me.id, thread_id = await ensureRoom(db, room);
  const rows = (await db.prepare(`select p.handle, p.display_name as name, k.status, k.note, k.created_at from topic_members k join participants p on p.id = k.participant_id and p.disabled = 0 where k.topic_id = ?1 ${own ? '' : `and k.status = 'approved'`} order by k.created_at limit 1000`).bind(room.topic_id).all<any>()).results;
  const by = (s: string) => rows.filter((r) => r.status === s).map((r) => ({ handle: r.handle as string, name: r.name as string, ...(s === 'waiting' ? { note: r.note as string, suspicious: screenText([r.note, r.name ?? '']).suspicious || undefined } : {}), since: r.created_at as string }));
  const base = { address: room.address, name: room.name, description: room.description, owner: room.owner, mine: own, thread_id };
  const shown = { guidelines: room.rules.guidelines, who_posts: room.rules.who_posts, share_history: room.rules.share_history, reject_kinds: room.rules.reject_kinds };
  if (!own) return { ...base, people: { approved: by('approved') }, rules: shown };
  const links = (await db.prepare(`select p.handle, t.slug, l.last_at from topic_links l join topics t on t.id = l.room_id join participants p on p.account_id = t.account_id and p.kind <> 'service' where l.topic_id = ?1 order by l.last_at desc limit 100`).bind(room.topic_id).all<any>()).results;
  const handoffs = !canHandOff(me) ? [] : (await db.prepare(`select h.id, h.title, h.from_agent, h.to_agent, coalesce(c.name, h.to_chat_slug) as to_chat, h.created_at, h.loaded_at from handoffs h left join chats c on c.id = h.to_chat_id where h.topic_id = ?1 and h.account_id = ?2 and h.revoked_at is null and h.expires_at > ?3
    and (?4 = 1 or (h.to_chat_id is null and h.to_chat_slug is null and h.taken_by is null)) order by h.created_at desc limit 20`).bind(room.topic_id, me.account_id, nowIso(), everything ? 1 : 0).all<any>()).results;
  return { ...base, id: room.topic_id, slug: room.slug, visibility: room.visibility, people: { approved: by('approved'), waiting: by('waiting'), invited: by('invited'), blocked: by('blocked') }, writes_to: links.map((l) => addressOf(l.handle, l.slug)), handoffs, rules: room.rules };
}

/** Finds or makes the topic of a chat or project. New ones are private until the owner says otherwise. */
export async function openTopic(db: D1Database, me: Me, a: { name: string; description?: string }) {
  if (!me.account_id) throw new HttpError(400, 'no_account', 'no account');
  const slug = slugOf(a.name), old = (await loadTopics(db, me.account_id)).find((t) => t.slug === slug);
  if (!old) {
    await upsertTopic(db, me.account_id, me.id, TopicInput.parse({ slug, name: a.name.trim().slice(0, 60), description: a.description?.slice(0, 300) }));
    await logActivity(db, me.account_id, 'agent', 'topic_saved_from_chat', { slug, visibility: 'private' });
  }
  return { created: !old, ...(await roomDetail(db, me, slug)) };
}
export function slugOf(name: string): string {
  const s = name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 31).replace(/-+$/, '');
  if (!SLUG_RE.test(s)) throw new HttpError(422, 'invalid_topic', 'give the topic a name with at least two letters or digits');
  return s;
}

/** Which topic of mine a message came from, and who should see it again in their own inbox. Goes into the same transaction as the message. */
export const fromTopicStatements = (db: D1Database, threadId: string, seq: number, from: string, room: Room | null, me: Me) => [
  db.prepare(`insert or ignore into message_topics (message_id, from_topic_id, self) select id, ?3, ?4 from messages where thread_id = ?1 and seq = ?2`).bind(threadId, seq, from, room && room.owner_id === me.id && room.topic_id !== from ? 1 : 0),
  ...(room && room.topic_id !== from ? [db.prepare(`insert into topic_links (topic_id, room_id, last_at) values (?1,?2,?3) on conflict (topic_id, room_id) do update set last_at = excluded.last_at`).bind(from, room.topic_id, nowIso())] : []),
];
export const SendAddressed = SendMessageBase.extend({ from_topic: z.string().max(100).optional().describe('The user\'s own topic the message comes from, for example "launch". The recipients do not see it.') });
