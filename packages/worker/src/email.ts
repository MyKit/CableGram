/**
 * Transactional email through Zoho Mail. A super admin enters the mailbox under Admin console > Email. The password is kept
 * encrypted (AES-GCM, key in the SETTINGS_KEY secret), so a copy of the database alone does not reveal it. Without a mailbox
 * the message is logged in development. sendEmail never throws: email is best-effort.
 */
import { seal, unseal } from './seal.js';
import { z } from 'zod';
import type { Env } from './env.js';
import { type MailLook, type MailParts, mailHtml, mailText } from './mail-html.js';
import { isSelfHosted, loadBrand, loadSetting, saveSetting } from './settings.js';
import { SmtpError, smtpSend } from './smtp.js';
import { type Words, compose, templateOf } from './mail-templates.js';
import { HttpError, nowIso, parseJson, safeError, scrub, uuid } from './util.js';

export interface Mail extends MailParts {
  to: string; subject: string; text: string; cc?: string[];
  /** Which template it came from and whose account it is about, for the log in the admin console. */
  kind?: string; accountId?: string;
}
/** Give the parts and the plain text is made from them, or give only `text`. */
export type MailInputParts = Omit<Mail, 'text'> & { text?: string };

export const outbox: Mail[] = []; // last few messages, for tests and the local dev console

/**
 * Only Zoho's own servers, so the password can never be sent anywhere else. "Pro" is for addresses on your own domain.
 * A self-hosted server may name one more in its configuration (SMTP_HOST), never in the console: whoever takes over an
 * administrator's session must not be able to point the stored password at a server of their own.
 */
export const MAIL_SERVERS = {
  'smtppro.zoho.in': 'India, own domain', 'smtp.zoho.in': 'India, personal @zohomail.in', 'smtppro.zoho.com': 'United States, own domain', 'smtp.zoho.com': 'United States, personal @zohomail.com',
  'smtppro.zoho.eu': 'Europe, own domain', 'smtp.zoho.eu': 'Europe, personal', 'smtppro.zoho.com.au': 'Australia, own domain', 'smtppro.zoho.jp': 'Japan, own domain',
} as const;
const ownServer = (env: Partial<Env>) => (isSelfHosted(env) && /^[a-z0-9.-]{3,253}$/i.test(env.SMTP_HOST ?? '') ? env.SMTP_HOST!.toLowerCase() : null);
const serversOf = (env: Partial<Env>): Record<string, string> => { const own = ownServer(env); return own ? { [own]: 'Your mail server' } : MAIL_SERVERS; };

const address = z.string().trim().toLowerCase().email().max(254);
export const MailInput = z.object({
  server: z.string().max(253),
  /** Usually the address. Some providers give a user name instead. */
  user: z.string().trim().min(1).max(254).regex(/^[^\s\0]+$/, 'no spaces'),
  /** Empty keeps the stored one. */
  password: z.string().trim().max(200).default(''),
  from_email: address,
  from_name: z.string().trim().max(60).default(''),
  enabled: z.boolean().default(true),
});
interface Stored { server: string; user: string; from_email: string; from_name: string; enabled: boolean; secret: string; checked_at?: string; error?: string }

const stored = async (db: D1Database) => (await loadSetting(db, 'mail')) as unknown as Stored | null;
const usable = (s: Stored | null, env: Partial<Env>): s is Stored => !!(s?.enabled && s.secret && env.SETTINGS_KEY && Object.hasOwn(serversOf(env), s.server));

/** True when this server can send email now. */
export const canSendEmail = async (env: Partial<Env>) => !!env.DB && usable(await stored(env.DB), env);

/** What the admin page shows. The password is never sent back, only whether there is one. */
export async function mailStatus(env: Env) {
  const s = await stored(env.DB);
  return {
    servers: Object.entries(serversOf(env)).map(([host, label]) => ({ host, label })), own_server: !!ownServer(env), key_ready: !!env.SETTINGS_KEY, ready: usable(s, env), password_set: !!s?.secret,
    config: s ? { server: s.server, user: s.user, from_email: s.from_email, from_name: s.from_name, enabled: s.enabled } : null, checked_at: s?.checked_at ?? null, error: s?.error ?? null,
  };
}
export async function saveMail(env: Env, raw: unknown) {
  const { password, ...m } = MailInput.parse(raw), old = await stored(env.DB);
  if (!env.SETTINGS_KEY) throw new HttpError(503, 'no_settings_key', 'the server has no SETTINGS_KEY yet, so the password could not be stored safely');
  if (!Object.hasOwn(serversOf(env), m.server)) throw new HttpError(422, 'unknown_server', 'choose a mail server from the list');
  if (!ownServer(env)) m.user = address.parse(m.user);
  if (!password && !old?.secret) throw new HttpError(422, 'password_needed', ownServer(env) ? 'enter the password of the mail account' : 'enter the app password from Zoho');
  if (!password && old && (old.user !== m.user || old.server !== m.server)) throw new HttpError(422, 'password_needed', 'enter the app password again after changing the mailbox or server');
  await saveSetting(env.DB, 'mail', { ...m, secret: password ? await seal(env.SETTINGS_KEY, ownServer(env) ? password : password.replace(/\s+/g, '')) : old!.secret } satisfies Stored);
}

const HELP: Record<SmtpError['step'], string> = {
  connect: 'Could not reach Zoho. Check the server you picked and try again.',
  login: 'Zoho refused the sign-in. Use an app password made in Zoho (not your normal password), check the mailbox address, and pick the server for the country your Zoho account is in.',
  sender: 'Zoho does not let this mailbox send from that address. Use the mailbox\'s own address or one of its aliases.',
  recipient: 'Zoho did not accept the recipient.',
  send: 'Zoho did not accept the message.',
};
const OWN_HELP: typeof HELP = {
  connect: 'Could not reach the mail server. It must offer TLS on port 465, and this machine must be allowed to connect to it.',
  login: 'The mail server refused the sign-in. Check the user name and the password.', sender: 'The mail server does not let this account send from that address.',
  recipient: 'The mail server did not accept the recipient.', send: 'The mail server did not accept the message.',
};

/** Name, logo and footer. The postal address stays out: it may be somebody's home, and only the Privacy Notice shows it. The logo is a file on this server, because mail apps block images inside the message. */
async function look(env: Partial<Env>): Promise<MailLook> {
  const db = env.DB!, brand = await loadBrand(db, env), site = env.PUBLIC_URL?.replace(/\/$/, '');
  return {
    name: brand.name, color: brand.color, tagline: brand.tagline, site, support: brand.support_email || undefined,
    logo: brand.logo_url.startsWith('https://') ? brand.logo_url : site && !brand.logo_url ? `${site}/mail-logo.png` : undefined,
    links: site && !isSelfHosted(env) ? [{ label: 'Help', url: `${site}/contact` }, { label: 'Privacy', url: `${site}/privacy` }, { label: 'Terms', url: `${site}/terms` }] : [],
  };
}

export const renderMail = async (env: Partial<Env>, mail: Mail) => mailHtml(mail, await look(env));
async function deliver(env: Env, s: Stored, mail: Mail) {
  const brand = await loadBrand(env.DB, env);
  await smtpSend({ host: s.server, port: 465, user: s.user, password: await unseal(env.SETTINGS_KEY!, s.secret), from: s.from_email, fromName: s.from_name || brand.name, to: mail.to, cc: mail.cc, subject: mail.subject, text: mail.text, html: await renderMail(env, mail) });
}

/** For the log: who got which email and whether it left. Codes never reach it, and the text is not kept. */
async function record(env: Partial<Env>, m: Mail, status: 'sent' | 'failed' | 'off', error = '') {
  await env.DB?.prepare(`insert into mail_log (id, at, kind, to_email, cc, account_id, subject, status, error) values (?1,?2,?3,?4,?5,?6,?7,?8,?9)`)
    .bind(uuid(), nowIso(), m.kind ?? 'other', m.to, (m.cc ?? []).join(', '), m.accountId ?? null, m.subject.replace(/\d{4,}/g, (x) => (m.code ? '•'.repeat(x.length) : x)).slice(0, 200), status, error.slice(0, 300)).run().catch((e) => console.error('mail log', safeError(e)));
}

export async function sendEmail(env: Partial<Env>, m: MailInputParts): Promise<boolean> {
  const mail: Mail = { ...m, text: m.text ?? mailText(m) };
  outbox.push(mail);
  if (outbox.length > 50) outbox.shift();
  try {
    const s = env.DB ? await stored(env.DB) : null;
    if (usable(s, env)) { await deliver(env as Env, s, mail); await record(env, mail, 'sent'); return true; }
  } catch (e) {
    const why = e instanceof SmtpError ? `${e.step}: ${scrub(e.reply)}` : 'could not read the stored mailbox';
    console.error('email failed', why);
    await record(env, mail, 'failed', why);
    return false;
  }
  await record(env, mail, 'off');
  // Tokens, links and codes go to the log only where a developer asked for it.
  if (isSelfHosted(env) ? env.LOG_EMAILS === 'true' : env.ENVIRONMENT !== 'production') console.log(`[email:dev] to=${mail.to} subject=${mail.subject}\n${mail.text}`);
  else console.warn(`[email] not sent (no mailbox set up): "${mail.subject.replace(/\d{4,}/g, '******')}"`);
  return false;
}

/** An administrator's own words for a template, or null while the built-in ones apply. */
export async function wordsOf(db: D1Database, key: string): Promise<Words | null> {
  const r = await db.prepare(`select words from mail_templates where key = ?1`).bind(key).first<{ words: string }>();
  return r ? parseJson<Words | null>(r.words, null) : null;
}
type Extra = Omit<MailParts, 'title' | 'intro' | 'outro' | 'action'> & { actionUrl?: string; actionNote?: string };
export async function composeMail(env: Partial<Env>, key: string, vars: Record<string, string>, extra: Extra = {}, draft?: Words) {
  const t = templateOf(key)!, brand = await loadBrand(env.DB!, env), site = env.PUBLIC_URL?.replace(/\/$/, '') ?? '';
  return compose(t, draft ?? (await wordsOf(env.DB!, key)) ?? t, { brand: brand.name, site, support: brand.support_email || 'our support team', ...vars }, extra);
}
/** Sends one of the templates. `path` is where the button leads inside the app; without a public address there is no button. */
export async function sendTemplate(env: Partial<Env>, key: string, to: string, o: { vars?: Record<string, string>; extra?: Extra; path?: string; cc?: string[]; accountId?: string } = {}): Promise<boolean> {
  if (!to) return false;
  const site = env.PUBLIC_URL?.replace(/\/$/, '');
  return sendEmail(env, { ...(await composeMail(env, key, o.vars ?? {}, { ...o.extra, ...(o.path && site ? { actionUrl: site + o.path } : {}) })), to, cc: o.cc?.length ? o.cc : undefined, kind: key, accountId: o.accountId });
}

const TEST = (name: string): MailParts => ({ title: 'Email is working', intro: [`This is the test message from the ${name} admin console.`, 'Sign-in codes, confirmations, and password resets will be sent from this address.'] });
/** The test button: tells the administrator what exactly went wrong. */
export async function testMail(env: Env, to: string) {
  const s = await stored(env.DB);
  if (!s?.secret || !env.SETTINGS_KEY) throw new HttpError(409, 'not_set_up', 'save the mailbox first');
  const brand = await loadBrand(env.DB, env);
  let error = '', detail = '';
  try {
    await deliver(env, s, { to, subject: `${brand.name} can send email`, ...TEST(brand.name), text: mailText(TEST(brand.name)) });
  } catch (e) { error = e instanceof SmtpError ? (ownServer(env) ? OWN_HELP : HELP)[e.step] : 'The stored password could not be read. Enter it again.'; detail = e instanceof SmtpError ? e.reply : ''; }
  await record(env, { to, subject: `${brand.name} can send email`, text: '', kind: 'test' }, error ? 'failed' : 'sent', detail);
  const { error: _old, ...rest } = s;
  await saveSetting(env.DB, 'mail', { ...rest, checked_at: nowIso(), ...(error ? { error } : {}) });
  return { ok: !error, to, error: error || undefined, detail: detail || undefined };
}
