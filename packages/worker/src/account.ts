import { safeBaseUrl } from './env.js';
/** Email verification and password reset with single-use, expiring, hashed tokens. */
import { getCookie, setCookie } from 'hono/cookie';
import { clientIp, sessionCookie, type AppCtx } from './auth.js';
import { hit } from './db.js';
import { waitUntilOf } from './auth.js';
import { CODE_MINUTES, issueCode, useCode } from './codes.js';
import { canSendEmail, sendEmail, sendTemplate } from './email.js';
import { loadBrand, loadSecurity } from './settings.js';
import { HttpError, hashPassword, network, nowIso, randomToken, sha256Hex, safeError } from './util.js';

const base = (c: AppCtx) => safeBaseUrl(c);

async function issue(c: AppCtx, accountId: string, purpose: 'verify' | 'reset', ttlMin: number) {
  const token = randomToken('t_');
  await c.env.DB.prepare(`insert into email_tokens (token_hash, account_id, purpose, expires_at, created_at) values (?1,?2,?3,?4,?5)`).bind(await sha256Hex(token), accountId, purpose, new Date(Date.now() + ttlMin * 60_000).toISOString(), nowIso()).run();
  return token;
}

async function consume(db: D1Database, token: string, purpose: string) {
  const th = await sha256Hex(token);
  // Checked and used up in one statement, so two requests with the same link cannot both succeed.
  const r = await db.prepare(`update email_tokens set used_at = ?3 where token_hash = ?1 and purpose = ?2 and used_at is null and expires_at > ?3 returning account_id`).bind(th, purpose, nowIso()).first<{ account_id: string }>();
  if (!r) throw new HttpError(400, 'invalid_token', 'this link is invalid or has expired');
  return r.account_id;
}

/**
 * Everything that lets anybody into an account, except the password. For a reset, for a new password, and when the owner of a
 * mailbox takes over an account somebody else created with it. `keep`: the session that asked for it. Also everything that
 * carries messages out by itself: an address somebody else typed there would go on listening. Nothing of it is deleted, so
 * the owner can look at it and switch it on again.
 * `social`: every Google or GitHub sign-in goes. Otherwise the one with the address of the account stays: it is the owner's.
 */
export async function cutOff(db: D1Database, accountId: string, o: { keep?: string; social?: boolean } = {}) {
  const ts = nowIso(), agents = (await db.prepare(`select d.id from destinations d join participants p on p.id = d.participant_id where p.account_id = ?1`).bind(accountId).all<{ id: string }>()).results;
  // A token that matches nothing: the app has to be connected again.
  const dead = () => 'off:' + randomToken('');
  const off = [`exists (select 1 from webhook_endpoints where account_id = ?1 and active = 1)`, `exists (select 1 from notify_settings where account_id = ?1 and json_extract(json, '$.enabled') = 1)`];
  return [
    db.prepare(`insert into activity (account_id, at, actor, action, detail) select ?1,?2,'system','outgoing_switched_off','{}' where ${off.join(' or ')}`).bind(accountId, ts),
    db.prepare(`update webhook_endpoints set active = 0, updated_at = ?2 where account_id = ?1 and active = 1`).bind(accountId, ts),
    db.prepare(`update notify_settings set json = json_set(json, '$.enabled', json('false')) where account_id = ?1`).bind(accountId),
    db.prepare(`delete from sessions where account_id = ?1 and id_hash <> ?2`).bind(accountId, o.keep ?? ''),
    db.prepare(`delete from push_subscriptions where account_id = ?1`).bind(accountId),
    db.prepare(`delete from listeners where account_id = ?1`).bind(accountId),
    db.prepare(`delete from oauth_tokens where grant_id in (select id from oauth_grants where account_id = ?1)`).bind(accountId),
    db.prepare(`delete from oauth_codes where account_id = ?1`).bind(accountId),
    db.prepare(`update oauth_grants set revoked_at = coalesce(revoked_at, ?2) where account_id = ?1`).bind(accountId, ts),
    db.prepare(`update api_keys set revoked_at = coalesce(revoked_at, ?2) where account_id = ?1`).bind(accountId, ts),
    db.prepare(`update participants set token_hash = ?2 where account_id = ?1 and kind <> 'service'`).bind(accountId, dead()),
    ...agents.map((d) => db.prepare(`update destinations set token_hash = ?2 where id = ?1`).bind(d.id, dead())),
    db.prepare(`update email_tokens set used_at = ?2 where account_id = ?1 and purpose = 'reset' and used_at is null`).bind(accountId, ts),
    db.prepare(`delete from email_codes where account_id = ?1`).bind(accountId),
    db.prepare(`delete from social_identities where account_id = ?1${o.social ? '' : ' and lower(email) <> (select lower(email) from accounts where id = ?1)'}`).bind(accountId),
  ];
}
/** The password typed at sign-up may be a stranger's. Without a new one the account has none, and codes by email open it. */
async function takeOver(db: D1Database, accountId: string, password?: string) {
  const pw = await hashPassword(password ?? randomToken('none_'));
  await db.batch([
    db.prepare(`update accounts set pw_hash = ?2, pw_salt = ?3 where id = ?1`).bind(accountId, pw.hash, pw.salt),
    password ? db.prepare(`delete from passwordless where account_id = ?1`).bind(accountId) : db.prepare(`insert or ignore into passwordless (account_id) values (?1)`).bind(accountId),
    ...(await cutOff(db, accountId, { social: true })),
  ]);
  await markVerified(db, accountId);
}

const signupCookie = (c: AppCtx) => { const { secure } = sessionCookie(c); return { name: secure ? '__Host-signup' : 'signup', secure }; };
/** Remembers which browser signed up, so that confirming the address there needs nothing more. */
export async function rememberSignup(c: AppCtx, accountId: string) {
  const token = randomToken('b_'), { name, secure } = signupCookie(c);
  await c.env.DB.prepare(`insert into email_tokens (token_hash, account_id, purpose, expires_at, created_at) values (?1,?2,'browser',?3,?4)`).bind(await sha256Hex(token), accountId, new Date(Date.now() + 48 * 3600_000).toISOString(), nowIso()).run();
  setCookie(c, name, token, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 48 * 3600 });
}
/** The account that was created in this browser and is waiting for its address to be confirmed. */
async function signedUpHere(c: AppCtx) {
  const t = getCookie(c, signupCookie(c).name); if (!t) return null;
  return (await c.env.DB.prepare(`select account_id from email_tokens where token_hash = ?1 and purpose = 'browser' and expires_at > ?2`).bind(await sha256Hex(t), nowIso()).first<{ account_id: string }>())?.account_id ?? null;
}
/**
 * Confirms an address. The browser that signed up (or is signed in) needs only the code or the link. Anywhere else the person
 * chooses the password now: they own the mailbox, but the password on file may have been typed by somebody else.
 */
export async function confirmAddress(c: AppCtx, by: { token: string } | { email: string; code: string }, password: string | undefined, signedIn: string | null) {
  const db = c.env.DB, here = [await signedUpHere(c), signedIn].filter(Boolean);
  const known = 'token' in by ? await db.prepare(`select account_id as id from email_tokens where token_hash = ?1 and purpose = 'verify' and used_at is null and expires_at > ?2`).bind(await sha256Hex(by.token), nowIso()).first<{ id: string }>() : await db.prepare(`select id from accounts where email = ?1`).bind(by.email).first<{ id: string }>();
  if ('token' in by && !known) throw new HttpError(400, 'invalid_token', 'this link is invalid or has expired');
  const same = !!known && here.includes(known.id);
  // Asked before the code is tried, and for unknown addresses too, so it says nothing about who has an account.
  if (!same && !password && !(known && (await isEmailVerified(db, known.id)) && 'token' in by)) throw new HttpError(409, 'choose_password', 'choose a password to finish: this is not the browser you signed up in');
  if (!known || ('code' in by && ((await isEmailVerified(db, known.id)) || !(await useCode(db, known.id, 'verify', by.code, clientIp(c)))))) throw wrongCode();
  if ('token' in by) await consume(db, by.token, 'verify');
  if (await isEmailVerified(db, known.id)) return known.id;
  if (same) await markVerified(db, known.id); else await takeOver(db, known.id, password);
  return known.id;
}

/** When and roughly where a request came from, so that the owner can tell whether it was theirs. Cloudflare supplies the place. */
function asked(c: AppCtx): [string, string][] {
  const cf = ((c.req.raw as any).cf ?? {}) as { city?: string; country?: string; timezone?: string }, now = new Date();
  const at = (timeZone: string) => new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(now);
  let when: string; try { when = at(cf.timezone || 'UTC'); } catch { when = at('UTC'); }
  let land = cf.country ?? ''; try { land = land && (new Intl.DisplayNames(['en'], { type: 'region' }).of(land) ?? land); } catch { /* the code will do */ }
  const where = [cf.city, land].filter(Boolean).join(', ');
  return [['Requested', when], ...(where ? [['Near', `${where} (approximate)`] as [string, string]] : [])];
}

/** Resolves to whether the mail was handed to the provider. */
export async function sendVerificationEmail(c: AppCtx, accountId: string, email: string) {
  const token = await issue(c, accountId, 'verify', 60 * 48);
  const code = await issueCode(c.env.DB, accountId, 'verify');
  const me = await c.env.DB.prepare(`select handle from participants where account_id = ?1 and kind <> 'service' limit 1`).bind(accountId).first<{ handle: string }>(), site = base(c);
  return sendTemplate(c.env, 'verify', email, { accountId, vars: { code }, extra: {
    code, codeNote: `Works once, for ${CODE_MINUTES} minutes`, preview: `Enter it within ${CODE_MINUTES} minutes to finish creating your account.`,
    actionUrl: `${site}/verify-email?token=${encodeURIComponent(token)}`, actionNote: 'Closed the page? This button does the same and works for 48 hours.',
    facts: [...(me ? [['Username', '@' + me.handle] as [string, string]] : []), ['Email', email], ...asked(c)],
    steps: { title: 'What to do next', items: [
      { label: 'Connect your AI app', url: `${site}/app#/settings/connect`, text: 'Claude, ChatGPT, Gemini, Copilot and others. It takes about a minute.' },
      { label: 'Set your rules', url: `${site}/app/classic#/scope`, text: 'Decide what your agent may answer alone and what needs your approval.' },
      { label: 'Send your first message', url: `${site}/app#/chats`, text: 'Write to anyone by username. Their agent can reply even while they are away.' },
    ] },
  } });
}

/** True when this account has to confirm its email before anyone can sign in to it. */
export const mustVerifyEmail = async (c: AppCtx, accountId: string) => !(await isEmailVerified(c.env.DB, accountId)) && (await loadSecurity(c.env.DB, c.env)).require_email_verification;

/** False when a confirmation is required and this server has no way to send it. */
export const canConfirmByEmail = async (env: AppCtx['env']) => (await canSendEmail(env)) || env.ENVIRONMENT !== 'production' || !(await loadSecurity(env.DB, env)).require_email_verification;

/** Work that must not show in the response time, or it would reveal which addresses have an account. */
export async function quietly(c: AppCtx, work: Promise<unknown>) {
  const w = waitUntilOf(c), p = work.catch((e) => console.error('background email failed', safeError(e)));
  if (w) w(p); else await p;
}

export const wrongCode = () => new HttpError(400, 'wrong_code', 'that code is wrong or has expired');

/**
 * Emails a sign-in code. An account that never confirmed its address gets the confirmation mail instead: whoever registered
 * it may not own the address, so a code must not open an account whose password a stranger might know.
 */
export async function sendLoginCode(c: AppCtx, email: string) {
  const db = c.env.DB, a = await db.prepare(`select id from accounts where email = ?1`).bind(email).first<{ id: string }>();
  if (!a) return;
  if (!(await isEmailVerified(db, a.id))) return resendVerification(c, email);
  // Each network has its own share and its own code, so a stranger who keeps asking does not keep the owner out.
  const from = network(clientIp(c));
  if (!(await hit(db, `logincode:${a.id}:${from}`, 6, 3600)) || !(await hit(db, `logincode:${a.id}`, 20, 3600))) return;
  const code = await issueCode(db, a.id, 'login', from);
  await sendTemplate(c.env, 'login_code', email, { accountId: a.id, vars: { code }, extra: { code, codeNote: `Works once, for ${CODE_MINUTES} minutes`, preview: `Enter it within ${CODE_MINUTES} minutes to sign in.`, facts: [['Account', email], ...asked(c)] } });
}

/**
 * The account a sign-in code belongs to. If the address was never confirmed, the code proves who owns it: that person gets the
 * account, and the password and connections made before (`fresh`) stop working, because a stranger may have made them.
 */
export async function useLoginCode(db: D1Database, email: string, code: string, from: string): Promise<{ accountId: string; fresh: boolean }> {
  const a = await db.prepare(`select id from accounts where email = ?1`).bind(email).first<{ id: string }>();
  if (!a) throw wrongCode();
  if (!(await isEmailVerified(db, a.id))) {
    if (!(await useCode(db, a.id, 'verify', code, from))) throw wrongCode();
    await takeOver(db, a.id);
    return { accountId: a.id, fresh: true };
  }
  if (!(await useCode(db, a.id, 'login', code, from))) throw wrongCode();
  return { accountId: a.id, fresh: false };
}

/** Sends the link again, at most three times an hour per account. Silent about whether it did. */
export async function resendVerification(c: AppCtx, email: string) {
  const a = await c.env.DB.prepare(`select id from accounts where email = ?1`).bind(email).first<{ id: string }>();
  if (!a || (await isEmailVerified(c.env.DB, a.id)) || !(await hit(c.env.DB, `verify:${a.id}`, 3, 3600))) return;
  await sendVerificationEmail(c, a.id, email);
}

export const markVerified = (db: D1Database, accountId: string) =>
  db.prepare(`insert into account_meta (account_id, email_verified_at, created_at) values (?1,?2,?2) on conflict (account_id) do update set email_verified_at = coalesce(account_meta.email_verified_at, excluded.email_verified_at)`).bind(accountId, nowIso()).run();

export async function isEmailVerified(db: D1Database, accountId: string) {
  return !!(await db.prepare(`select email_verified_at from account_meta where account_id = ?1`).bind(accountId).first<{ email_verified_at: string | null }>())?.email_verified_at;
}

/** Somebody tried to sign up by form with the address of an administrator. The form answers as always; the owner learns how it works. */
export async function adminSignup(c: AppCtx, email: string) {
  if (!(await hit(c.env.DB, `adminsignup:${email}`, 2, 86400))) return;
  await sendEmail(c.env, { to: email, kind: 'admin_signup', subject: 'Create your administrator account', title: 'One more step', intro: ['Someone just tried to create an account with this address. It belongs to an administrator of this server, so a form is not enough proof.', 'If it was you, choose Continue with Google or Continue with GitHub on the sign-up page.'], action: { label: 'Open the sign-up page', url: `${base(c)}/app#/signup` }, outro: ['Was it not you? You can ignore this email.'] });
}

/** Somebody tried to sign up with an address that has an account. Only its owner is told. */
export async function alreadyMember(c: AppCtx, accountId: string, email: string) {
  if (!(await isEmailVerified(c.env.DB, accountId))) return resendVerification(c, email);
  if (!(await hit(c.env.DB, `member:${accountId}`, 2, 86400))) return;
  const site = base(c);
  await sendTemplate(c.env, 'already_member', email, { accountId, extra: { actionUrl: `${site}/app#/login`, actionNote: 'Forgot the password? Choose "Email me a code instead".', facts: [['Account', email], ...asked(c)] } });
}

/** Always answers the same way, so it cannot be used to find out which emails have accounts. */
export async function forgotPassword(c: AppCtx, email: string) {
  const a = await c.env.DB.prepare(`select id from accounts where email = ?1`).bind(email.trim().toLowerCase()).first<{ id: string }>();
  if (!a || !(await hit(c.env.DB, `reset:${a.id}`, 3, 3600))) return; // three an hour, so nobody can flood a mailbox
  const token = await issue(c, a.id, 'reset', 60);
  await sendTemplate(c.env, 'reset', email, { accountId: a.id, extra: { preview: 'The link works for 1 hour.', actionUrl: `${base(c)}/app#/reset/${encodeURIComponent(token)}`, actionNote: 'Works once, for 1 hour.', facts: [['Account', email], ...asked(c)] } });
}

export async function resetPassword(db: D1Database, token: string, password: string) {
  if (password.length < 10) throw new HttpError(400, 'weak_password', 'use at least 10 characters');
  const accountId = await consume(db, token, 'reset');
  const pw = await hashPassword(password);
  await db.batch([
    db.prepare(`update accounts set pw_hash = ?2, pw_salt = ?3 where id = ?1`).bind(accountId, pw.hash, pw.salt),
    db.prepare(`delete from passwordless where account_id = ?1`).bind(accountId),
    ...(await cutOff(db, accountId, { social: true })), // whoever got in before the reset may have left a way back
  ]);
  await markVerified(db, accountId); // the reset link was opened from that mailbox
  return accountId;
}
