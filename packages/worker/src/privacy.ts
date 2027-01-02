/**
 * Consent records for India's Digital Personal Data Protection Act, 2023 (and GDPR-style rights).
 * Every grant or withdrawal is appended (never overwritten), with the notice version and a keyed hash of the IP (gone when the account is erased), so the operator
 * can show when and to what a person consented. Withdrawal of the core consent means the account is erased.
 */
import type { AppCtx } from './auth.js';
import { hmacHex, nowIso, sha256Hex } from './util.js';

export const NOTICE_VERSION = '2027-01-02';
export const PURPOSES = [
  { key: 'terms_and_privacy', label: 'Terms of Service and Privacy Notice', required: true, description: 'Needed to create and run your account.' },
  { key: 'service_communication', label: 'Service emails', required: true, description: 'Security, billing and account emails. Cannot be turned off while you have an account.' },
  { key: 'marketing_emails', label: 'Product news', required: false, description: 'Occasional updates about new features. Optional; change any time.' },
] as const;

export async function recordConsent(c: AppCtx, accountId: string, purpose: string, granted: boolean, version?: string) {
  const ip = c.req.header('cf-connecting-ip') ?? '';
  await c.env.DB.prepare(`insert into consents (account_id, purpose, version, granted, at, ip_hash, user_agent) values (?1,?2,?3,?4,?5,?6,?7)`)
    .bind(accountId, purpose, version ?? NOTICE_VERSION, granted ? 1 : 0, nowIso(), ip ? (c.env.SETTINGS_KEY ? await hmacHex(c.env.SETTINGS_KEY, 'consent-ip:' + ip) : await sha256Hex('ip:' + ip)).slice(0, 32) : null, (c.req.header('user-agent') ?? '').slice(0, 200)).run();
}

/** Current state per purpose (latest record wins) plus the full history. */
export async function consentState(db: D1Database, accountId: string) {
  const rows = (await db.prepare(`select purpose, version, granted, at from consents where account_id = ?1 order by id`).bind(accountId).all<any>()).results;
  const current: Record<string, { granted: boolean; at: string; version: string }> = {};
  for (const r of rows) current[r.purpose] = { granted: !!r.granted, at: r.at, version: r.version };
  return { notice_version: NOTICE_VERSION, purposes: PURPOSES.map((p) => ({ ...p, ...(current[p.key] ?? { granted: false, at: null, version: null }) })), history: rows };
}
