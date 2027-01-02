import { OLD_HANDLES } from './legacy.js';
const enc = new TextEncoder();

export class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, /** For 429: seconds until trying again makes sense. */ public retryAfter?: number) {
    super(message);
  }
}

/** Seconds until the current window of `hit(db, key, max, windowSec)` ends. */
export const untilNext = (windowSec: number) => windowSec - (Math.floor(Date.now() / 1000) % windowSec);

/** Takes tokens, addresses and quoted user text out of a line meant for a log. */
export const scrub = (s: string) => s
  .replace(/\b(cbl|ply|whsec|oat|ort|oc|ses|cal|off|st|sp|cv|g|t|bot)_[\w-]{16,}/g, '$1_***')
  .replace(/\b([a-z]{1,10})_[\w-]{24,}/g, (m, p) => (/\d/.test(m) ? `${p}_***` : m)) // any other kind, also ones added later
  .replace(/bearer\s+\S+/gi, 'Bearer ***')
  .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '***@***')
  .replace(/(["'`])(?:(?!\1).){25,}\1/gs, '$1***$1');

/** What other people wrote, for a mail or an alert: no address in it can be clicked. Nothing may be glued in front to get past it. */
export const noLinks = (s: string) => s.replace(/[a-z][a-z0-9+.-]{0,30}:\/\//gi, '').replace(/:\/\//g, ' ');

/** The key of a chat belongs to that one conversation. It never travels to anybody, in whatever form it was written down. */
export function assertNoChatKey(what: unknown) {
  if (/\bcht_[\w-]{20,}/.test(typeof what === 'string' ? what : (JSON.stringify(what) ?? ''))) throw new HttpError(422, 'chat_key_in_message', 'This message contains the private key of a chat. Nothing was sent; take it out.');
}

/** An error for a log: what went wrong and where, without what people wrote. */
export function safeError(e: unknown): { message: string; stack: string } {
  const err = e as Error;
  let message = String(err?.message ?? e);
  // JSON.parse quotes the text it failed on, which can be part of a message.
  if (err?.name === 'SyntaxError') message = message.replace(/(["'`]).*\1/gs, '$1***$1');
  const frames = String(err?.stack ?? '').split('\n').filter((l) => /^\s+at\s/.test(l)).slice(0, 8).map((l) => l.trim());
  return { message: scrub(message).slice(0, 200), stack: frames.join('\n') };
}

/** The emails in SUPERADMIN_EMAILS, lower case. */
export const superadmins = (env: { SUPERADMIN_EMAILS?: string }) => String(env.SUPERADMIN_EMAILS ?? '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);

export const nowIso = () => new Date().toISOString();
export const uuid = () => crypto.randomUUID();

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function sha256Hex(s: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
}

/** Random secret with a recognisable prefix, e.g. `cbl_...`. */
export function randomToken(prefix: string, bytes = 32): string {
  return prefix + b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

// Workers' Web Crypto caps PBKDF2 at 100,000 iterations.
const PBKDF2_ITERATIONS = 100_000;
export async function hashPassword(password: string, salt?: string): Promise<{ hash: string; salt: string }> {
  const s = salt ?? b64url(crypto.getRandomValues(new Uint8Array(16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(s), iterations: PBKDF2_ITERATIONS }, key, 256);
  return { hash: hex(bits), salt: s };
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export const parseJson = <T>(s: unknown, fallback: T): T => {
  try {
    return typeof s === 'string' ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};

/** Local parts nobody may claim, to prevent impersonation of operators and roles. */
export const RESERVED_HANDLES = new Set(['admin', 'administrator', 'root', 'system', 'cablegram', 'cablegram-bot', ...OLD_HANDLES, 'support', 'security', 'postmaster', 'abuse', 'help', 'noreply', 'no-reply', 'me', 'api', 'master', 'owner', 'moderator']);

/** HMAC-SHA256 of `message` with `secret`, as lowercase hex (webhook signing). */
export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

/** Paise to a display string, e.g. 19900 -> "₹199.00". */
export const inr = (paise: number) => '₹' + (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The network an address belongs to. One IPv6 customer has at least a /64, so single addresses there mean nothing. */
export function network(ip: string) {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::'), a = head.split(':').filter(Boolean), b = (tail ?? '').split(':').filter(Boolean);
  const full = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

/** A leading = + - @ would run as a formula when the file is opened in a spreadsheet. */
const csvCell = (v: unknown) => { let s = v == null ? '' : String(v); if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const toCsv = (cols: string[], rows: Record<string, unknown>[]) => [cols, ...rows.map((r) => cols.map((k) => r[k]))].map((l) => l.map(csvCell).join(',')).join('\r\n');
export const csvHeaders = (name: string) => ({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`, 'cache-control': 'private, no-store' });
