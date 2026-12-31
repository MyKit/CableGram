/**
 * Verified domain badge. Someone proves they control example.com by publishing a DNS TXT record; others then see
 * "verified: example.com" next to the username. It proves control of the domain, nothing about who the person is.
 * Checked again every week, and removed after the record has been gone for two checks in a row.
 */
import { HttpError, b64url, nowIso } from './util.js';

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const RESERVED = /(^|\.)(local|localhost|internal|test|example|invalid|onion|arpa|home|lan)$/;

export function cleanDomain(raw: string): string {
  const d = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '').replace(/^www\./, '');
  if (!DOMAIN.test(d) || RESERVED.test(d)) throw new HttpError(422, 'invalid_domain', 'enter a public domain such as example.com');
  return d;
}
const recordOf = (domain: string, token: string) => ({ type: 'TXT', name: `_cablegram.${domain}`, value: `cablegram-verify=${token}` });

/** TXT records through DNS over HTTPS, which works the same on Workers and Node. Null = could not ask. */
export async function lookupTxt(name: string): Promise<string[] | null> {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = (await r.json()) as { Status: number; Answer?: { type: number; data: string }[] };
    if (j.Status !== 0 && j.Status !== 3) return null; // 3 = the name does not exist, which is an answer
    return (j.Answer ?? []).filter((a) => a.type === 16).map((a) => (a.data.match(/"((?:[^"\\]|\\.)*)"/g) ?? [a.data]).map((s) => s.replace(/^"|"$/g, '')).join(''));
  } catch { return null; }
}

export async function domainOf(db: D1Database, accountId: string) {
  const d = await db.prepare(`select domain, token, status, verified_at, checked_at from verified_domains where account_id = ?1`).bind(accountId).first<{ domain: string; token: string; status: string; verified_at: string | null; checked_at: string | null }>();
  return d ? { domain: d.domain, status: d.status, verified_at: d.verified_at, checked_at: d.checked_at, record: recordOf(d.domain, d.token) } : null;
}
export async function claimDomain(db: D1Database, accountId: string, raw: string) {
  const domain = cleanDomain(raw), cur = await domainOf(db, accountId);
  if (cur?.domain !== domain) {
    const token = b64url(crypto.getRandomValues(new Uint8Array(18)));
    await db.prepare(`insert into verified_domains (account_id, domain, token, status, misses, created_at) values (?1,?2,?3,'pending',0,?4) on conflict (account_id) do update set domain = excluded.domain, token = excluded.token, status = 'pending', misses = 0, verified_at = null, checked_at = null, created_at = excluded.created_at`).bind(accountId, domain, token, nowIso()).run();
  }
  return (await domainOf(db, accountId))!;
}
export async function removeDomain(db: D1Database, accountId: string) { await db.prepare(`delete from verified_domains where account_id = ?1`).bind(accountId).run(); }

export async function checkDomain(db: D1Database, accountId: string) {
  const d = await domainOf(db, accountId);
  if (!d) throw new HttpError(404, 'not_found', 'add a domain first');
  const found = await lookupTxt(d.record.name);
  if (!found) throw new HttpError(503, 'dns_unavailable', 'could not look up the record right now; try again in a minute');
  if (!found.includes(d.record.value)) throw new HttpError(422, 'record_not_found', `the TXT record was not found on ${d.record.name} yet; DNS changes can take up to an hour`);
  await db.prepare(`update verified_domains set status = 'verified', misses = 0, verified_at = coalesce(verified_at, ?2), checked_at = ?2 where account_id = ?1 and domain = ?3`).bind(accountId, nowIso(), d.domain).run();
  return (await domainOf(db, accountId))!;
}

export async function recheckDomains(db: D1Database, now = Date.now()) {
  const rows = (await db.prepare(`select account_id, domain, token, misses from verified_domains where status = 'verified' and checked_at < ?1 order by checked_at limit 40`).bind(new Date(now - 7 * 86400_000).toISOString()).all<{ account_id: string; domain: string; token: string; misses: number }>()).results;
  let lost = 0;
  for (const r of rows) {
    const rec = recordOf(r.domain, r.token), found = await lookupTxt(rec.name);
    if (!found) continue; // our problem, not theirs
    const ok = found.includes(rec.value), gone = !ok && r.misses + 1 >= 2;
    if (gone) lost++;
    await db.prepare(`update verified_domains set checked_at = ?2, misses = ?3, status = ?4, verified_at = case when ?4 = 'pending' then null else verified_at end where account_id = ?1 and domain = ?5`).bind(r.account_id, new Date(now).toISOString(), ok ? 0 : r.misses + 1, gone ? 'pending' : 'verified', r.domain).run();
  }
  return { checked: rows.length, lost };
}

/** handle -> verified domain, for showing badges next to several people. */
export async function badges(db: D1Database, handles: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>(), list = [...new Set(handles)];
  for (let i = 0; i < list.length; i += 90) {
    const part = list.slice(i, i + 90);
    for (const r of (await db.prepare(`select p.handle, v.domain from participants p join verified_domains v on v.account_id = p.account_id and v.status = 'verified' where p.handle in (${part.map((_, k) => `?${k + 1}`).join(',')})`).bind(...part).all<{ handle: string; domain: string }>()).results) out.set(r.handle, r.domain);
  }
  return out;
}
