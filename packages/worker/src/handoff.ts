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
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED JWT]'],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/-]{20,}=*/g, '$1 [REDACTED]'],
  [/\b((?:api[_-]?key|secret|token|password|passwd|pwd|client[_-]?secret|access[_-]?key)\s*[:=]\s*)(["']?)[^\s"']{6,}\2/gi, '$1[REDACTED]'],
  [/\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:@/]+:[^\s@/]+@/gi, '$1://[REDACTED]@'],
];

/** PEM private keys, found with indexOf (linear time even on hostile input). */
function scrubPem(text: string): { text: string; n: number } {
  let out = '', i = 0, n = 0;
  for (;;) {
    const b = text.indexOf('-----BEGIN ', i);
    if (b < 0) break;
    const head = text.indexOf('PRIVATE KEY-----', b);
    if (head < 0) break;
    if (head - b > 40) { out += text.slice(i, b + 11); i = b + 11; continue; }
    const e = text.indexOf('-----END ', head);
    if (e < 0) break; // no END anywhere further: nothing more to redact
    const tail = text.indexOf('PRIVATE KEY-----', e);
    if (tail < 0) break;
    if (tail - e > 40) { out += text.slice(i, e + 9); i = e + 9; continue; }
    out += text.slice(i, b) + '[REDACTED PRIVATE KEY]';
    i = tail + 16;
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
  topic: z.string().max(100).optional().describe('The user\'s topic (project) this belongs to, for example "launch".'),
  expires_in_days: z.number().int().min(1).max(90).default(7),
});

const CHUNK = 12_000;

export async function createHandoff(db: D1Database, me: Me, raw: unknown) {
  if (!me.account_id) throw new HttpError(403, 'forbidden', 'handoffs need an account');
  await assertFeature(db, me.account_id, 'handoff');
  const b = HandoffInput.parse(raw);
  const topic = b.topic ? (await myRoom(db, me, b.topic)).topic_id : null;
  await reserve(db, me.account_id, 'handoffs'); // counted before it is stored, so many at once cannot pass the limit
  const s = scrubSecrets(b.summary), d = scrubSecrets(b.body), t = scrubSecrets(b.transcript);
  const id = uuid();
  const from = me.destination_name ?? me.platform?.name ?? 'default';
  const size = s.text.length + d.text.length + t.text.length;
  const expires = new Date(Date.now() + b.expires_in_days * 86400_000).toISOString();
  await db.prepare(`insert into handoffs (id, account_id, participant_id, from_agent, to_agent, title, summary, body, transcript, redactions, size, created_at, expires_at, topic_id) values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)`)
    .bind(id, me.account_id, me.id, from, b.to_agent, b.title, s.text, d.text, t.text, s.redactions + d.redactions + t.redactions, size, nowIso(), expires, topic).run();
  await logActivity(db, me.account_id, 'agent', 'handoff_created', { id, to: b.to_agent, redactions: s.redactions + d.redactions + t.redactions });
  await notifyAccount(db, me.account_id, 'handoff_ready', `Handoff ready from ${from}: "${b.title}". In your other AI app, ask it to load your latest handoff.`);
  await emit(db, me.account_id, 'handoff.ready', { id, title: b.title, from_agent: from, to_agent: b.to_agent });
  return { id, title: b.title, to_agent: b.to_agent, redactions: s.redactions + d.redactions + t.redactions, size, expires_at: expires, how_to_continue: `In your other AI app (with this platform connected), say: "load my latest handoff". It will load "${b.title}".` };
}

export async function listHandoffs(db: D1Database, accountId: string, limit = 20) {
  return (await db.prepare(`select id, from_agent, to_agent, title, (select slug from topics t where t.id = handoffs.topic_id) as topic, redactions, size, created_at, expires_at, loaded_at, revoked_at, length(transcript) as transcript_chars from handoffs where account_id = ?1 order by created_at desc limit ?2`).bind(accountId, limit).all<any>()).results
    .map((h) => ({ ...h, status: h.revoked_at ? 'revoked' : h.expires_at < nowIso() ? 'expired' : h.loaded_at ? 'loaded' : 'ready' }));
}

const sectionsOf = (body: string) => {
  const parts = body.split(/\n(?=## )/);
  return parts.map((p, i) => ({ n: i + 1, title: (p.match(/^##\s+(.+)/)?.[1] ?? (i === 0 ? 'Overview' : `Part ${i + 1}`)).slice(0, 120), chars: p.length, text: p }));
};

/** Loads a handoff in layers. No args: the newest live one addressed to this agent (or "any"). */
export async function loadHandoff(db: D1Database, me: Me, a: { id?: string; section?: number; transcript_chunk?: number; topic?: string }) {
  if (!me.account_id) throw new HttpError(403, 'forbidden', 'handoffs need an account');
  const agentName = me.destination_name ?? 'default';
  const topic = !a.id && a.topic ? (await myRoom(db, me, a.topic)).topic_id : null;
  const h = a.id
    ? await db.prepare(`select * from handoffs where id = ?1 and account_id = ?2`).bind(a.id, me.account_id).first<any>()
    : await db.prepare(`select * from handoffs where account_id = ?1 and revoked_at is null and expires_at > ?2 and (to_agent in ('any', ?3) or ?3 = 'default') and (?4 is null or topic_id = ?4) order by created_at desc limit 1`).bind(me.account_id, nowIso(), agentName, topic).first<any>();
  if (!h) throw new HttpError(404, 'not_found', 'no handoff waiting for you');
  if (h.revoked_at) throw new HttpError(410, 'revoked', 'this handoff was revoked');
  if (h.expires_at < nowIso()) throw new HttpError(410, 'expired', 'this handoff expired');
  if (!h.loaded_at) await db.prepare(`update handoffs set loaded_at = ?2 where id = ?1`).bind(h.id, nowIso()).run();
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
    how_to_load_more: 'Call again with section=N for a section of the details, or transcript_chunk=N for the raw transcript. Load only what you need.',
    note: h.redactions ? `${h.redactions} secret(s) were redacted before storage. Ask the user to supply credentials directly if needed.` : undefined,
  };
}

export async function revokeHandoff(db: D1Database, accountId: string, id: string) {
  const r = await db.prepare(`update handoffs set revoked_at = ?3, summary = '', body = '', transcript = '' where id = ?1 and account_id = ?2 and revoked_at is null`).bind(id, accountId, nowIso()).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such handoff');
}
