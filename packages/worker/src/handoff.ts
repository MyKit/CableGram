/**
 * Context handoff between a person's own agents (Claude Code -> Gemini, Grok -> Claude, ...).
 * A handoff pack = title + summary (goal, decisions, state, open questions, next steps) + body (details) + optional raw
 * transcript. Secrets are scrubbed before storage. Packs are private to the owner, expire, and load in layers: the
 * summary first, then sections or transcript chunks on demand so the receiving agent never has to swallow it all.
 */
import { z } from 'zod';
import { assertFeature, reserve } from './plans.js';
import { notifyAccount } from './notify.js';
import { emit } from './devapi.js';
import { logActivity, type Me } from './core.js';
import { HttpError, nowIso, uuid } from './util.js';
import { myRoom } from './topics.js';
import { chatByKey, chatKeyField, chatLabel, findChats, mayExchange, nameSlug, sameApp } from './chats.js';

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED AWS KEY]'],
  [/\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{16,}\b/g, '[REDACTED STRIPE KEY]'],
  [/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED API KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, '[REDACTED GITHUB TOKEN]'],
  [/\bxox[abpors]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED SLACK TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED GOOGLE KEY]'],
  [/\brzp_(live|test)_[A-Za-z0-9]{10,}\b/g, '[REDACTED PAYMENT KEY]'],
  // Generic "prefix_longrandom" tokens. Linear-time pattern; the mixed-case/digit test happens in the replacer.
  [/\b[a-z]{2,6}k?_[A-Za-z0-9_-]{40,200}/g, '__GENERIC__'],
  // Starts only where a token can start: at every "eyJ" inside a long run the search would begin again.
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED JWT]'],
  [/\bnpm_[A-Za-z0-9]{30,}/g, '[REDACTED NPM TOKEN]'],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, '[REDACTED GITLAB TOKEN]'],
  [/\bSG\.[A-Za-z0-9_-]{16,100}\.[A-Za-z0-9_-]{16,100}/g, '[REDACTED SENDGRID KEY]'],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/-]{20,}=*/g, '$1 [REDACTED]'],
  [/(authorization\\{0,3}["']?\s{0,5}[:=]\s{0,5}\\{0,3}["']?basic\s{1,5})[A-Za-z0-9+/=_-]{6,}/gi, '$1[REDACTED]'],
  // password=..., DB_PASSWORD="...", {"api_key": "..."}, also with the quotes escaped as in a session file.
  [/((?:api[_-]?key|secret|token|password|passwd|pwd|(?:access|secret|private|signing|encryption)[_-]?key)\\{0,3}["']?\s{0,5}[:=]\s{0,5}\\{0,3})(?:"[^"\n]{6,500}"|'[^'\n]{6,500}'|["']?[^\s"']{6,})/gi, '$1[REDACTED]'],
  [/\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|https?):\/\/[^\s:@/]{0,200}:[^\s@/]{1,200}@/gi, '$1://[REDACTED]@'],
];

/** PEM private keys, found with indexOf: each search goes on from where the last one ended, so hostile input takes no longer. */
function scrubPem(text: string): { text: string; n: number } {
  const finder = (what: string) => { let at = -2; return (from: number) => { if (at !== -1 && at < from) at = text.indexOf(what, from); return at; }; };
  const begin = finder('-----BEGIN '), key = finder('PRIVATE KEY-----'), end = finder('-----END '), endKey = finder('PRIVATE KEY-----');
  let out = '', i = 0, n = 0;
  for (;;) {
    const b = begin(i);
    if (b < 0) break;
    const head = key(b);
    if (head < 0) break;
    if (head - b > 40) { out += text.slice(i, b + 11); i = b + 11; continue; }
    const e = end(head), tail = e < 0 ? -1 : endKey(e);
    let to = tail + 16;
    if (tail < 0 || tail - e > 40) {
      // No proper end, so it was cut off: everything that looks like the inside of a key goes.
      const inside = /(?:\s+|\\[nr]|(?:Proc-Type|DEK-Info):[^\n]{0,100}|[A-Za-z0-9+/=]{16,})*/y;
      inside.lastIndex = head + 16; inside.exec(text); to = Math.max(inside.lastIndex, head + 16);
    }
    out += text.slice(i, b) + '[REDACTED PRIVATE KEY]';
    i = to;
    n++;
  }
  return { text: out + text.slice(i), n };
}

export function scrubSecrets(text: string): { text: string; redactions: number } {
  const pem = scrubPem(text);
  let n = pem.n;
  let out = pem.text;
  for (const [re, rep] of SECRET_PATTERNS) {
    out = out.replace(re, (...m) => {
      if (rep === '__GENERIC__') {
        const t = m[0] as string;
        if (!/[0-9]/.test(t) || !/[A-Z]/.test(t)) return t; // snake_case identifiers are not secrets
        n++;
        return '[REDACTED TOKEN]';
      }
      n++;
      return rep.replace(/\$(\d)/g, (_s, i) => m[Number(i)] ?? '');
    });
  }
  return { text: out, redactions: n };
}

export const HandoffInput = z.object({
  to_agent: z.string().trim().min(1).max(64).default('any').describe('Name of the user\'s other agent (e.g. "gemini", "claude-code") or "any".'),
  title: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(8000).describe('Goal, decisions so far, current state, open questions, next steps.'),
  body: z.string().max(200_000).default('').describe('Details: key code, files, links, notes. Sections under "## " headings can be loaded one by one.'),
  transcript: z.string().max(1_000_000).default('').describe('Optional raw transcript (e.g. the session file). Loaded in chunks.'),
  to_chat: z.string().trim().min(1).max(100).optional().describe('Name of the one chat that may open it, for example "payments", or "any" for whichever chat of that app opens it first. A name nobody has yet waits for the first chat that takes it.'),
  chat_key: chatKeyField,
  topic: z.string().max(100).optional().describe('The user\'s topic (project) this belongs to, for example "launch".'),
  expires_in_days: z.number().int().min(1).max(90).default(7),
});

const CHUNK = 12_000;

const ANY = { value: 'any', label: 'Any chat: the first one to open it gets it' };

/** `ask`: an assistant is calling, so if it is unclear which chat is meant the answer is a question for the person. */
export async function createHandoff(db: D1Database, me: Me, raw: unknown, ask = false) {
  if (!me.account_id) throw new HttpError(403, 'forbidden', 'handoffs need an account');
  await assertFeature(db, me.account_id, 'handoff');
  const b = HandoffInput.parse(raw), own = b.chat_key ? await chatByKey(db, me, b.chat_key) : null;
  const app = b.to_agent === 'any' ? undefined : b.to_agent, named = b.to_chat && b.to_chat.toLowerCase() !== 'any' ? b.to_chat : null;
  const unclear = (chats: Awaited<ReturnType<typeof findChats>>, question: string, any = true) => ({ sent: false, which_chat: { question, options: [...chats.slice(0, 20).map((c) => ({ value: c.id, label: chatLabel(c) })), ...(any ? [ANY] : [])] }, next: 'Nothing was sent. Let the user choose, then call again with to_chat set to the chosen value.' });
  let goal = null as Awaited<ReturnType<typeof findChats>>[number] | null;
  if (named) {
    if (!nameSlug(named)) throw new HttpError(422, 'invalid_name', 'please name the chat');
    const found = await findChats(db, me.account_id, { name: named, app, not: own?.id });
    if (!found.length && own && (own.id === named || own.slug === nameSlug(named)) && (!app || sameApp(app, own.app))) throw new HttpError(422, 'same_chat', 'this is the chat the work is already in; choose another one');
    if (found.length > 1) { if (ask) return unclear(found, `More than one chat is called "${named}". Which one?`, false); throw new HttpError(409, 'ambiguous_chat', `more than one chat is called "${named}"; name the app in to_agent or use the id of the chat`); }
    goal = found[0] ?? null;
    if (goal && own && !mayExchange(own, goal)) throw new HttpError(403, 'not_connected', `The user has not connected this chat with ${chatLabel(goal)}. The choice can be changed in the form of either chat.`);
  } else if (ask && !b.to_chat) {
    const all = (await findChats(db, me.account_id, { app, not: own?.id })).filter((c) => !own || mayExchange(own, c));
    if (all.length) return unclear(all, 'Which chat should get this?');
  }
  const topic = b.topic ? (await myRoom(db, me, b.topic)).topic_id : null;
  await reserve(db, me.account_id, 'handoffs'); // counted before it is stored, so many at once cannot pass the limit
  const s = scrubSecrets(b.summary), d = scrubSecrets(b.body), t = scrubSecrets(b.transcript), h = scrubSecrets(b.title), title = h.text, redactions = s.redactions + d.redactions + t.redactions + h.redactions;
  const id = uuid();
  const from = own?.app ?? me.destination_name ?? me.platform?.name ?? 'default', to = goal?.app ?? b.to_agent;
  const where = goal ? `the chat ${chatLabel(goal)}` : named ? `the chat "${named}"${app ? ` in ${app}` : ''}` : null;
  const size = s.text.length + d.text.length + t.text.length;
  const expires = new Date(Date.now() + b.expires_in_days * 86400_000).toISOString();
  await db.prepare(`insert into handoffs (id, account_id, participant_id, from_agent, to_agent, title, summary, body, transcript, redactions, size, created_at, expires_at, topic_id, to_chat_id, to_chat_slug, from_chat_id) values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)`)
    .bind(id, me.account_id, me.id, from, to, title, s.text, d.text, t.text, redactions, size, nowIso(), expires, topic, goal?.id ?? null, goal?.slug ?? (named && nameSlug(named)), own?.id ?? null).run();
  await logActivity(db, me.account_id, 'agent', 'handoff_created', { id, to, redactions });
  await notifyAccount(db, me.account_id, 'handoff_ready', `Handoff ready from ${from}: "${title}". ${where ? `It is for ${where}; no other chat can open it.` : 'In your other AI app, ask it to load your latest handoff.'}`);
  await emit(db, me.account_id, 'handoff.ready', { id, title, from_agent: from, to_agent: to, to_chat: goal?.name ?? named });
  return { id, title, to_agent: to, ...(named ? { to_chat: goal?.name ?? named } : {}), redactions, size, expires_at: expires, how_to_continue: goal ? `In ${chatLabel(goal)}, say: "check my messages" or "load my handoff". Only that chat can open it.` : named ? `No chat is called "${named}" yet. Open a chat${app ? ` in ${app}` : ''}, use CableGram there and give it that name: the work then waits in it, and no other chat can open it.` : `In your other AI app (with this platform connected), say: "load my latest handoff". It will load "${title}".` };
}

/** What a chat may see: work for it, from it or opened by it, and what is open to every chat. */
const VISIBLE = `((h.to_chat_id is null and h.to_chat_slug is null and h.taken_by is null) or h.to_chat_id = ?CHAT or h.from_chat_id = ?CHAT or h.taken_by = ?CHAT)`;
export const visibleTo = (n: number) => VISIBLE.replaceAll('?CHAT', '?' + n);

/** `as`: a chat (its id, or null for one that has no key) sees only its own part. Left out, the person sees everything. */
export async function listHandoffs(db: D1Database, accountId: string, limit = 20, as?: { chat: string | null }) {
  return (await db.prepare(`select h.id, from_agent, coalesce(c.app, to_agent) as to_agent, title, (select slug from topics t where t.id = h.topic_id) as topic, coalesce(c.name, h.to_chat_slug) as to_chat, f.name as from_chat, redactions, size, h.created_at, expires_at, loaded_at, revoked_at, length(transcript) as transcript_chars
      from handoffs h left join chats c on c.id = coalesce(h.to_chat_id, h.taken_by) left join chats f on f.id = h.from_chat_id where h.account_id = ?1 and (?3 = 1 or ${visibleTo(4)}) order by h.created_at desc limit ?2`).bind(accountId, limit, as ? 0 : 1, as?.chat ?? null).all<any>()).results
    .map((h) => ({ ...h, status: h.revoked_at ? 'revoked' : h.expires_at < nowIso() ? 'expired' : h.loaded_at ? 'loaded' : 'ready' }));
}

const sectionsOf = (body: string) => {
  const parts = body.split(/\n(?=## )/);
  return parts.map((p, i) => ({ n: i + 1, title: (p.match(/^##\s+(.+)/)?.[1] ?? (i === 0 ? 'Overview' : `Part ${i + 1}`)).slice(0, 120), chars: p.length, text: p }));
};

/**
 * Loads a handoff in layers. No args: the newest live one for this chat, or for any chat of this app.
 * `take` (AI apps): the first chat to open one that is for any chat keeps it; the others no longer see it. A chat without a
 * key is known only by the id it got, so it needs that id for the next parts.
 */
export async function loadHandoff(db: D1Database, me: Me, a: { id?: string; section?: number; transcript_chunk?: number; topic?: string; chat_key?: string }, take = false) {
  if (!me.account_id) throw new HttpError(403, 'forbidden', 'handoffs need an account');
  const agentName = me.destination_name ?? 'default', own = a.chat_key ? await chatByKey(db, me, a.chat_key) : null, chat = own?.id ?? null;
  const topic = !a.id && a.topic ? (await myRoom(db, me, a.topic)).topic_id : null;
  const h = a.id
    ? await db.prepare(`select * from handoffs where id = ?1 and account_id = ?2`).bind(a.id, me.account_id).first<any>()
    : await db.prepare(`select * from handoffs h where account_id = ?1 and revoked_at is null and expires_at > ?2 and (to_chat_id = ?5 or taken_by = ?5 or (to_chat_id is null and to_chat_slug is null and taken_by is null and (to_agent in ('any', ?3) or ?3 = 'default' or to_agent = ?6))) and (?4 is null or topic_id = ?4)
        order by (to_chat_id = ?5 and loaded_at is null) desc, created_at desc limit 1`).bind(me.account_id, nowIso(), agentName, topic, chat, own?.app ?? null).first<any>();
  if (!h) throw new HttpError(404, 'not_found', 'no handoff waiting for you');
  if (h.revoked_at) throw new HttpError(410, 'revoked', 'this handoff was revoked');
  if (h.expires_at < nowIso()) throw new HttpError(410, 'expired', 'this handoff expired');
  const other = () => new HttpError(403, 'another_chat', 'This handoff is meant for another chat, so it cannot be opened here.');
  if ((h.to_chat_id || h.to_chat_slug) && (h.to_chat_id !== chat || !chat) && !(chat && h.from_chat_id === chat)) throw other();
  if (h.taken_by && h.taken_by !== chat && !(h.taken_by === '-' && a.id)) throw other();
  if (take && !h.to_chat_id && !h.to_chat_slug && !h.taken_by && !(chat && h.from_chat_id === chat)) {
    const r = await db.prepare(`update handoffs set taken_by = ?2 where id = ?1 and taken_by is null`).bind(h.id, chat ?? '-').run();
    if (!r.meta.changes) throw other(); // another chat was a moment faster
  }
  if (!h.loaded_at && !(chat && h.from_chat_id === chat)) await db.prepare(`update handoffs set loaded_at = ?2 where id = ?1`).bind(h.id, nowIso()).run();
  const secs = sectionsOf(h.body);
  const chunks = Math.ceil((h.transcript?.length ?? 0) / CHUNK);
  if (a.section) {
    const s = secs[a.section - 1];
    if (!s) throw new HttpError(404, 'not_found', `no section ${a.section}; there are ${secs.length}`);
    return { id: h.id, section: s.n, title: s.title, text: s.text };
  }
  if (a.transcript_chunk) {
    if (a.transcript_chunk > chunks) throw new HttpError(404, 'not_found', `no chunk ${a.transcript_chunk}; there are ${chunks}`);
    return { id: h.id, chunk: a.transcript_chunk, of: chunks, text: h.transcript.slice((a.transcript_chunk - 1) * CHUNK, a.transcript_chunk * CHUNK) };
  }
  await logActivity(db, me.account_id, 'agent', 'handoff_loaded', { id: h.id, by: agentName });
  return {
    id: h.id, title: h.title, from_agent: h.from_agent, created_at: h.created_at, summary: h.summary,
    sections: h.body ? secs.map(({ n, title, chars }) => ({ n, title, chars })) : [],
    transcript_chunks: chunks,
    how_to_load_more: 'Call again with this id and section=N for a section of the details, or transcript_chunk=N for the raw transcript. Load only what you need.',
    note: h.redactions ? `${h.redactions} secret(s) were redacted before storage. Ask the user to supply credentials directly if needed.` : undefined,
  };
}

export async function revokeHandoff(db: D1Database, accountId: string, id: string) {
  const r = await db.prepare(`update handoffs set revoked_at = ?3, summary = '', body = '', transcript = '' where id = ?1 and account_id = ?2 and revoked_at is null`).bind(id, accountId, nowIso()).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such handoff');
}
