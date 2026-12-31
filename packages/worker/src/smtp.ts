/**
 * A small SMTP client: one message per connection, TLS from the first byte (port 465), AUTH PLAIN. It works on any pair of
 * web streams, so Cloudflare's TCP sockets, Node (node/server.ts) and the tests can each supply their own connection.
 */
import { b64url } from './util.js';

export interface Conn { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array>; close(): unknown }
export type Connect = (host: string, port: number) => Conn | Promise<Conn>;

let connector: Connect | null = null;
/** Where there are no Cloudflare sockets, the host program supplies the connection. */
export function setConnector(c: Connect | null) { connector = c; }
const cloudflare: Connect = async (hostname, port) => {
  const { connect } = await import('cloudflare:sockets');
  return connect({ hostname, port }, { secureTransport: 'on', allowHalfOpen: false }) as unknown as Conn;
};

export class SmtpError extends Error { constructor(public step: 'connect' | 'login' | 'sender' | 'recipient' | 'send', public reply: string) { super(`${step}: ${reply}`); } }

export interface Envelope { host: string; port: number; user: string; password: string; from: string; fromName: string; to: string; cc?: string[]; subject: string; text: string; html: string }

const utf8 = (s: string) => new TextEncoder().encode(s);
const b64 = (s: string) => { let o = ''; for (const b of utf8(s)) o += String.fromCharCode(b); return btoa(o); };
const lines76 = (s: string) => b64(s).replace(/.{76}/g, '$&\r\n');
/** One line, whatever was put in: a line break would start a new header. */
const oneLine = (s: string) => s.replace(/[\r\n\0]+/g, ' ').trim();
/** Encoded words of at most 75 characters, never cutting a character in half. */
const word = (s: string) => {
  s = oneLine(s);
  if (/^[\x20-\x7e]*$/.test(s) && !s.includes('=?')) return s;
  const out: string[] = []; let part = '';
  for (const ch of s) { if (utf8(part + ch).length > 42) { out.push(part); part = ''; } part += ch; }
  return [...out, part].map((p) => `=?UTF-8?B?${b64(p)}?=`).join('\r\n ');
};
const ADDRESS = /^[^\s<>"(),:;\\[\]@]+@[A-Za-z0-9.-]+$/;

export function message(e: Envelope, now = new Date()): string {
  const id = () => b64url(crypto.getRandomValues(new Uint8Array(18))), mark = 'b_' + id(), name = oneLine(e.fromName).replace(/["\\]/g, '');
  const part = (type: string, body: string) => `--${mark}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines76(body)}\r\n`;
  return [
    `From: ${/^[\x20-\x7e]*$/.test(name) ? `"${name}"` : word(name)} <${e.from}>`, `To: <${e.to}>`, ...(e.cc?.length ? [`Cc: ${e.cc.map((a) => `<${a}>`).join(', ')}`] : []), `Subject: ${word(e.subject)}`, `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id()}@${e.from.split('@')[1]}>`, 'MIME-Version: 1.0', 'Auto-Submitted: auto-generated', `Content-Type: multipart/alternative; boundary="${mark}"`, '',
    part('text/plain', e.text) + part('text/html', e.html) + `--${mark}--`, '',
  ].join('\r\n');
}

/** Sends one message, or throws SmtpError naming the step that was refused. The password never appears in an error. */
export async function smtpSend(e: Envelope, timeoutMs = 15_000): Promise<void> {
  if (!ADDRESS.test(e.from)) throw new SmtpError('sender', 'not a valid address');
  if (![e.to, ...(e.cc ?? [])].every((a) => ADDRESS.test(a))) throw new SmtpError('recipient', 'not a valid address');
  let conn: Conn | undefined, timer: ReturnType<typeof setTimeout> | null = null, step: SmtpError['step'] = 'connect';
  const work = async () => {
    conn = await (connector ?? cloudflare)(e.host, e.port);
    const reader = conn.readable.getReader(), writer = conn.writable.getWriter(), dec = new TextDecoder();
    let buf = '';
    /** A reply can span lines ("250-..."); the last one has a space after the code. */
    const reply = async () => {
      for (;;) {
        const m = /^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\n/.exec(buf);
        if (m) { buf = buf.slice(m[0].length); return { code: Number(m[1]), text: m[0].trim().slice(0, 300) }; }
        if (buf.length > 20_000) throw new SmtpError(step, 'the server sent too much');
        const r = await reader.read();
        if (r.done) throw new SmtpError(step, 'the server closed the connection');
        buf += dec.decode(r.value, { stream: true });
      }
    };
    const say = async (line: string, want: number) => { await writer.write(utf8(line + '\r\n')); const r = await reply(); if (r.code !== want) throw new SmtpError(step, r.text); };
    const hi = await reply(); if (hi.code !== 220) throw new SmtpError(step, hi.text);
    await say(`EHLO ${e.from.split('@')[1]}`, 250);
    step = 'login'; await say(`AUTH PLAIN ${b64(`\0${e.user}\0${e.password}`)}`, 235);
    step = 'sender'; await say(`MAIL FROM:<${e.from}>`, 250);
    step = 'recipient'; for (const a of [e.to, ...(e.cc ?? [])]) await say(`RCPT TO:<${a}>`, 250);
    step = 'send'; await say('DATA', 354);
    await say(message(e).replace(/^\./gm, '..') + '\r\n.', 250); // accepted: from here on it is the server's job
    await writer.write(utf8('QUIT\r\n')).catch(() => {});
  };
  try {
    await Promise.race([work(), new Promise((_, no) => { timer = setTimeout(() => no(new SmtpError(step, 'the server did not answer in time')), timeoutMs); })]);
  } catch (x) {
    throw x instanceof SmtpError ? x : new SmtpError(step, oneLine(String((x as Error)?.message ?? x)).slice(0, 200));
  } finally {
    clearTimeout(timer);
    try { await conn?.close(); } catch { /* already closed */ }
  }
}
