/**
 * Out of office, emergency messages and receipt privacy, per account.
 *  - Out of office: between `from` and `until` (or until switched off) senders get one automatic reply per thread per day.
 *    Mode "forward" names a colleague to contact instead. Messages are still delivered; nothing is lost.
 *  - Emergency: a sender marks a message `emergency` with a reason. Only approved contacts (or the owner's emergency list)
 *    may do so, at most `daily_limit` per sender per day. It alerts the person with an urgent push even while away.
 *  - Receipts: whether others may see when the person has seen a message. Turning it off is reciprocal.
 */
import { z } from 'zod';
import { HttpError, nowIso, parseJson } from './util.js';
import { hasFeature } from './plans.js';
import { hit } from './db.js';

export const Presence = z.object({
  ooo: z.object({
    enabled: z.boolean().default(false),
    from: z.string().datetime().nullable().default(null),
    until: z.string().datetime().nullable().default(null),
    message: z.string().trim().max(500).default('I am away right now and will reply when I am back.'),
    mode: z.enum(['auto_reply', 'forward']).default('auto_reply'),
    forward_to: z.string().trim().max(64).default(''),
  }).default({ enabled: false, from: null, until: null, message: 'I am away right now and will reply when I am back.', mode: 'auto_reply', forward_to: '' }),
  emergency: z.object({
    enabled: z.boolean().default(true),
    /** Usernames allowed to send emergencies. Empty = every approved contact. */
    contacts: z.array(z.string().trim().max(64)).max(50).default([]),
    daily_limit: z.number().int().min(1).max(10).default(2),
    /** Usernames whose emergency rights were taken away. */
    revoked: z.array(z.string().trim().max(64)).max(200).default([]),
  }).default({ enabled: true, contacts: [], daily_limit: 2, revoked: [] }),
  receipts: z.object({ share_seen: z.boolean().default(true) }).default({ share_seen: true }),
  /** Whether other signed-in people find this username by typing its first letters. Exact usernames always work. */
  directory: z.object({
    listed: z.boolean().default(true),
    /** Who may write without asking first: only connections, or anyone here. Unset = the server's default (src/connections.ts). */
    who: z.enum(['contacts', 'anyone']).optional(),
  }).default({ listed: true }),
});
export type Presence = z.infer<typeof Presence>;

export async function loadPresence(db: D1Database, accountId: string): Promise<Presence> {
  const r = await db.prepare(`select json from presence where account_id = ?1`).bind(accountId).first<{ json: string }>();
  return parsePresence(r?.json);
}
export function parsePresence(json: string | null | undefined): Presence {
  const p = Presence.safeParse(parseJson(json, {}));
  return p.success ? p.data : Presence.parse({});
}
export async function savePresence(db: D1Database, accountId: string, raw: unknown) {
  const p = Presence.parse(raw);
  if (p.ooo.enabled && p.ooo.mode === 'forward' && !p.ooo.forward_to) throw new HttpError(422, 'forward_to_required', 'name the colleague to forward to');
  if (p.ooo.enabled && !(await hasFeature(db, accountId, 'out_of_office'))) throw new HttpError(402, 'plan_feature', 'Out of office is switched off on this server.');
  await db.prepare(`insert into presence (account_id, json, updated_at) values (?1,?2,?3) on conflict (account_id) do update set json = excluded.json, updated_at = excluded.updated_at`).bind(accountId, JSON.stringify(p), nowIso()).run();
  return p;
}

export function oooActive(p: Presence, now = nowIso()) {
  return p.ooo.enabled && (!p.ooo.from || p.ooo.from <= now) && (!p.ooo.until || p.ooo.until > now);
}

/** Called before an emergency message is stored. Throws if this sender may not send one to these recipients. */
export async function checkEmergency(db: D1Database, senderId: string, senderHandle: string, recipients: { id: string; account_id: string | null }[], count = true) {
  const since = new Date(Date.now() - 86400_000).toISOString();
  for (const r of recipients) {
    if (!r.account_id) continue;
    if (!(await hasFeature(db, r.account_id, 'emergency'))) throw new HttpError(403, 'emergency_not_allowed', 'the recipient does not accept emergency messages');
    const p = await loadPresence(db, r.account_id);
    if (!p.emergency.enabled || p.emergency.revoked.includes(senderHandle)) throw new HttpError(403, 'emergency_not_allowed', 'the recipient does not accept emergency messages from you');
    const approved = await db.prepare(`select 1 as x from contacts where owner_id = ?1 and contact_id = ?2 and status = 'allowed'`).bind(r.id, senderId).first();
    const listed = p.emergency.contacts.length === 0 ? !!approved : p.emergency.contacts.includes(senderHandle);
    if (!listed) throw new HttpError(403, 'emergency_not_allowed', 'only contacts the recipient approved for emergencies can send one');
    const n = await db.prepare(`select count(*) as n from messages m join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?1 where m.sender_id = ?2 and m.created_at > ?3 and m.metadata like '%"emergency":true%'`).bind(r.id, senderId, since).first<{ n: number }>();
    // Counted in one step as well, so that several at the same moment do not all see the same number.
    if ((n?.n ?? 0) >= p.emergency.daily_limit || (count && !(await hit(db, `emerg:${senderId}:${r.id}`, p.emergency.daily_limit, 86400)))) throw new HttpError(429, 'emergency_limit', `you already sent ${p.emergency.daily_limit} emergency messages to this person today`, 3600);
  }
}
