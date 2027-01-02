import { LATEST_VERSION, appliedVersions, migrate, newestVersion } from './migrations.js';

/** The baseline schema. Do not change it: later changes go into migrations.ts. */
const DDL = [
  `create table if not exists accounts (id text primary key, email text not null unique, pw_hash text not null, pw_salt text not null, created_at text not null)`,
  `create table if not exists sessions (id_hash text primary key, account_id text not null references accounts(id), expires_at text not null, created_at text not null)`,
  `create table if not exists participants (id text primary key, handle text not null unique, display_name text not null, kind text not null, token_hash text not null unique, disabled integer not null default 0, account_id text references accounts(id), created_at text not null)`,
  `create table if not exists policies (account_id text primary key references accounts(id), json text not null, updated_at text not null)`,
  `create table if not exists threads (id text primary key, subject text not null, status text not null default 'open', created_by text not null references participants(id), created_at text not null, updated_at text not null)`,
  `create table if not exists thread_participants (thread_id text not null references threads(id), participant_id text not null references participants(id), primary key (thread_id, participant_id))`,
  `create index if not exists tp_by_participant on thread_participants (participant_id)`,
  `create table if not exists messages (id integer primary key autoincrement, thread_id text not null references threads(id), seq integer not null, sender_id text not null references participants(id), intent text not null, body text not null, items text not null default '[]', answers text not null default '[]', deadline text, in_reply_to integer, metadata text not null default '{}', idempotency_key text, prev_hash text not null, hash text not null, created_at text not null, unique (thread_id, seq))`,
  `create unique index if not exists messages_idem on messages (sender_id, idempotency_key) where idempotency_key is not null`,
  `create index if not exists messages_by_thread on messages (thread_id, id)`,
  `create table if not exists receipts (message_id integer not null, participant_id text not null, state text not null, updated_at text not null, primary key (message_id, participant_id))`,
  `create table if not exists contacts (owner_id text not null, contact_id text not null, status text not null, created_at text not null, primary key (owner_id, contact_id))`,
  `create table if not exists activity (id integer primary key autoincrement, account_id text not null, at text not null, actor text not null, action text not null, detail text not null default '{}')`,
  `create index if not exists activity_by_account on activity (account_id, id)`,
  `create table if not exists summaries (id integer primary key autoincrement, account_id text not null, at text not null, body text not null)`,
  `create index if not exists summaries_by_account on summaries (account_id, id)`,
  `create table if not exists notify_settings (account_id text primary key references accounts(id), json text not null, updated_at text not null)`,
  `create table if not exists destinations (id text primary key, participant_id text not null references participants(id), name text not null, description text not null default '', token_hash text not null unique, created_at text not null, last_seen text, unique (participant_id, name))`,
  `create table if not exists topics (id text primary key, account_id text not null references accounts(id), slug text not null, name text not null, description text not null default '', visibility text not null default 'private', destination_id text, keywords text not null default '[]', auto_reply_enabled integer not null default 0, auto_reply_text text not null default '', close_after_auto_reply integer not null default 0, instructions text not null default '', created_at text not null, unique (account_id, slug))`,
  `create table if not exists message_routes (message_id integer not null, participant_id text not null, topic_id text, destination_id text, state text not null, claimed_by text, claimed_at text, reason text not null default '', routed_by text, created_at text not null, primary key (message_id, participant_id))`,
  `create index if not exists routes_by_participant on message_routes (participant_id, state)`,
  `create table if not exists agent_clients (participant_id text not null, destination_id text not null default '', client_name text not null, client_version text, first_seen text not null, last_seen text not null, primary key (participant_id, destination_id))`,
  `create table if not exists message_via (message_id integer primary key, platform text not null, version text)`,
  `create table if not exists receipt_via (message_id integer not null, participant_id text not null, platform text not null, primary key (message_id, participant_id))`,
  `create table if not exists topic_ext (topic_id text primary key, access text not null default 'contacts', form text not null default '[]')`,
  `create table if not exists account_plans (account_id text primary key, plan text not null default 'free', updated_at text not null, source text not null default 'default')`,
  `create table if not exists usage_counters (account_id text not null, period text not null, metric text not null, n integer not null default 0, primary key (account_id, period, metric))`,
  `create table if not exists throttle (k text not null, w integer not null, n integer not null default 0, primary key (k, w))`,
  // ---- plans and settings ----
  `create table if not exists plans (id text primary key, name text not null, tagline text not null default '', audience text not null default '', price_inr integer not null default 0, price_usd real not null default 0, highlights text not null default '[]', features text not null default '{}', public integer not null default 1, active integer not null default 1, is_default integer not null default 0, featured integer not null default 0, sort integer not null default 100, eligibility text not null default 'none', created_at text not null, updated_at text not null)`,
  `create table if not exists settings (k text primary key, v text not null, updated_at text not null)`,
  `create table if not exists account_meta (account_id text primary key, role text not null default 'user', email_verified_at text, country text not null default '', created_at text not null)`,
  `create table if not exists consents (id integer primary key autoincrement, account_id text not null, purpose text not null, version text not null, granted integer not null, at text not null, ip_hash text, user_agent text)`,
  `create index if not exists consents_by_account on consents (account_id, purpose, id)`,
  `create table if not exists request_log (id integer primary key autoincrement, at text not null, method text not null, route text not null, status integer not null, ms integer not null, db_ms integer not null default 0, db_q integer not null default 0, account_id text, country text)`,
  `create index if not exists request_log_at on request_log (at)`,
  `create table if not exists error_log (id integer primary key autoincrement, at text not null, route text not null, code text not null, message text not null, stack text not null default '', account_id text)`,
  `create index if not exists error_log_at on error_log (at)`,
  `create table if not exists email_tokens (token_hash text primary key, account_id text not null, purpose text not null, expires_at text not null, used_at text, created_at text not null)`,
  `create table if not exists counters (k text primary key, n integer not null default 0)`,
  // ---- v2: developer platform ----
  `create table if not exists api_keys (id text primary key, account_id text not null, name text not null, prefix text not null, key_hash text not null unique, scopes text not null default '[]', expires_at text, last_used_at text, revoked_at text, created_at text not null)`,
  `create index if not exists api_keys_by_account on api_keys (account_id)`,
  `create table if not exists webhook_endpoints (id text primary key, account_id text not null, url text not null, description text not null default '', events text not null default '[]', secret text not null, active integer not null default 1, created_at text not null, updated_at text not null)`,
  `create table if not exists webhook_deliveries (id text primary key, endpoint_id text not null, account_id text not null, event text not null, payload text not null, status text not null, attempts integer not null default 0, response_status integer, error text, created_at text not null, delivered_at text)`,
  `create index if not exists webhook_deliveries_by_endpoint on webhook_deliveries (endpoint_id, created_at)`,
  // ---- v2: messaging ----
  `create table if not exists read_positions (thread_id text not null, participant_id text not null, delivered_upto integer not null default 0, delivered_at text, read_upto integer not null default 0, read_at text, seen_upto integer not null default 0, seen_at text, primary key (thread_id, participant_id))`,
  `create table if not exists presence (account_id text primary key, json text not null, updated_at text not null)`,
  `create table if not exists ooo_replies (thread_id text not null, participant_id text not null, day text not null, primary key (thread_id, participant_id, day))`,
  `create table if not exists handoffs (id text primary key, account_id text not null, participant_id text not null, from_agent text not null, to_agent text not null, title text not null, summary text not null, body text not null, transcript text not null default '', redactions integer not null default 0, size integer not null default 0, created_at text not null, expires_at text not null, loaded_at text, revoked_at text)`,
  `create index if not exists handoffs_by_account on handoffs (account_id, created_at)`,
  `create index if not exists messages_by_sender on messages (sender_id, created_at)`,
  `create index if not exists messages_by_created on messages (created_at)`,
  `create index if not exists activity_at on activity (at)`,
  `create index if not exists accounts_created on accounts (created_at)`,
  `create index if not exists threads_created on threads (created_at)`,
];

const ready = new WeakMap<object, Promise<void>>();

/**
 * Brings the database up to date on first use per isolate: the baseline tables, then any migration not applied yet.
 * Idempotent, so no separate step is needed at deploy time. An up-to-date database costs one small query.
 */
export function ensureSchema(db: D1Database): Promise<void> {
  const key = (db as any).__base ?? db;
  let p = ready.get(key);
  if (!p) {
    p = (async () => {
      if ((await newestVersion(db)) >= LATEST_VERSION) return;
      const applied = await appliedVersions(db);
      if (!applied.has(1)) await db.batch(DDL.map((s) => db.prepare(s)));
      await migrate(db, applied);
    })();
    p.catch(() => ready.delete(key));
    ready.set(key, p);
  }
  return p;
}

/**
 * Fixed-window counter. Returns true if the caller is still within `max` hits in the current window.
 * Used for login/signup/auth-failure limits (no extra Cloudflare product needed).
 */
export async function hit(db: D1Database, key: string, max: number, windowSec: number): Promise<boolean> {
  const nowSec = Math.floor(Date.now() / 1000);
  const w = Math.floor(nowSec / windowSec) * windowSec; // window start, in epoch seconds
  const row = await db.prepare(`insert into throttle (k, w, n) values (?1, ?2, 1) on conflict (k, w) do update set n = n + 1 returning n`).bind(key, w).first<{ n: number }>();
  if (Math.random() < 0.01) await db.prepare(`delete from throttle where w < ?1`).bind(nowSec - 2 * 86400).run(); // opportunistic cleanup
  return (row?.n ?? 0) <= max;
}

/** Gives one back, for something that did not happen after all. */
export async function unhit(db: D1Database, key: string, windowSec: number) {
  await db.prepare(`update throttle set n = n - 1 where k = ?1 and w = ?2 and n > 0`).bind(key, Math.floor(Math.floor(Date.now() / 1000) / windowSec) * windowSec).run();
}

/** Reads the current counter without incrementing it. */
export async function over(db: D1Database, key: string, max: number, windowSec: number): Promise<boolean> {
  const w = Math.floor(Math.floor(Date.now() / 1000) / windowSec) * windowSec;
  const row = await db.prepare(`select n from throttle where k = ?1 and w = ?2`).bind(key, w).first<{ n: number }>();
  return (row?.n ?? 0) >= max;
}
