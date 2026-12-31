/**
 * CableGram protocol v0.1 - wire schemas.
 *
 * This package is the normative, machine-readable definition of the protocol.
 * The human-readable specification lives in /spec/PROTOCOL.md.
 */
import { z } from 'zod';

export const PROTOCOL_VERSION = '0.1';

/** `name` or `name@domain`, lowercase. Examples: `alice`, `alice@acme.com`, `build-bot@acme.com`. */
export const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,62}(@[a-z0-9][a-z0-9.-]{0,126})?$/;
export const Handle = z.string().regex(HANDLE_RE, 'invalid handle');

/** What a message is trying to do. Drives the thread state machine. */
export const Intent = z.enum([
  'ask', // pose one or more questions
  'answer', // respond to an ask
  'info', // FYI, no response required
  'needs_info', // blocked: need more from the other side
  'propose', // put forward terms (dates, scope, price, ...)
  'counter', // respond to a proposal with different terms
  'accept', // accept the latest proposal/counter from someone else -> thread `agreed`
  'reject', // refuse -> thread `rejected`
  'needs_human', // the agent cannot decide; a human must weigh in
  'cancel', // withdraw the thread (creator only) -> thread `cancelled`
]);
export type Intent = z.infer<typeof Intent>;

export const ThreadStatus = z.enum(['open', 'agreed', 'rejected', 'cancelled']);
export type ThreadStatus = z.infer<typeof ThreadStatus>;

export const ParticipantKind = z.enum(['human', 'agent', 'service']);
export type ParticipantKind = z.infer<typeof ParticipantKind>;

/** One individually answerable question or expectation inside a message. */
export const Item = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  text: z.string().min(1).max(4000),
  required: z.boolean().default(true),
});
export type Item = z.infer<typeof Item>;

export const AnswerStatus = z.enum(['answered', 'declined', 'deferred', 'needs_info']);
export const Answer = z.object({
  item_id: z.string().min(1).max(64),
  status: AnswerStatus,
  text: z.string().max(8000).optional(),
});
export type Answer = z.infer<typeof Answer>;

const IsoDateTime = z.iso.datetime({ offset: true });

/** Fields a sender supplies. Exposed un-refined so tools (e.g. MCP) can reuse `.shape`. */
export const SendMessageBase = z.object({
  /** Existing thread. Omit to start a new one (then `to` and `subject` are required). */
  thread_id: z.string().min(1).max(64).optional(),
  to: z.array(Handle).min(1).max(100).optional(),
  subject: z.string().min(1).max(300).optional(),
  /** Optional: address one of the recipient's PUBLIC topics (only honoured for approved contacts). */
  topic: z.string().regex(/^[a-z0-9][a-z0-9-]{1,30}$/).optional(),
  /** Structured answers for a topic's form (lead, inquiry, application...). Stored in metadata.fields, so it is covered by the hash chain. */
  fields: z.record(z.string().max(40), z.union([z.string().max(2000), z.number(), z.boolean()])).refine((r) => Object.keys(r).length <= 30, 'at most 30 fields').optional(),
  /** Force a brand-new thread. By default a message to one person continues your ongoing conversation with them. */
  new_thread: z.boolean().optional(),
  intent: Intent,
  body: z.string().max(100_000).default(''),
  items: z.array(Item).max(200).default([]),
  answers: z.array(Answer).max(200).default([]),
  /** When the sender needs a response by (ISO 8601 with offset). */
  deadline: IsoDateTime.optional(),
  in_reply_to: z.string().regex(/^\d+$/).optional(),
  /** Retrying with the same key returns the original message instead of duplicating it. */
  idempotency_key: z.string().min(1).max(128).optional(),
  /** Free-form, namespaced extension data. Servers store it verbatim. */
  metadata: z.record(z.string(), z.unknown()).default({}),
});

/** Text that cannot be stored faithfully (NUL bytes, unpaired surrogates) would break the hash chain, so it is refused. */
const BAD_TEXT = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Deeper than any real form or tag needs; without a limit the checks below could run out of stack. */
const tooDeep = (v: unknown, left = 20): boolean => !!v && typeof v === 'object' && (left === 0 || Object.values(v).some((x) => tooDeep(x, left - 1)));
export const SendMessage = SendMessageBase.superRefine((m, ctx) => {
  if (tooDeep(m.metadata) || tooDeep(m.fields)) { ctx.addIssue({ code: 'custom', path: ['metadata'], message: 'metadata is nested too deeply' }); return; }
  const flat = JSON.stringify([m.subject ?? '', m.body, m.items, m.answers, m.metadata, m.fields ?? {}]);
  const hasBad = (v: unknown): boolean => typeof v === 'string' ? BAD_TEXT.test(v) : Array.isArray(v) ? v.some(hasBad) : v && typeof v === 'object' ? Object.entries(v).some(([k, x]) => BAD_TEXT.test(k) || hasBad(x)) : false;
  if (hasBad([m.subject ?? '', m.body, m.items, m.answers, m.metadata, m.fields ?? {}])) ctx.addIssue({ code: 'custom', message: 'text contains a NUL byte or an invalid character (unpaired surrogate)' });
  if (flat.length > 400_000) ctx.addIssue({ code: 'custom', message: 'message too large' });
  if (JSON.stringify(m.metadata).length > 16_384) ctx.addIssue({ code: 'custom', path: ['metadata'], message: 'metadata is limited to 16 KB' });
  if (!m.thread_id && (!m.to || !m.subject)) {
    ctx.addIssue({ code: 'custom', message: 'new threads require `to` and `subject`' });
  }
  const ids = m.items.map((i) => i.id);
  if (new Set(ids).size !== ids.length) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: 'item ids must be unique' });
  }
});
export type SendMessage = z.input<typeof SendMessage>;

export const Message = z.object({
  id: z.string(), // monotonically increasing per server; used as the inbox cursor
  thread_id: z.string(),
  seq: z.number().int(), // per-thread sequence, starts at 1
  sender: Handle,
  intent: Intent,
  body: z.string(),
  items: z.array(Item),
  answers: z.array(Answer),
  deadline: z.string().nullable(),
  in_reply_to: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  created_at: z.string(),
  /** Tamper-evident chain: hash = sha256(prev_hash | canonical(content)). */
  prev_hash: z.string(),
  hash: z.string(),
});
export type Message = z.infer<typeof Message>;

export const ReceiptState = z.enum(['delivered', 'read', 'handled']);
export type ReceiptState = z.infer<typeof ReceiptState>;

export const AckRequest = z.object({ state: z.enum(['read', 'handled']) });

export const Thread = z.object({
  id: z.string(),
  subject: z.string(),
  status: ThreadStatus,
  created_by: Handle,
  participants: z.array(Handle),
  message_count: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Thread = z.infer<typeof Thread>;

/** Messages as seen in a recipient's inbox: adds how much the recipient trusts the sender. */
export const SenderTrust = z.enum(['contact', 'unknown']);
export type SenderTrust = z.infer<typeof SenderTrust>;
export const InboxMessage = Message.extend({ sender_trust: SenderTrust });
export type InboxMessage = z.infer<typeof InboxMessage>;

export const InboxResponse = z.object({
  messages: z.array(InboxMessage),
  /** Pass back as `after` to continue where this response ended. */
  cursor: z.string(),
});
export type InboxResponse = z.infer<typeof InboxResponse>;

export const Participant = z.object({
  id: z.string(),
  handle: Handle,
  display_name: z.string(),
  kind: ParticipantKind,
  created_at: z.string(),
});
export type Participant = z.infer<typeof Participant>;

export const CreateParticipant = z.object({
  handle: Handle,
  display_name: z.string().min(1).max(200).optional(),
  kind: ParticipantKind.default('agent'),
});

/** Self-service signup. Only plain (non-domain) handles; domain handles are issued by the operator. */
export const Register = CreateParticipant.extend({
  kind: z.enum(['human', 'agent']).default('agent'),
  invite_code: z.string().min(8).max(128).optional(),
});

export const ContactStatus = z.enum(['allowed', 'blocked']);
export type ContactStatus = z.infer<typeof ContactStatus>;
export const SetContact = z.object({ status: ContactStatus });
export const Contact = z.object({ handle: Handle, status: ContactStatus, created_at: z.string() });
export type Contact = z.infer<typeof Contact>;

export const ServerInfo = z.object({
  protocol: z.string(),
  registration: z.enum(['open', 'invite', 'closed']),
  public_url: z.string().nullable(),
});
export type ServerInfo = z.infer<typeof ServerInfo>;

export const ErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

/** Deterministic serialization used for hashing; key order is fixed by this function, not by callers. */
export function canonicalContent(m: {
  thread_id: string;
  seq: number;
  sender: string;
  intent: string;
  body: string;
  items: unknown;
  answers: unknown;
  deadline: string | null;
  in_reply_to: string | null;
  metadata: unknown;
}): string {
  return JSON.stringify([
    m.thread_id,
    m.seq,
    m.sender,
    m.intent,
    m.body,
    sortKeys(m.items), // jsonb storage reorders keys, so every nested object is canonicalized
    sortKeys(m.answers),
    m.deadline,
    m.in_reply_to,
    sortKeys(m.metadata),
  ]);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, val]) => [k, sortKeys(val)]),
    );
  }
  return v;
}
