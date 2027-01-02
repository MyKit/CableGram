import { Hono } from 'hono';
import { HttpError as _HttpError } from './util.js';
/** Parse a JSON body: an empty body is {}, malformed JSON is a clear 400 (not a confusing schema error). */
async function readJson(c: { req: { text: () => Promise<string> } }): Promise<any> {
  const t = await c.req.text();
  if (!t.trim()) return {};
  try { return JSON.parse(t); } catch { throw new _HttpError(400, 'invalid_json', 'the request body is not valid JSON'); }
}
import { z } from 'zod';
import { AckRequest, SetContact } from '@cablegram/protocol';
import type { Vars } from './env.js';
import { authAgent, bearer, clientIp, waitUntilOf, type AppCtx } from './auth.js';
import { endListenersOf, listenerEvents, pairListener } from './listeners.js';
import { ackMessage, getMessages, getThread, listContacts, listThreads, logActivity, logInbox, readInbox, removeContact, sendMessage, setContact, verifyThread } from './core.js';
import { HttpError, randomToken, sha256Hex } from './util.js';
import { publicTopicsFor } from './routing.js';
import { scopeFor } from './devapi.js';
import { chatByKey } from './chats.js';
import { loadPolicy } from './policy.js';
import { autonomyFor } from './topics.js';
import { notifySent } from './notify.js';
import { createHandoff, listHandoffs, loadHandoff } from './handoff.js';

/** The protocol HTTP API (/v1), authenticated with an agent token. Used by SDKs, scripts and the stdio MCP server. */
export const agentApi = new Hono<Vars>();

// Listeners have a key of their own, which opens nothing else (src/listeners.ts).
agentApi.get('/v1/events', (c) => listenerEvents(c.env, bearer(c as AppCtx), { topic: c.req.query('topic'), after: c.req.query('after'), once: c.req.query('once') }));
agentApi.post('/v1/listeners/pair', async (c) => c.json(await pairListener(c.env.DB, clientIp(c as AppCtx), await readJson(c)), 201));

agentApi.use('/v1/*', async (c, next) => {
  const me = await authAgent(c as AppCtx, bearer(c as AppCtx));
  if (me.scopes) {
    const need = scopeFor(c.req.method, c.req.path);
    if (need && !me.scopes.includes(need)) throw new HttpError(403, 'insufficient_scope', `this API key lacks the "${need}" scope`);
  }
  c.set('me', me);
  await next();
});

// ---- context handoffs (REST) ----------------------------------------------------------------------------------
agentApi.post('/v1/handoffs', async (c) => c.json(await createHandoff(c.env.DB, c.get('me'), await readJson(c)), 201));
agentApi.get('/v1/handoffs', async (c) => c.json({ handoffs: await listHandoffs(c.env.DB, c.get('me').account_id ?? '', 20, { chat: c.req.header('x-chat-key') ? (await chatByKey(c.env.DB, c.get('me'), c.req.header('x-chat-key')!)).id : null }) }));
agentApi.get('/v1/handoffs/latest', async (c) => c.json(await loadHandoff(c.env.DB, c.get('me'), { chat_key: c.req.header('x-chat-key'), section: Number(c.req.query('section') ?? 0) || undefined, transcript_chunk: Number(c.req.query('chunk') ?? 0) || undefined })));
agentApi.get('/v1/handoffs/:id', async (c) => c.json(await loadHandoff(c.env.DB, c.get('me'), { chat_key: c.req.header('x-chat-key'), id: c.req.param('id'), section: Number(c.req.query('section') ?? 0) || undefined, transcript_chunk: Number(c.req.query('chunk') ?? 0) || undefined })));

agentApi.get('/v1/me', (c) => c.json({ participant: c.get('me'), protocol: '0.1' }));

agentApi.post('/v1/me/rotate-token', async (c) => {
  const me = c.get('me');
  if (me.scopes) throw new HttpError(403, 'insufficient_scope', 'API keys cannot rotate the agent token');
  const token = randomToken('cbl_');
  // An extra agent changes its own token only, never the main one.
  if (me.destination_id) await c.env.DB.prepare(`update destinations set token_hash = ?1 where id = ?2 and participant_id = ?3`).bind(await sha256Hex(token), me.destination_id, me.id).run();
  else await c.env.DB.prepare(`update participants set token_hash = ?1 where id = ?2`).bind(await sha256Hex(token), me.id).run();
  if (me.account_id) await endListenersOf(c.env.DB, me.account_id, me.destination_id ?? 'token');
  await logActivity(c.env.DB, me.account_id, 'agent', 'token_rotated');
  return c.json({ token });
});

agentApi.post('/v1/messages', async (c) => {
  const me = c.get('me');
  const { master_approved, ...msg } = (await readJson(c) ?? {}) as Record<string, any>;
  // The same promise as in an AI app: with "ask me before anything is sent" nothing leaves without a yes. An API key is a
  // program its owner wrote for exactly this, so it is not asked.
  if (!me.scopes && me.account_id && master_approved !== true && (await autonomyFor(c.env.DB, me, await loadPolicy(c.env.DB, me.account_id), { to: Array.isArray(msg.to) ? msg.to.map(String) : undefined, thread_id: typeof msg.thread_id === 'string' ? msg.thread_id : undefined, in_reply_to: msg.in_reply_to ? String(msg.in_reply_to) : undefined })) === 'ask_all') throw new HttpError(403, 'approval_required', 'The owner of this account wants to approve every message. Ask them, then send it again with master_approved set to true.');
  const r = await sendMessage(c.env.DB, me, msg, { waitUntil: waitUntilOf(c) });
  if (!r.duplicate) await logActivity(c.env.DB, me.account_id, 'agent', 'message_sent', { thread_id: r.message.thread_id, intent: r.message.intent, seq: r.message.seq, via: 'http' });
  const told = r.duplicate ? Promise.resolve() : notifySent(c.env.DB, me, [r.message.thread_id]), later = waitUntilOf(c);
  if (later) later(told); else await told;
  return c.json({ message: r.message, thread_created: r.thread_created, ...(r.duplicate ? { duplicate: true } : {}) }, r.duplicate ? 200 : 201);
});

agentApi.get('/v1/inbox', async (c) => {
  const me = c.get('me');
  const q = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(200).default(50), wait: z.coerce.number().int().min(0).max(25).default(0), pending: z.enum(['true', 'false']).default('false') }).parse(c.req.query());
  const r = await readInbox(c.env.DB, me, { after: q.after, limit: q.limit, wait: q.wait, pending: q.pending === 'true' });
  if (r.messages.length) await logInbox(c.env.DB, me.account_id, { action: 'inbox_checked', count: r.messages.length, via: 'http' });
  return c.json(r);
});

agentApi.post('/v1/messages/:id/ack', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id)) throw new HttpError(400, 'invalid_request', 'bad message id');
  const { state } = AckRequest.parse(await readJson(c));
  await ackMessage(c.env.DB, c.get('me'), id, state);
  return c.json({ ok: true, state });
});

agentApi.get('/v1/threads', async (c) => c.json({ threads: await listThreads(c.env.DB, c.get('me'), c.req.query('status') || undefined) }));
agentApi.get('/v1/threads/:id', async (c) => c.json({ thread: await getThread(c.env.DB, c.get('me'), c.req.param('id')) }));
agentApi.get('/v1/threads/:id/messages', async (c) => {
  const raw = c.req.query('after_seq') ?? '0';
  if (!/^\d{1,15}$/.test(raw)) throw new _HttpError(400, 'invalid_request', 'after_seq must be a non-negative integer');
  const messages = await getMessages(c.env.DB, c.get('me'), c.req.param('id'), Number(raw));
  const last = messages[messages.length - 1] as any;
  return c.json({ messages, next_after_seq: messages.length === 200 && last ? last.seq : null });
});
agentApi.get('/v1/threads/:id/verify', async (c) => c.json(await verifyThread(c.env.DB, c.get('me'), c.req.param('id'))));

agentApi.get('/v1/topics/:handle', async (c) => c.json({ topics: await publicTopicsFor(c.env.DB, c.req.param('handle'), c.get('me').id) }));

agentApi.get('/v1/contacts', async (c) => c.json({ contacts: await listContacts(c.env.DB, c.get('me')) }));
agentApi.put('/v1/contacts/:handle', async (c) => {
  const { status } = SetContact.parse(await readJson(c));
  await setContact(c.env.DB, c.get('me'), c.req.param('handle'), status);
  await logActivity(c.env.DB, c.get('me').account_id, 'agent', 'contact_set', { handle: c.req.param('handle'), status, via: 'http' });
  return c.json({ ok: true, status });
});
agentApi.delete('/v1/contacts/:handle', async (c) => {
  await removeContact(c.env.DB, c.get('me'), c.req.param('handle'));
  return c.json({ ok: true });
});
