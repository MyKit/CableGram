/**
 * Accounts of people under 18 (DPDP Act 2023, section 9): the account stays switched off until a parent or lawful
 * guardian has consented and, by default, a person at the operator has checked who that guardian is.
 *
 * An emailed link proves only that someone reads that mailbox. The DPDP Rules ask for reasonable proof that the
 * guardian is an identifiable adult, so `review: manual` (the default) needs an administrator to record how that was
 * checked. `review: email` accepts the link alone and should be used only on legal advice.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env, Vars } from './env.js';
import { safeBaseUrl } from './env.js';
import type { AppCtx } from './auth.js';
import { hit } from './db.js';
import { logActivity } from './core.js';
import { sendTemplate } from './email.js';
import { eraseAccount } from './erase.js';
import { NOTICE_VERSION, recordConsent } from './privacy.js';
import { loadBrand, loadSetting } from './settings.js';
import { HttpError, nowIso, randomToken, sha256Hex, untilNext } from './util.js';

export const GuardianSettings = z.object({ review: z.enum(['manual', 'email']).default('manual') });
export const loadGuardianSettings = async (db: D1Database) => { const p = GuardianSettings.safeParse((await loadSetting(db, 'guardian')) ?? {}); return p.success ? p.data : GuardianSettings.parse({}); };
export type GuardianStatus = 'pending' | 'confirmed' | 'approved' | 'refused' | 'withdrawn';
const PURGE_DAYS = 30;

export const guardianOf = (db: D1Database, accountId: string) => db.prepare(`select status, guardian_email, guardian_name, relationship, created_at, confirmed_at, decided_at from guardian_consents where account_id = ?1`).bind(accountId).first<any>();
/** The account is held back by this flow (as opposed to suspended by an administrator). */
export const guardianHolds = async (db: D1Database, accountId: string) => { const g = await guardianOf(db, accountId); return !!g && g.status !== 'approved'; };

async function mail(c: { env: Env }, base: string, to: string, handle: string, token: string) {
  await sendTemplate(c.env, 'guardian', to, { vars: { days: String(PURGE_DAYS) }, extra: { actionUrl: `${base}/guardian?token=${encodeURIComponent(token)}`, actionNote: 'Keep this email: the same button lets you withdraw your permission later.', facts: [['Their username', '@' + handle]] } });
}

export async function startGuardianConsent(c: AppCtx, accountId: string, participantId: string, handle: string, guardianEmail: string) {
  const token = randomToken('g_');
  await c.env.DB.batch([
    c.env.DB.prepare(`insert into guardian_consents (account_id, guardian_email, token_hash, status, created_at) values (?1,?2,?3,'pending',?4)`).bind(accountId, guardianEmail, await sha256Hex(token), nowIso()),
    c.env.DB.prepare(`update participants set disabled = 1 where id = ?1`).bind(participantId),
  ]);
  await mail(c, safeBaseUrl(c), guardianEmail, handle, token);
}
export async function resendGuardian(c: AppCtx, accountId: string, handle: string, newEmail: string | undefined, ownEmail: string) {
  const g = await guardianOf(c.env.DB, accountId);
  if (!g || g.status !== 'pending') throw new HttpError(409, 'not_pending', 'there is no request waiting for a guardian');
  if (!(await hit(c.env.DB, `guardian:${accountId}`, 3, 86400))) throw new HttpError(429, 'too_many_requests', 'you can ask three times a day', untilNext(86400));
  const to = newEmail ?? g.guardian_email;
  if (to === ownEmail) throw new HttpError(422, 'guardian_email', 'use your parent or guardian\'s own email address, not yours');
  const token = randomToken('g_');
  await c.env.DB.prepare(`update guardian_consents set token_hash = ?2, guardian_email = ?3 where account_id = ?1`).bind(accountId, await sha256Hex(token), to).run();
  await mail(c, safeBaseUrl(c), to, handle, token);
}

async function approve(db: D1Database, accountId: string, by: string, method: string) {
  await db.batch([
    db.prepare(`update guardian_consents set status = 'approved', decided_at = ?2, decided_by = ?3, method = ?4 where account_id = ?1`).bind(accountId, nowIso(), by, method),
    // A guardian's yes does not lift a suspension by an administrator.
    db.prepare(`update participants set disabled = 0 where account_id = ?1 and not exists (select 1 from suspensions where account_id = ?1)`).bind(accountId),
  ]);
  await logActivity(db, accountId, 'system', 'guardian_consent_approved', { method });
}
/** Off at once: no messages in or out, every connected app cut off. The person can still sign in to export or delete. */
async function stop(db: D1Database, accountId: string, status: 'refused' | 'withdrawn', by: string, note = '') {
  await db.batch([
    db.prepare(`update guardian_consents set status = ?2, decided_at = ?3, decided_by = ?4, method = ?5 where account_id = ?1`).bind(accountId, status, nowIso(), by, note),
    db.prepare(`update participants set disabled = 1 where account_id = ?1`).bind(accountId),
  ]);
  await logActivity(db, accountId, 'system', 'guardian_consent_' + status, {});
}

// ---- operator review -----------------------------------------------------------------------------------------------
export async function listGuardians(db: D1Database, status: string) {
  return (await db.prepare(`select g.account_id, a.email, p.handle, g.guardian_email, g.guardian_name, g.relationship, g.status, g.method, g.created_at, g.confirmed_at, g.decided_at, g.decided_by from guardian_consents g join accounts a on a.id = g.account_id left join participants p on p.account_id = a.id where (?1 = 'all' or g.status = ?1) order by g.created_at desc limit 200`).bind(status).all<any>()).results;
}
export async function decideGuardian(db: D1Database, env: Partial<Env>, accountId: string, approveIt: boolean, note: string, admin: string) {
  const g = await guardianOf(db, accountId);
  if (!g || g.status !== 'confirmed') throw new HttpError(409, 'not_confirmed', 'the guardian has not given permission yet, or this was already decided');
  if (approveIt) await approve(db, accountId, admin, note); else await stop(db, accountId, 'refused', admin, note);
  const acct = await db.prepare(`select email from accounts where id = ?1`).bind(accountId).first<{ email: string }>();
  for (const to of new Set([g.guardian_email, acct?.email].filter(Boolean) as string[])) await sendTemplate(env, approveIt ? 'guardian_yes' : 'guardian_no', to, { accountId });
}
/** Daily: data of children nobody consented for is not kept. */
export async function purgeGuardianless(db: D1Database, now = Date.now()) {
  const cut = new Date(now - PURGE_DAYS * 86400_000).toISOString();
  const rows = (await db.prepare(`select account_id from guardian_consents where (status = 'pending' and created_at < ?1) or (status in ('refused','withdrawn') and decided_at < ?1) limit 50`).bind(cut).all<{ account_id: string }>()).results;
  for (const r of rows) await eraseAccount(db, r.account_id);
  return rows.length;
}

// ---- the guardian's page (no account needed; the emailed token is the key) -----------------------------------------
export const guardianSite = new Hono<Vars>();
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
async function show(c: any, inner: string, status = 200) {
  const brand = await loadBrand(c.env.DB, c.env);
  return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Guardian permission | ${esc(brand.name)}</title><link rel="stylesheet" href="/site.css"></head><body><main class="consent-page"><div class="card">${inner.replaceAll('{{brand}}', esc(brand.name))}</div></main></body></html>`, status, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
}
const byToken = async (c: any, token: string) => c.env.DB.prepare(`select g.*, p.handle from guardian_consents g join participants p on p.account_id = g.account_id where g.token_hash = ?1`).bind(await sha256Hex(token)).first() as Promise<any>;
const BAD_LINK = '<h3>This link does not work</h3><p>It may have been replaced by a newer email, or the account was erased.</p>';

guardianSite.get('/guardian', async (c) => {
  const token = c.req.query('token') ?? '', g = await byToken(c, token);
  if (!g) return show(c, BAD_LINK, 404);
  const hidden = `<input type="hidden" name="token" value="${esc(token)}">`;
  if (g.status === 'refused' || g.status === 'withdrawn') return show(c, `<h3>No permission</h3><p>The account of @${esc(g.handle)} is switched off and will be erased.</p>`);
  if (g.status !== 'pending') return show(c, `<h3>You gave permission for @${esc(g.handle)}</h3><p>${g.status === 'approved' ? 'The account is active.' : 'We may contact you to confirm who you are. The account stays off until then.'}</p><p>You can withdraw at any time. The account is then switched off at once and erased after ${PURGE_DAYS} days.</p><form method="post" action="/guardian">${hidden}<div class="cta-row"><button class="btn ghost" name="decision" value="withdraw">Withdraw my permission</button></div></form>`);
  return show(c, `<h3>May @${esc(g.handle)} use {{brand}}?</h3>
<p>They told us they are under 18 and that you are their parent or lawful guardian. {{brand}} lets a person's AI assistant exchange messages with other people's assistants, including people you may not know once your child approves them.</p>
<p><b>What we would process:</b> their email address, username, messages, contacts and an activity log, only to run the service. No advertising, no behavioural tracking and no training on their content. Read the <a href="/privacy" target="_blank" rel="noopener">Privacy Notice</a> and <a href="/terms" target="_blank" rel="noopener">Terms</a>.</p>
<form method="post" action="/guardian">${hidden}
<label class="stack">Your full name <input name="name" required maxlength="120" autocomplete="name"></label>
<label class="stack">You are their <select name="relationship"><option value="parent">parent</option><option value="guardian">lawful guardian</option></select></label>
<label><input type="checkbox" name="adult" value="yes"> <span>I am 18 or older, I am their parent or lawful guardian, and I consent to this processing for them.</span></label>
<div class="cta-row"><button class="btn ghost" name="decision" value="refuse" formnovalidate>I do not give permission</button><button class="btn primary" name="decision" value="allow">Give permission</button></div></form>`);
});
guardianSite.post('/guardian', async (c) => {
  const f = await c.req.parseBody(), get = (k: string) => (typeof f[k] === 'string' ? (f[k] as string).trim() : '');
  const g = await byToken(c, get('token')), db = c.env.DB;
  if (!g) return show(c, BAD_LINK, 404);
  const decision = get('decision');
  if (decision === 'withdraw' && ['confirmed', 'approved'].includes(g.status)) {
    await stop(db, g.account_id, 'withdrawn', 'guardian');
    await recordConsent(c as unknown as AppCtx, g.account_id, 'guardian_consent', false);
    return show(c, `<h3>Permission withdrawn</h3><p>The account of @${esc(g.handle)} is off and will be erased after ${PURGE_DAYS} days.</p>`);
  }
  if (g.status !== 'pending') return c.redirect('/guardian?token=' + encodeURIComponent(get('token')), 303);
  if (decision === 'refuse') { await stop(db, g.account_id, 'refused', 'guardian'); return show(c, `<h3>Understood</h3><p>The account of @${esc(g.handle)} stays off and will be erased.</p>`); }
  if (decision !== 'allow' || get('adult') !== 'yes' || get('name').length < 3 || get('name').length > 120) return show(c, '<h3>Something is missing</h3><p>Enter your full name and tick the box to give permission. Go back to try again.</p>', 422);
  await db.prepare(`update guardian_consents set status = 'confirmed', guardian_name = ?2, relationship = ?3, confirmed_at = ?4, notice_version = ?5 where account_id = ?1 and status = 'pending'`).bind(g.account_id, get('name'), get('relationship') === 'guardian' ? 'guardian' : 'parent', nowIso(), NOTICE_VERSION).run();
  await recordConsent(c as unknown as AppCtx, g.account_id, 'guardian_consent', true);
  if ((await loadGuardianSettings(db)).review === 'email') { await approve(db, g.account_id, 'guardian', 'email link'); return show(c, `<h3>Thank you</h3><p>The account of @${esc(g.handle)} is now active.</p>`); }
  return show(c, `<h3>Thank you</h3><p>We may contact you to confirm who you are. The account of @${esc(g.handle)} stays off until then.</p>`);
});
