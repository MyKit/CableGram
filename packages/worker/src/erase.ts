/**
 * Erases an account: the login and everything private, in one transaction. Messages stay visible to the other people in
 * those conversations, and the username stays reserved so nobody can take it over. Every new per-account table must be
 * added here.
 */
import { nowIso, randomToken, sha256Hex } from './util.js';

export async function eraseAccount(db: D1Database, accountId: string) {
  const id = (await db.prepare(`select id from participants where account_id = ?1 and kind <> 'service' limit 1`).bind(accountId).first<{ id: string }>())?.id ?? '';
  await db.batch([
    db.prepare(`delete from connection_requests where from_id = ?1 or to_id = ?1`).bind(id),
    db.prepare(`delete from contact_rules where owner_id = ?1 or contact_id = ?1`).bind(id),
    db.prepare(`delete from push_subscriptions where account_id = ?1`).bind(accountId),
    db.prepare(`update participants set disabled = 1, account_id = null, token_hash = ?2 where id = ?1`).bind(id, await sha256Hex(randomToken('dead_'))),
    db.prepare(`delete from contacts where owner_id = ?1`).bind(id),
    db.prepare(`delete from destinations where participant_id = ?1`).bind(id),
    db.prepare(`delete from message_routes where participant_id = ?1`).bind(id),
    db.prepare(`delete from topics where account_id = ?1`).bind(accountId),
    db.prepare(`delete from topic_ext where topic_id not in (select id from topics)`),
    db.prepare(`delete from sessions where account_id = ?1`).bind(accountId),
    db.prepare(`delete from policies where account_id = ?1`).bind(accountId),
    db.prepare(`delete from notify_settings where account_id = ?1`).bind(accountId),
    db.prepare(`delete from summaries where account_id = ?1`).bind(accountId),
    db.prepare(`delete from activity where account_id = ?1`).bind(accountId),
    db.prepare(`delete from api_keys where account_id = ?1`).bind(accountId),
    db.prepare(`delete from agent_clients where participant_id = ?1`).bind(id),
    db.prepare(`delete from receipts where participant_id = ?1`).bind(id),
    db.prepare(`delete from receipt_via where participant_id = ?1`).bind(id),
    db.prepare(`delete from ooo_replies where participant_id = ?1`).bind(id),
    db.prepare(`delete from contacts where contact_id = ?1`).bind(id),
    db.prepare(`delete from account_plans where account_id = ?1`).bind(accountId),
    db.prepare(`delete from webhook_deliveries where account_id = ?1`).bind(accountId),
    db.prepare(`delete from webhook_endpoints where account_id = ?1`).bind(accountId),
    db.prepare(`delete from handoffs where account_id = ?1`).bind(accountId),
    db.prepare(`delete from presence where account_id = ?1`).bind(accountId),
    db.prepare(`delete from email_tokens where account_id = ?1`).bind(accountId),
    db.prepare(`delete from email_codes where account_id = ?1`).bind(accountId),
    db.prepare(`delete from account_plans where account_id = ?1`).bind(accountId),
    db.prepare(`delete from usage_counters where account_id = ?1`).bind(accountId),
    db.prepare(`delete from read_positions where participant_id = ?1`).bind(id),
    db.prepare(`delete from inbox_floor where participant_id = ?1`).bind(id),
    db.prepare(`delete from passwordless where account_id = ?1`).bind(accountId),
    db.prepare(`delete from social_identities where account_id = ?1`).bind(accountId),
    db.prepare(`update request_log set account_id = null where account_id = ?1`).bind(accountId),
    db.prepare(`update error_log set account_id = null where account_id = ?1`).bind(accountId),
    db.prepare(`insert into consents (account_id, purpose, version, granted, at) values (?1, 'all', 'erasure', 0, ?2)`).bind(accountId, nowIso()),
    db.prepare(`delete from oauth_tokens where grant_id in (select id from oauth_grants where account_id = ?1)`).bind(accountId),
    db.prepare(`delete from oauth_grants where account_id = ?1`).bind(accountId),
    db.prepare(`delete from oauth_codes where account_id = ?1`).bind(accountId),
    db.prepare(`delete from follow_ups where account_id = ?1`).bind(accountId),
    db.prepare(`delete from reminders_sent where participant_id = ?1`).bind(id),
    db.prepare(`delete from email_prefs where account_id = ?1`).bind(accountId),
    db.prepare(`delete from mail_log where account_id = ?1 or to_email = (select email from accounts where id = ?1)`).bind(accountId),
    db.prepare(`delete from mail_optout where account_id = ?1`).bind(accountId),
    db.prepare(`delete from suspensions where account_id = ?1`).bind(accountId),
    db.prepare(`delete from verified_domains where account_id = ?1`).bind(accountId),
    db.prepare(`delete from commitments where owed_by = ?1 or owed_to = ?1`).bind(id),
    db.prepare(`delete from round_entries where participant_id = ?1 or round_id in (select id from rounds where organiser = ?1)`).bind(id),
    db.prepare(`delete from rounds where organiser = ?1`).bind(id),
    db.prepare(`delete from guardian_consents where account_id = ?1`).bind(accountId),
    db.prepare(`delete from account_meta where account_id = ?1`).bind(accountId),
    db.prepare(`delete from accounts where id = ?1`).bind(accountId),
  ]);
}
