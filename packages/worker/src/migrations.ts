/**
 * Versioned schema changes. The tables in db.ts are the baseline (version 1); every later change is a numbered entry
 * here, applied once, in order, in one transaction together with its row in `schema_migrations`.
 *
 * Rules: never edit or renumber an entry that has shipped, only append. Additive changes only (new table, new column,
 * new index), because an older Worker version may still be serving requests while a new one rolls out.
 */
import { ROLLUP_COLUMNS } from './rollup-schema.js';

export interface Migration { version: number; name: string; sql: string[] }

export const MIGRATIONS: Migration[] = [
  { version: 1, name: 'baseline', sql: [] },
  {
    version: 2, name: 'request_rollups', sql: [
      `create table if not exists request_rollups (hour text not null, route text not null, n integer not null, e4 integer not null default 0, e5 integer not null default 0, db_q integer not null default 0, ${ROLLUP_COLUMNS.map((c) => `${c} integer not null default 0`).join(', ')}, primary key (hour, route))`,
      `create table if not exists job_runs (name text primary key, ran_at text not null, ok integer not null, detail text not null default '')`,
    ],
  },
  {
    version: 3, name: 'oauth', sql: [
      `create table if not exists oauth_clients (id text primary key, name text not null, redirect_uris text not null, created_at text not null)`,
      `create table if not exists oauth_codes (code_hash text primary key, client_id text not null, account_id text not null, redirect_uri text not null, scopes text not null, destination_id text, code_challenge text not null, expires_at text not null, grant_id text)`,
      `create table if not exists oauth_grants (id text primary key, client_id text not null, account_id text not null, scopes text not null, destination_id text, created_at text not null, last_used_at text, revoked_at text)`,
      `create index if not exists oauth_grants_by_account on oauth_grants (account_id)`,
      `create table if not exists oauth_tokens (token_hash text primary key, grant_id text not null, kind text not null, expires_at text not null, used_at text, created_at text not null)`,
      `create index if not exists oauth_tokens_by_grant on oauth_tokens (grant_id)`,
    ],
  },
  {
    version: 5, name: 'guardian_consents', sql: [
      `create table if not exists guardian_consents (account_id text primary key, guardian_email text not null, guardian_name text not null default '', relationship text not null default '', token_hash text not null unique, status text not null, method text not null default '', notice_version text not null default '', created_at text not null, confirmed_at text, decided_at text, decided_by text)`,
    ],
  },
  {
    version: 6, name: 'follow_ups', sql: [
      `create table if not exists follow_ups (id text primary key, account_id text not null, participant_id text not null, thread_id text not null, after_message_id integer not null, remind_at text not null, note text not null default '', only_if_no_reply integer not null default 1, status text not null, created_at text not null)`,
      `create index if not exists follow_ups_due on follow_ups (status, remind_at)`,
      `create index if not exists follow_ups_by_participant on follow_ups (participant_id, status)`,
      `create table if not exists reminders_sent (kind text not null, ref text not null, participant_id text not null, at text not null, primary key (kind, ref, participant_id))`,
      `create index if not exists messages_by_deadline on messages (deadline) where deadline is not null`,
      `create table if not exists email_prefs (account_id text primary key, mode text not null default 'off', hour integer not null default 8, last_sent_at text, off_token text not null unique, updated_at text not null)`,
    ],
  },
  {
    version: 7, name: 'calendar_and_domains', sql: [
      `create table if not exists verified_domains (account_id text primary key, domain text not null, token text not null, status text not null, misses integer not null default 0, verified_at text, checked_at text, created_at text not null)`,
    ],
  },
  {
    version: 9, name: 'commitments_and_rounds', sql: [
      `create table if not exists commitments (id text primary key, thread_id text not null, owed_by text not null, owed_to text not null, created_by text not null, text text not null, due_at text, status text not null, created_at text not null, updated_at text not null)`,
      `create index if not exists commitments_by_debtor on commitments (owed_by, status)`,
      `create index if not exists commitments_by_creditor on commitments (owed_to, status)`,
      `create index if not exists commitments_due on commitments (status, due_at)`,
      `create table if not exists rounds (id text primary key, thread_id text not null, organiser text not null, question text not null, wants_amount integer not null default 0, currency text, closes_at text not null, reveal text not null, status text not null, created_at text not null)`,
      `create index if not exists rounds_by_thread on rounds (thread_id)`,
      `create index if not exists rounds_open on rounds (status, closes_at)`,
      `create table if not exists round_entries (round_id text not null, participant_id text not null, text text not null default '', amount text, updated_at text not null, primary key (round_id, participant_id))`,
    ],
  },
  {
    version: 10, name: 'social_sign_in_and_inbox_floor', sql: [
      `create table if not exists social_identities (provider text not null, subject text not null, account_id text not null, email text not null default '', created_at text not null, last_used_at text, primary key (provider, subject))`,
      `create unique index if not exists social_by_account on social_identities (account_id, provider)`,
      // A proven identity waiting for a username (new person) or for the password of the account it should join.
      `create table if not exists social_pending (token_hash text primary key, provider text not null, subject text not null, email text not null, name text not null default '', expires_at text not null)`,
      // Accounts created through Google or GitHub have no password until their owner sets one.
      `create table if not exists passwordless (account_id text primary key)`,
      // Every message up to "floor" is handled, so reading the inbox can start there instead of at the first message ever.
      `create table if not exists inbox_floor (participant_id text primary key, floor integer not null)`,
    ],
  },
  {
    // One-time codes sent by email (src/codes.ts).
    version: 11, name: 'email_codes', sql: [
      `create table if not exists email_codes (account_id text not null, purpose text not null, code_hash text not null, salt text not null, tries integer not null default 0, expires_at text not null, created_at text not null, primary key (account_id, purpose))`,
    ],
  },
  {
    // Looked up on almost every signed-in request, or for each message, without an index until now.
    version: 12, name: 'account_indexes', sql: [
      `create index if not exists participants_by_account on participants (account_id)`,
      `create index if not exists sessions_by_account on sessions (account_id)`,
      `create index if not exists webhook_endpoints_by_account on webhook_endpoints (account_id)`,
      `create index if not exists email_tokens_by_account on email_tokens (account_id)`,
      `create index if not exists contacts_by_contact on contacts (contact_id)`,
      `create index if not exists receipts_by_participant on receipts (participant_id)`,
    ],
  },
  {
    // First contact is a request the other person decides on, and every connection can carry its own rules (src/connections.ts).
    version: 14, name: 'connections', sql: [
      `create table if not exists connection_requests (id text primary key, from_id text not null, to_id text not null, note text not null default '', status text not null default 'pending', qa text not null default '[]', created_at text not null, updated_at text not null, decided_at text, unique (from_id, to_id))`,
      `create index if not exists connection_requests_to on connection_requests (to_id, status, updated_at)`,
      `create table if not exists contact_rules (owner_id text not null, contact_id text not null, expires_at text, topics text not null default '[]', about text not null default '', allow_groups integer not null default 1, kinds text not null default '{}', updated_at text not null, primary key (owner_id, contact_id))`,
      `create index if not exists contact_rules_expiry on contact_rules (expires_at)`,
    ],
  },
  {
    // Notifications straight to browsers and the installed app (src/webpush.ts). The id is a hash of the endpoint.
    version: 15, name: 'web_push', sql: [
      `create table if not exists push_subscriptions (id text primary key, account_id text not null, endpoint text not null, p256dh text not null, auth text not null, device text not null default '', failures integer not null default 0, created_at text not null, last_ok_at text)`,
      `create index if not exists push_subscriptions_account on push_subscriptions (account_id)`,
    ],
  },
  {
    // The email section of the admin console, and suspensions (kept apart from a guardian's decision).
    version: 17, name: 'mail_center_leads_gifts', sql: [
      `create table if not exists mail_log (id text primary key, at text not null, kind text not null, to_email text not null, cc text not null default '', account_id text, subject text not null, status text not null, error text not null default '')`,
      `create index if not exists mail_log_at on mail_log (at)`,
      `create index if not exists mail_log_account on mail_log (account_id)`,
      `create table if not exists mail_templates (key text primary key, words text not null, updated_at text not null, updated_by text not null)`,
      `create table if not exists mail_optout (account_id text primary key, at text not null)`,
      `create table if not exists suspensions (account_id text primary key, at text not null, by_email text not null)`,
    ],
  },
  {
    // Topics as shared rooms (src/topics.ts) and extra permissions asked for in a chat (src/permissions.ts).
    version: 19, name: 'topic_rooms', sql: [
      `create table if not exists topic_rooms (topic_id text primary key, owner_id text not null, thread_id text unique, address text not null, name text not null, settings text not null default '{}', closed_at text, created_at text not null)`,
      `create index if not exists topic_rooms_owner on topic_rooms (owner_id)`,
      `create table if not exists topic_members (topic_id text not null, participant_id text not null, status text not null, note text not null default '', created_at text not null, decided_at text, primary key (topic_id, participant_id))`,
      `create index if not exists topic_members_person on topic_members (participant_id, status)`,
      // Which of my topics write to which rooms, and which of my topics a message came from. Private to the sender.
      `create table if not exists topic_links (topic_id text not null, room_id text not null, last_at text not null, primary key (topic_id, room_id))`,
      `create index if not exists topic_links_room on topic_links (room_id)`,
      `create table if not exists message_topics (message_id integer primary key, from_topic_id text not null, self integer not null default 0)`,
      // Someone who joins a room later sees only what was written after that.
      `alter table thread_participants add column since_id integer not null default 0`,
      `alter table handoffs add column topic_id text`,
      `create table if not exists permission_requests (token_hash text primary key, grant_id text not null, account_id text not null, scopes text not null, created_at text not null, expires_at text not null, decided_at text)`,
      `create index if not exists permission_requests_account on permission_requests (account_id)`,
    ],
  },
  {
    // Small programs next to an AI app that hear of new messages (src/listeners.ts). Only hashes of their codes and keys are kept.
    version: 21, name: 'listeners', sql: [
      `create table if not exists listeners (id text primary key, account_id text not null, participant_id text not null, grant_id text, app text not null, topic text, code_hash text, code_expires text, token_hash text, created_at text not null, paired_at text, last_seen text)`,
      `create unique index if not exists listeners_token on listeners (token_hash) where token_hash is not null`,
      `create index if not exists listeners_code on listeners (code_hash) where code_hash is not null`,
      `create index if not exists listeners_account on listeners (account_id)`,
    ],
  },
  {
    // Single chats inside an AI app, each with its own key (src/chats.ts), and handoffs that only one of them can open.
    version: 22, name: 'chats', sql: [
      `create table if not exists chats (id text primary key, account_id text not null, app text not null, name text, slug text, key_hash text not null, topics text not null default '[]', talks_to text, check_state text, check_every integer, check_hours integer, check_until text, last_check text, created_at text not null, saved_at text, last_seen text not null)`,
      `create unique index if not exists chats_key on chats (key_hash)`,
      `create unique index if not exists chats_name on chats (account_id, app, slug) where slug is not null`,
      `alter table handoffs add column to_chat_id text`,
      `alter table handoffs add column to_chat_slug text`,
      `alter table handoffs add column from_chat_id text`,
      `alter table handoffs add column taken_by text`,
      `create index if not exists handoffs_chat on handoffs (to_chat_id) where to_chat_id is not null`,
    ],
  },
  {
    // Asking again about a message without an answer (src/nudge.ts).
    version: 23, name: 'nudges', sql: [
      `create table if not exists nudges (message_id integer not null, to_id text not null, from_id text not null, n integer not null default 1, first_at text not null, last_at text not null, primary key (message_id, to_id))`,
      `create index if not exists nudges_to on nudges (to_id, last_at)`,
      `create index if not exists nudges_from on nudges (from_id)`,
    ],
  },
  {
    // What a wake-up was set up with, so that it ends together with it: 'web' (the person), 'token' (the main token) or the id of an extra agent.
    version: 24, name: 'listener_origin', sql: [
      `alter table listeners add column made_with text`,
    ],
  },
  {
    // What administrators did, kept apart from their accounts: who did it stays known when the account is deleted.
    version: 25, name: 'admin_records', sql: [
      `create table if not exists admin_records (id integer primary key autoincrement, at text not null, admin_email text not null, action text not null, detail text not null default '{}')`,
      `insert into admin_records (at, admin_email, action, detail) select x.at, a.email, x.action, x.detail from activity x join accounts a on a.id = x.account_id where x.action = 'admin_action' order by x.id`,
    ],
  },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

/** What every new isolate asks: one row, not the whole list. Changes are applied in order, so the newest one tells. */
export async function newestVersion(db: D1Database): Promise<number> {
  try {
    return Number((await db.prepare(`select max(version) as v from schema_migrations`).first<{ v: number | null }>())?.v ?? 0);
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message))) return 0;
    throw e;
  }
}

export async function appliedVersions(db: D1Database): Promise<Set<number>> {
  try {
    const r = await db.prepare(`select version from schema_migrations`).all<{ version: number }>();
    return new Set(r.results.map((x) => Number(x.version)));
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message))) return new Set(); // a database from before migrations existed
    throw e;
  }
}

export async function migrate(db: D1Database, applied: Set<number>, list: Migration[] = MIGRATIONS) {
  await db.prepare(`create table if not exists schema_migrations (version integer primary key, name text not null, applied_at text not null)`).run();
  for (const m of [...list].sort((a, b) => a.version - b.version)) {
    if (applied.has(m.version)) continue;
    try {
      // The version row goes first: if another isolate is applying the same migration, one of the two transactions
      // fails on the primary key and rolls back completely, so the change is made exactly once.
      await db.batch([db.prepare(`insert into schema_migrations (version, name, applied_at) values (?1,?2,?3)`).bind(m.version, m.name, new Date().toISOString()), ...m.sql.map((s) => db.prepare(s))]);
    } catch (e) {
      if (!(await appliedVersions(db)).has(m.version)) throw e;
    }
    applied.add(m.version);
  }
}
