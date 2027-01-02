/**
 * Who may write to whom.
 *  - First contact is a connection request with a note of at most 24 characters. The other person approves, holds, rejects or
 *    asks a question (answered in at most 500 characters). Nothing else gets through until they approve.
 *  - Someone may instead let anyone write to them directly (presence.directory.who = "anyone").
 *  - Every connection can carry rules: an end date, topics it is limited to, no groups, and what to do per kind of message.
 * The gate runs in sendMessage, so the web app, the REST API and every AI app meet the same rules.
 */
import { z } from 'zod';
import { Handle } from '@cablegram/protocol';
import { hit } from './db.js';
import { logActivity, type Me } from './core.js';
import { isEmailVerified } from './account.js';
import { notifyAccount } from './notify.js';
import { parsePresence, type Presence } from './presence.js';
import { loadTopics } from './routing.js';
import { classify, screenText } from './screen.js';
import { getRuntimeEnv, loadSecurity } from './settings.js';
import { HttpError, assertNoChatKey, nowIso, parseJson, untilNext, uuid } from './util.js';
import { wake } from './wake.js';
import { blockEverywhere, joinByAddress } from './topics.js';

export const NOTE_MAX = 24, ANSWER_MAX = 500, REJECT_DAYS = 30;
const OPEN = `('pending','held','asked')`;
const chars = (max: number, what: string) => z.string().trim().refine((s) => [...s].length <= max, `${what} can be at most ${max} characters`);
export const Note = chars(NOTE_MAX, 'the note');

/** What a message is about, as far as the server can tell. The labels are what people see. */
export const KINDS = { small_talk: 'small talk', availability: 'availability questions', money: 'money, contracts or passwords', links: 'messages with links', other: 'everything else' } as const;
export type RuleKind = keyof typeof KINDS;
const KindAction = z.enum(['default', 'reject', 'auto', 'draft']);
export const Rules = z.object({
  /** After this moment the connection ends by itself, for both sides. */
  expires_at: z.string().datetime({ offset: true }).nullable().default(null),
  /** Slugs of the owner's public topics. If any, every message must name one of them. */
  topics: z.array(z.string().trim().max(32)).max(30).default([]),
  /** Plain words for the owner's assistant, also shown to the other person. */
  about: z.string().trim().max(200).default(''),
  allow_groups: z.boolean().default(true),
  kinds: z.partialRecord(z.enum(Object.keys(KINDS) as [RuleKind, ...RuleKind[]]), KindAction).default({}),
}).refine((r) => r.kinds.money !== 'auto', { path: ['kinds'], message: 'money, contracts and passwords can never be answered automatically' });
export type Rules = z.infer<typeof Rules>;

const toRules = (r: any): Rules | null => (r?.kinds == null ? null : { expires_at: r.expires_at ?? null, topics: parseJson(r.topics, []), about: r.about ?? '', allow_groups: !!r.allow_groups, kinds: parseJson(r.kinds, {}) });
/** Whether these rules leave somebody free to bring me into a topic, where my rules for single messages do not apply. */
export const mayGroup = (row: unknown) => { const r = toRules(row); return !r || (r.allow_groups && !r.topics.length && !Object.values(r.kinds).includes('reject')); };
export const whoMay = (p: Presence): 'contacts' | 'anyone' => p.directory.who ?? (getRuntimeEnv()?.FIRST_CONTACT === 'open' ? 'anyone' : 'contacts');

interface Written { subject?: string; body: string; items: unknown[]; answers?: unknown[]; metadata?: unknown; topic?: string }
/** Every piece of text in a message, wherever it was put. */
const allText = (v: unknown): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(allText) : []);
/** Everything a message is about: one that asks for money and carries a link is both. */
export function ruleKinds(m: Written): RuleKind[] {
  const text = [m.subject ?? '', m.body, ...allText(m.items), ...allText(m.answers), ...allText(m.metadata)].join('\n'), k = classify(text, m.items.length > 0), out: RuleKind[] = [];
  if (k === 'risky') out.push('money');
  if (screenText([text]).has_links) out.push('links');
  return out.length ? out : [k === 'greeting' ? 'small_talk' : k === 'availability' ? 'availability' : 'other'];
}

/** An organisation can keep its people's messages inside. */
export async function assertWall(db: D1Database, me: Pick<Me, 'id' | 'account_id' | 'kind'>, ids: string[]) {
  if (me.kind === 'service' || !ids.length) return;
}

/**
 * Refuses a message the recipients did not agree to receive. `open` are recipients reached through a topic open to everyone.
 * `group` names who started a conversation of several people. There, people who do not know each other may talk if the one
 * reading trusts the one who brought them together; someone they turned away, put on hold or parted from may not.
 * `answering`: the recipient asked for exactly this, so topics and kinds do not matter.
 */
export async function assertMayWrite(db: D1Database, me: Me, ids: string[], m: Written, o: { open?: Set<string>; group?: string; answering?: boolean }) {
  if (me.kind === 'service' || !ids.length) return;
  await assertWall(db, me, ids);
  await endExpired(db, me.id);
  const rows = (await db.prepare(`select p.id, p.handle, p.kind, p.account_id, c.status, (select status from contacts g where g.owner_id = p.id and g.contact_id = ?2) as host, (select status from connection_requests q where q.from_id = ?1 and q.to_id = p.id) as asked, exists (select 1 from connection_requests q where q.from_id = p.id and q.to_id = ?1 and q.status in ('ended','expired')) as parted, pr.json as presence, r.expires_at, r.topics, r.about, r.allow_groups, r.kinds from participants p
    left join contacts c on c.owner_id = p.id and c.contact_id = ?1 left join presence pr on pr.account_id = p.account_id left join contact_rules r on r.owner_id = p.id and r.contact_id = ?1
    where p.id in (${ids.map((_, i) => `?${i + 3}`).join(',')})`).bind(me.id, o.group ?? '', ...ids).all<any>()).results;
  for (const p of rows) {
    if (!p.account_id || p.kind === 'service') continue;
    if (p.status === 'blocked') throw new HttpError(403, 'cannot_send', 'you cannot send to this conversation');
    if (p.status !== 'allowed') {
      const away = o.group && (p.parted || ['rejected', 'held', 'cancelled_held', 'expired', 'ended'].includes(p.asked));
      if (!away && ((!o.group && o.open?.has(p.id)) || whoMay(parsePresence(p.presence)) === 'anyone' || (o.group && o.group !== me.id && (p.host === 'allowed' || p.id === o.group)))) continue;
      throw new HttpError(403, 'connection_required', `@${p.handle} only gets messages from people they are connected to. Send a connection request first (cablegram_connect, or Connect in the web app); you can write once they approve it.`);
    }
    const rules = toRules(p); if (!rules) continue;
    if (o.group && !rules.allow_groups) throw new HttpError(403, 'groups_not_accepted', `@${p.handle} does not take group conversations from you`);
    if (o.answering) continue;
    if (rules.topics.length && !rules.topics.includes(m.topic ?? '')) throw new HttpError(403, 'topic_required', `@${p.handle} takes messages from you only about: ${rules.topics.map((t) => '#' + t).join(', ')}. Name one of them as the topic.`);
    const kind = ruleKinds(m).find((k) => rules.kinds[k] === 'reject');
    if (kind) throw new HttpError(403, 'kind_not_accepted', `@${p.handle} does not take ${KINDS[kind]} from you`);
  }
}

/** Ends connections whose time is up, for both sides. Without an id: all of them (hourly job). */
export async function endExpired(db: D1Database, id?: string) {
  const rows = (await db.prepare(`select r.owner_id, r.contact_id, p.account_id, x.handle from contact_rules r left join participants p on p.id = r.owner_id left join participants x on x.id = r.contact_id where r.expires_at <= ?1 ${id ? 'and (r.owner_id = ?2 or r.contact_id = ?2)' : ''} limit 100`).bind(nowIso(), ...(id ? [id] : [])).all<{ owner_id: string; contact_id: string; account_id: string | null; handle: string }>()).results;
  for (const r of rows) {
    await db.batch(endStatements(db, r.owner_id, r.contact_id, 'expired'));
    await logActivity(db, r.account_id, 'system', 'connection_ended', { handle: r.handle });
  }
  return rows.length;
}
const endStatements = (db: D1Database, a: string, b: string, status: string) => [
  db.prepare(`delete from contacts where status = 'allowed' and ((owner_id = ?1 and contact_id = ?2) or (owner_id = ?2 and contact_id = ?1))`).bind(a, b),
  db.prepare(`delete from contact_rules where (owner_id = ?1 and contact_id = ?2) or (owner_id = ?2 and contact_id = ?1)`).bind(a, b),
  db.prepare(`update connection_requests set status = ?3, updated_at = ?4 where status not in ('rejected','cancelled','cancelled_held') and ((from_id = ?1 and to_id = ?2) or (from_id = ?2 and to_id = ?1))`).bind(a, b, status, nowIso()),
];
/** `owner` removes `contact` (not a block). Remembered, so that a group of a common friend does not bring them back together. */
export async function endConnection(db: D1Database, owner: string, contact: string) {
  const ts = nowIso();
  await db.batch([
    ...endStatements(db, owner, contact, 'ended'),
    db.prepare(`insert into connection_requests (id, from_id, to_id, note, status, qa, created_at, updated_at) select ?1,?2,?3,'','ended','[]',?4,?4 where not exists (select 1 from connection_requests where (from_id = ?2 and to_id = ?3) or (from_id = ?3 and to_id = ?2))`).bind(uuid(), contact, owner, ts),
  ]);
}

/** Keeps requests in step when a contact is approved or blocked elsewhere (contact list, chat, an AI app). */
export async function contactDecided(db: D1Database, ownerId: string, contactId: string, status: 'allowed' | 'blocked') {
  const ts = nowIso();
  const r = await db.prepare(`update connection_requests set status = ?3, updated_at = ?4, decided_at = ?4 where from_id = ?2 and to_id = ?1 and status in ${OPEN}`).bind(ownerId, contactId, status === 'allowed' ? 'approved' : 'rejected', ts).run();
  if (status === 'blocked') await db.prepare(`delete from contact_rules where owner_id = ?1 and contact_id = ?2`).bind(ownerId, contactId).run();
  // Approving someone who asked connects both; the person who asked is only added, never unblocked.
  else if (r.meta.changes) await db.prepare(`insert or ignore into contacts (owner_id, contact_id, status, created_at) values (?1,?2,'allowed',?3)`).bind(contactId, ownerId, ts).run();
}

const person = (db: D1Database, handle: string) => db.prepare(`select id, handle, account_id from participants where handle = ?1 and disabled = 0 and kind <> 'service' and account_id is not null`).bind(handle.replace(/^@/, '').toLowerCase()).first<{ id: string; handle: string; account_id: string }>();
const woken = (id: string) => wake(getRuntimeEnv(), [id]).catch(() => {});

/** People among these who are waiting for my decision. */
export const waitingForMe = async (db: D1Database, me: Me, ids: string[]) => (await db.prepare(`select p.id, p.handle from connection_requests q join participants p on p.id = q.from_id where q.to_id = ?1 and q.status in ${OPEN} and q.from_id in (${ids.map((_, i) => `?${i + 2}`).join(',')})`).bind(me.id, ...ids).all<{ id: string; handle: string }>()).results;

/** `mayAccept`: false for an assistant acting on its own, which must never turn their request into a yes. */
export async function requestConnection(db: D1Database, me: Me, raw: unknown, mayAccept = true): Promise<{ status: string; with: string; id?: string; note?: string }> {
  const topic = raw as { handle?: unknown; note?: string } | null;
  if (typeof topic?.handle === 'string' && topic.handle.includes('_')) { const r = await joinByAddress(db, me, topic.handle, topic.note, mayAccept); if (r) return r; }
  const { handle, note } = z.object({ handle: z.string().trim().transform((s) => s.replace(/^@/, '').toLowerCase()).pipe(Handle), note: Note.default('') }).parse(raw);
  if (me.account_id && (await loadSecurity(db)).require_email_verification && !(await isEmailVerified(db, me.account_id))) throw new HttpError(403, 'email_not_verified', 'confirm your email address first');
  const unknown = () => new HttpError(422, 'unknown_recipient', `unknown recipients: ${handle}`);
  const to = await person(db, handle);
  if (to?.id === me.id) throw new HttpError(422, 'invalid_recipients', 'that is you');
  // Counted before the answer, so that usernames cannot be tried out in bulk.
  if (!(await hit(db, `connreq:${me.id}`, 30, 86400))) throw new HttpError(429, 'too_many_requests', 'too many connection requests today', untilNext(86400));
  if (!to) throw unknown();
  await endExpired(db, me.id);
  const rel = await db.prepare(`select (select status from contacts where owner_id = ?1 and contact_id = ?2) as theirs, (select status from contacts where owner_id = ?2 and contact_id = ?1) as mine`).bind(to.id, me.id).first<{ theirs: string | null; mine: string | null }>();
  if (rel?.theirs === 'blocked') throw unknown(); // looks like nobody is there, as everywhere else
  await assertWall(db, me, [to.id]);
  if (rel?.mine === 'blocked') throw new HttpError(409, 'you_blocked_them', `you blocked @${handle}; unblock them first`);
  if (rel?.theirs === 'allowed') { await db.prepare(`insert or ignore into contacts (owner_id, contact_id, status, created_at) values (?1,?2,'allowed',?3)`).bind(me.id, to.id, nowIso()).run(); return { status: 'connected', with: handle }; }
  // They already asked me: both want it.
  const theirs = await db.prepare(`select id from connection_requests where from_id = ?1 and to_id = ?2 and status in ${OPEN}`).bind(to.id, me.id).first<{ id: string }>();
  if (theirs && !mayAccept) throw new HttpError(403, 'approval_required', `@${handle} already asked to connect with your master. Show them the request and let them decide (cablegram_requests, cablegram_decide_request).`);
  if (theirs) { await decideRequest(db, me, theirs.id, { action: 'approve' }); return { status: 'connected', with: handle }; }
  const ts = nowIso(), old = await db.prepare(`select id, status, decided_at, qa from connection_requests where from_id = ?1 and to_id = ?2`).bind(me.id, to.id).first<{ id: string; status: string; decided_at: string | null; qa: string }>();
  if (old && ['pending', 'held', 'asked'].includes(old.status)) return { status: 'already_waiting', id: old.id, with: handle };
  if (old?.status === 'rejected') {
    const again = Date.parse(old.decided_at ?? ts) + REJECT_DAYS * 86400_000;
    if (again > Date.now()) throw new HttpError(409, 'not_accepted', `@${handle} did not accept your request. You can ask again after ${new Date(again).toISOString().slice(0, 10)}.`);
  }
  // Taking a request back and sending it again changes nothing about where it stood: still on hold, same questions.
  const back = !!old && old.status.startsWith('cancelled'), qa = back ? old.qa : '[]', status = old?.status === 'cancelled_held' ? 'held' : parseJson<{ a: string | null }[]>(qa, []).at(-1)?.a === null ? 'asked' : 'pending';
  const reqId = old?.id ?? uuid();
  const r = await db.prepare(`insert into connection_requests (id, from_id, to_id, note, status, qa, created_at, updated_at) values (?1,?2,?3,?4,?6,?7,?5,?5) on conflict (from_id, to_id) do update set note = excluded.note, status = excluded.status, qa = excluded.qa, created_at = excluded.created_at, updated_at = excluded.updated_at, decided_at = null where connection_requests.status not in ${OPEN}`).bind(reqId, me.id, to.id, note, ts, status, qa).run();
  if (r.meta.changes && status === 'pending' && (await hit(db, `connalert:${me.id}:${to.id}`, 1, 86400))) { await notifyAccount(db, to.account_id, 'contact_request', `@${me.handle} wants to connect. Approve, hold, reject or ask a question.`, { from: me.handle, path: '/app#/requests', ...(screenText([note]).suspicious ? {} : { request: reqId }) }); await woken(to.id); }
  return { status: 'sent', with: handle, note: 'You can write to them once they approve.' };
}

export const Decision = z.object({
  action: z.enum(['approve', 'hold', 'reject', 'ask', 'block']),
  question: chars(ANSWER_MAX, 'the question').optional(),
  rules: z.unknown().optional(),
});

export async function decideRequest(db: D1Database, me: Me, id: string, raw: unknown) {
  const d = Decision.parse(raw), ts = nowIso();
  const r = await db.prepare(`select q.id, q.from_id, q.qa, q.status, p.handle, p.account_id from connection_requests q join participants p on p.id = q.from_id where q.id = ?1 and q.to_id = ?2`).bind(id, me.id).first<{ id: string; from_id: string; qa: string; status: string; handle: string; account_id: string | null }>();
  if (!r) throw new HttpError(404, 'not_found', 'no such request');
  if (d.action === 'ask' && !d.question) throw new HttpError(422, 'question_required', 'write the question');
  // Rejecting, holding and blocking stay possible; only what lets words or people through is checked.
  if (d.action === 'approve' || d.action === 'ask') await assertWall(db, me, [r.from_id]);
  const rules = d.action === 'approve' && d.rules ? await checkRules(db, me, d.rules) : null;
  const qa = parseJson<{ q: string; a: string | null }[]>(r.qa, []);
  if (d.action === 'ask') { if (qa.length >= 5) throw new HttpError(422, 'too_many_questions', 'you already asked five questions; approve, hold or reject'); if (qa.at(-1)?.a === null) throw new HttpError(409, 'waiting_for_answer', 'your last question is not answered yet'); qa.push({ q: d.question!, a: null }); }
  const status = { approve: 'approved', hold: 'held', reject: 'rejected', ask: 'asked', block: 'rejected' }[d.action];
  const done = await db.prepare(`update connection_requests set status = ?2, qa = ?3, updated_at = ?4, decided_at = case when ?2 in ('approved','rejected') then ?4 else decided_at end where id = ?1 and status = ?5 and status in ${OPEN}`).bind(id, status, JSON.stringify(qa), ts, r.status).run();
  if (!done.meta.changes) throw new HttpError(409, 'already_decided', 'this request was already decided');
  if (d.action === 'approve') {
    await db.batch([
      db.prepare(`insert into contacts (owner_id, contact_id, status, created_at) values (?1,?2,'allowed',?3) on conflict (owner_id, contact_id) do update set status = 'allowed'`).bind(me.id, r.from_id, ts),
      db.prepare(`insert or ignore into contacts (owner_id, contact_id, status, created_at) values (?1,?2,'allowed',?3)`).bind(r.from_id, me.id, ts),
      ...(rules ? [ruleStatement(db, me.id, r.from_id, rules)] : []),
    ]);
  }
  if (d.action === 'block') { await db.prepare(`insert into contacts (owner_id, contact_id, status, created_at) values (?1,?2,'blocked',?3) on conflict (owner_id, contact_id) do update set status = 'blocked'`).bind(me.id, r.from_id, ts).run(); await blockEverywhere(db, me.id, r.from_id); }
  // A hold, a rejection or a block is not announced.
  if (r.account_id && (d.action === 'approve' || d.action === 'ask')) { await notifyAccount(db, r.account_id, 'request_update', d.action === 'approve' ? `@${me.handle} accepted your request. You can write to them now.` : `@${me.handle} has a question before they connect.`, { from: me.handle, path: d.action === 'approve' ? `/app#/chats/${encodeURIComponent(me.handle)}` : '/app#/requests' }); await woken(r.from_id); }
  return { status, with: r.handle };
}

export async function answerRequest(db: D1Database, me: Me, id: string, text: string) {
  const answer = chars(ANSWER_MAX, 'the answer').pipe(z.string().min(1, 'write an answer')).parse(text);
  const r = await db.prepare(`select q.qa, q.status, q.to_id, p.handle, p.account_id from connection_requests q join participants p on p.id = q.to_id where q.id = ?1 and q.from_id = ?2 and q.status in ('asked','held')`).bind(id, me.id).first<{ qa: string; status: string; to_id: string; handle: string; account_id: string | null }>();
  const qa = parseJson<{ q: string; a: string | null }[]>(r?.qa, []);
  if (!r || qa.at(-1)?.a !== null) throw new HttpError(404, 'not_found', 'there is no open question on this request');
  await assertWall(db, me, [r.to_id]);
  assertNoChatKey(answer);
  qa.at(-1)!.a = answer;
  const u = await db.prepare(`update connection_requests set status = case when status = 'held' then 'held' else 'pending' end, qa = ?2, updated_at = ?3 where id = ?1 and status = ?4 and qa = ?5`).bind(id, JSON.stringify(qa), nowIso(), r.status, r.qa).run();
  if (!u.meta.changes) throw new HttpError(409, 'already_decided', 'this request was already decided');
  if (r.account_id && r.status === 'asked') await notifyAccount(db, r.account_id, 'contact_request', `@${me.handle} answered your question. Approve, hold or reject?`, { from: me.handle, path: '/app#/requests' });
  await woken(r.to_id);
  return { status: 'answered', with: r.handle };
}

export async function cancelRequest(db: D1Database, me: Me, id: string) {
  const r = await db.prepare(`update connection_requests set status = case when status = 'held' then 'cancelled_held' else 'cancelled' end, updated_at = ?3 where id = ?1 and from_id = ?2 and status in ${OPEN}`).bind(id, me.id, nowIso()).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such request');
}

/** Incoming requests to decide, and what became of mine. A hold is not shown to the person who asked. */
/** `checked`: the caller has just ended what had expired. */
export async function listRequests(db: D1Database, me: Me, checked = false) {
  if (!checked) await endExpired(db, me.id);
  const [inn, out] = await Promise.all([
    db.prepare(`select q.id, p.handle, p.display_name, q.note, q.status, q.qa, q.created_at, q.updated_at from connection_requests q join participants p on p.id = q.from_id and p.disabled = 0 where q.to_id = ?1 and q.status in ${OPEN} order by q.status = 'held', q.updated_at desc limit 100`).bind(me.id).all<any>(),
    db.prepare(`select q.id, p.handle, q.note, q.status, q.qa, q.created_at, q.updated_at from connection_requests q join participants p on p.id = q.to_id where q.from_id = ?1 and q.status in ('pending','held','asked','approved','rejected') order by q.created_at desc limit 50`).bind(me.id).all<any>(),
  ]);
  const short = (s: string | null) => (s && [...s].length > NOTE_MAX ? [...s].slice(0, NOTE_MAX).join('') + '…' : s); // a long name is not a way around the short note
  const flag = (r: any, qa: any[]) => screenText([r.note, r.display_name ?? '', ...qa.map((x) => x.a ?? '')]).suspicious || undefined;
  return {
    incoming: inn.results.map((r) => { const qa = parseJson<any[]>(r.qa, []); return { id: r.id, from: r.handle, name: short(r.display_name), note: r.note, status: r.status, questions: qa, suspicious: flag(r, qa), at: r.created_at }; }),
    outgoing: out.results.map((r) => ({ id: r.id, to: r.handle, note: r.note, status: r.status === 'held' ? (parseJson<any[]>(r.qa, []).at(-1)?.a === null ? 'asked' : 'pending') : r.status === 'rejected' ? 'not_accepted' : r.status, questions: parseJson(r.qa, []), at: r.created_at })),
  };
}
export const countRequests = async (db: D1Database, id: string) => Number((await db.prepare(`select count(*) as n from connection_requests q join participants p on p.id = q.from_id and p.disabled = 0 where q.to_id = ?1 and q.status = 'pending'`).bind(id).first<{ n: number }>())?.n ?? 0);

// ---- rules of one connection -------------------------------------------------------------------------------------------
async function checkRules(db: D1Database, me: Me, raw: unknown): Promise<Rules> {
  const r = Rules.parse(raw);
  if (r.expires_at) { r.expires_at = new Date(r.expires_at).toISOString(); if (r.expires_at <= nowIso()) throw new HttpError(422, 'invalid_date', 'the end date must be in the future'); }
  if (r.topics.length) {
    const mine = me.account_id ? (await loadTopics(db, me.account_id)).filter((t) => t.visibility === 'public').map((t) => t.slug) : [];
    const bad = r.topics.filter((t) => !mine.includes(t));
    if (bad.length) throw new HttpError(422, 'unknown_topic', `you have no public topic called ${bad.join(', ')}`);
  }
  return r;
}
const ruleStatement = (db: D1Database, owner: string, contact: string, r: Rules) =>
  db.prepare(`insert into contact_rules (owner_id, contact_id, expires_at, topics, about, allow_groups, kinds, updated_at) values (?1,?2,?3,?4,?5,?6,?7,?8) on conflict (owner_id, contact_id) do update set expires_at = excluded.expires_at, topics = excluded.topics, about = excluded.about, allow_groups = excluded.allow_groups, kinds = excluded.kinds, updated_at = excluded.updated_at`)
    .bind(owner, contact, r.expires_at, JSON.stringify(r.topics), r.about, r.allow_groups ? 1 : 0, JSON.stringify(r.kinds), nowIso());

const contactId = async (db: D1Database, me: Me, handle: string) => {
  const c = await db.prepare(`select p.id from contacts c join participants p on p.id = c.contact_id where c.owner_id = ?1 and p.handle = ?2 and c.status = 'allowed'`).bind(me.id, handle.replace(/^@/, '').toLowerCase()).first<{ id: string }>();
  if (!c) throw new HttpError(404, 'not_found', 'you are not connected to that person');
  return c.id;
};
export async function loadRules(db: D1Database, me: Me, handle: string): Promise<Rules> {
  return toRules(await db.prepare(`select * from contact_rules where owner_id = ?1 and contact_id = ?2`).bind(me.id, await contactId(db, me, handle)).first()) ?? Rules.parse({});
}
export async function saveRules(db: D1Database, me: Me, handle: string, raw: unknown) {
  const id = await contactId(db, me, handle), rules = await checkRules(db, me, raw);
  await ruleStatement(db, me.id, id, rules).run();
  return rules;
}
/** My rules for these senders, by username, for the advice given to my assistant. */
export async function rulesFor(db: D1Database, me: Me, handles: string[]): Promise<Map<string, Rules>> {
  const list = [...new Set(handles)].slice(0, 90); if (!list.length) return new Map();
  const rows = (await db.prepare(`select p.handle, r.* from contact_rules r join participants p on p.id = r.contact_id where r.owner_id = ?1 and p.handle in (${list.map((_, i) => `?${i + 2}`).join(',')})`).bind(me.id, ...list).all<any>()).results;
  return new Map(rows.map((r) => [r.handle as string, toRules(r)!]));
}
