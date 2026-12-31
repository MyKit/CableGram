/**
 * Six-digit codes sent by email, to confirm an address and to sign in without a password. One code per account and purpose,
 * ten minutes, five tries; asking again replaces it. The number of codes and of tries per account is limited as well, so
 * guessing stays hopeless.
 */
import { hit } from './db.js';
import { b64url, nowIso, safeEqual, sha256Hex } from './util.js';

export type Purpose = 'verify' | 'login';
export const CODE_MINUTES = 10;
const TRIES = 5;

const digits = () => { const a = new Uint32Array(1); do crypto.getRandomValues(a); while (a[0]! >= 4_294_000_000); return String(a[0]! % 1_000_000).padStart(6, '0'); };
const hash = (accountId: string, purpose: Purpose, salt: string, code: string) => sha256Hex(`${accountId}|${purpose}|${salt}|${code}`);

export async function issueCode(db: D1Database, accountId: string, purpose: Purpose): Promise<string> {
  const code = digits(), salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
  await db.prepare(`insert into email_codes (account_id, purpose, code_hash, salt, tries, expires_at, created_at) values (?1,?2,?3,?4,0,?5,?6)
    on conflict (account_id, purpose) do update set code_hash = excluded.code_hash, salt = excluded.salt, tries = 0, expires_at = excluded.expires_at, created_at = excluded.created_at`)
    .bind(accountId, purpose, await hash(accountId, purpose, salt, code), salt, new Date(Date.now() + CODE_MINUTES * 60_000).toISOString(), nowIso()).run();
  return code;
}

/** True once per code. The try is counted before the comparison, so parallel guesses gain nothing. */
export async function useCode(db: D1Database, accountId: string, purpose: Purpose, code: string, from = 'local'): Promise<boolean> {
  // Tries without a code to guess cost nothing, and each network has its own share, so a stranger cannot use up the owner's.
  if (!(await db.prepare(`select 1 as x from email_codes where account_id = ?1 and purpose = ?2 and tries < ?3 and expires_at > ?4`).bind(accountId, purpose, TRIES, nowIso()).first())) return false;
  if (!(await hit(db, `code:${accountId}:${from}`, 20, 86_400)) || !(await hit(db, `code:${accountId}`, 300, 86_400))) return false;
  const r = await db.prepare(`update email_codes set tries = tries + 1 where account_id = ?1 and purpose = ?2 and tries < ?3 and expires_at > ?4 returning code_hash, salt`).bind(accountId, purpose, TRIES, nowIso()).first<{ code_hash: string; salt: string }>();
  if (!r || !safeEqual(r.code_hash, await hash(accountId, purpose, r.salt, code))) return false;
  return !!(await db.prepare(`delete from email_codes where account_id = ?1 and purpose = ?2 and code_hash = ?3`).bind(accountId, purpose, r.code_hash).run()).meta.changes;
}
