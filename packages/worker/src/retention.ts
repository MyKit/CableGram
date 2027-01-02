/**
 * Data retention (daily cron). Keeps operational tables bounded and personal data minimised (DPDP): logs and
 * activity are kept for a fixed window, expired credentials and handoffs are erased. Messages themselves are kept
 * until a participant deletes their account; plan history limits are applied when messages are read.
 */
import { nowIso } from './util.js';

const daysAgo = (d: number, now = Date.now()) => new Date(now - d * 86400_000).toISOString();

export async function runRetention(db: D1Database, now = Date.now()) {
  const n = nowIso();
  const res = await db.batch([
    db.prepare(`delete from request_log where at < ?1`).bind(daysAgo(30, now)),
    db.prepare(`delete from error_log where at < ?1`).bind(daysAgo(30, now)),
    db.prepare(`delete from webhook_deliveries where created_at < ?1`).bind(daysAgo(30, now)),
    db.prepare(`delete from activity where at < ?1`).bind(daysAgo(180, now)),
    db.prepare(`delete from admin_records where at < ?1`).bind(daysAgo(730, now)),
    db.prepare(`delete from sessions where expires_at < ?1`).bind(n),
    db.prepare(`delete from email_tokens where expires_at < ?1`).bind(daysAgo(7, now)),
    db.prepare(`delete from email_codes where expires_at < ?1`).bind(daysAgo(1, now)),
    db.prepare(`delete from ooo_replies where day < ?1`).bind(daysAgo(7, now).slice(0, 10)),
    db.prepare(`delete from throttle where w < ?1`).bind(Math.floor(now / 1000) - 7 * 86400),
    db.prepare(`delete from reminders_sent where at < ?1`).bind(daysAgo(60, now)),
    db.prepare(`delete from nudges where last_at < ?1`).bind(daysAgo(90, now)),
    db.prepare(`delete from follow_ups where status in ('done','answered') and remind_at < ?1`).bind(daysAgo(30, now)),
    db.prepare(`delete from social_pending where expires_at < ?1`).bind(n),
    db.prepare(`delete from mail_log where at < ?1`).bind(daysAgo(90, now)),
    // Chats that were opened but never set up, and those not seen for half a year.
    db.prepare(`delete from chats where (saved_at is null and last_seen < ?1) or last_seen < ?2`).bind(daysAgo(1, now), daysAgo(180, now)),
    // Expired or revoked handoffs: keep the record, erase the content.
    db.prepare(`update handoffs set summary = '', body = '', transcript = '', size = 0 where (expires_at < ?1 or revoked_at is not null) and size > 0`).bind(n),
  ]);
  return res.map((r) => r.meta.changes ?? 0);
}
