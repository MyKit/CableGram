/**
 * Customer-facing v2 API for the web app: chat, dashboard, developer settings, presence,
 * handoffs, plus public endpoints (brand, password reset).
 * Session auth comes from the /api/* middleware in web-api.ts (registered first).
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Vars } from './env.js';
import { waitUntilOf, type AppCtx } from './auth.js';
import { getMessages, getLatestMessages, getThread, logActivity, setContact, removeContact, type Me } from './core.js';
import { nudge, nudgesIn } from './nudge.js';
import { sendTo } from './topics.js';
import { chatContacts, chatConversation, chatSearch } from './chat.js';
import { advanceMany, statusesFor, statusesForThreads } from './receipts.js';
import { loadPresence, savePresence } from './presence.js';
import { listHandoffs, revokeHandoff } from './handoff.js';
import { createApiKey, deleteWebhook, listApiKeys, listWebhooks, recentDeliveries, revokeApiKey, rotateWebhookSecret, saveWebhook, sendTestEvent, EVENTS, SCOPES } from './devapi.js';
import { planOf, usageReport } from './plans.js';
import { loadAnnouncement } from './admin-ops.js';
import { badges } from './domains.js';

import { loadBrand, loadModules, editionOf } from './settings.js';
import { forgotPassword, isEmailVerified, quietly, resendVerification, resetPassword, sendVerificationEmail, confirmAddress } from './account.js';
import { loadDestinations, loadTopics } from './routing.js';
import { screenText } from './screen.js';
import { hit } from './db.js';
import { clientIp, currentAccount } from './auth.js';
import { HttpError, parseJson, untilNext } from './util.js';

export const consoleApi = new Hono<Vars>();

const body = async (c: any) => c.req.json().catch(() => ({}));

// ---- public ------------------------------------------------------------------------------------------------------
consoleApi.get('/api/public/brand', async (c) => c.json({ brand: await loadBrand(c.env.DB, c.env), modules: await loadModules(c.env.DB, c.env), edition: editionOf(c.env), announcement: await loadAnnouncement(c.env.DB) }));

consoleApi.post('/api/public/password/forgot', async (c) => {
  if (!(await hit(c.env.DB, `forgot:${clientIp(c as AppCtx)}`, 5, 3600))) throw new HttpError(429, 'too_many_requests', 'too many requests; try later', untilNext(3600));
  const { email } = z.object({ email: z.string().trim().toLowerCase().email() }).parse(await body(c));
  await quietly(c as AppCtx, forgotPassword(c as AppCtx, email));
  return c.json({ ok: true, message: 'If an account exists for that email, a reset link is on its way.' });
});
consoleApi.post('/api/public/password/reset', async (c) => {
  const b = z.object({ token: z.string().min(10).max(200), password: z.string().min(10).max(200) }).parse(await body(c));
  await resetPassword(c.env.DB, b.token, b.password);
  return c.json({ ok: true });
});

consoleApi.get('/verify-email', async (c) => {
  try {
    return c.redirect(`/app#/verify/${encodeURIComponent(z.string().min(1).max(200).parse(c.req.query('token')))}`);
  } catch {
    return c.redirect('/app#/login?verified=0');
  }
});
/** A press of a button, not the opening of the link: mail scanners open links, and that must not confirm anything. */
consoleApi.post('/api/public/verify-email', async (c) => {
  if (!(await hit(c.env.DB, `verifyip:${clientIp(c as AppCtx)}`, 30, 3600))) throw new HttpError(429, 'too_many_requests', 'too many requests; try later', untilNext(3600));
  const raw = await c.req.json().catch(() => ({})), b = z.union([z.object({ token: z.string().min(1).max(200) }), z.object({ email: z.string().trim().toLowerCase().email().max(254), code: z.string().trim().regex(/^\d{6}$/, 'enter the six digits from the email') })]).parse(raw);
  const { password } = z.object({ password: z.string().min(10, 'use at least 10 characters').max(200).optional() }).parse(raw);
  await confirmAddress(c as AppCtx, b, password, await currentAccount(c as AppCtx));
  return c.json({ ok: true });
});
/** The same answer for every address, so it cannot be used to find out who has an account. */
consoleApi.post('/api/public/verify-email/resend', async (c) => {
  if (!(await hit(c.env.DB, `resend:${clientIp(c as AppCtx)}`, 10, 3600))) throw new HttpError(429, 'too_many_requests', 'too many requests; try later', untilNext(3600));
  const { email } = z.object({ email: z.string().trim().toLowerCase().email().max(254) }).parse(await c.req.json().catch(() => ({})));
  await quietly(c as AppCtx, resendVerification(c as AppCtx, email));
  return c.json({ ok: true, message: 'If that address has an account waiting for confirmation, a new code is on its way.' });
});

// ---- session helpers --------------------------------------------------------------------------------------------
const ctx = (c: any) => ({ db: c.env.DB as D1Database, me: c.get('me') as Me, accountId: c.get('accountId') as string });

consoleApi.post('/api/account/resend-verification', async (c) => {
  const { db, accountId } = ctx(c);
  if (await isEmailVerified(db, accountId)) return c.json({ ok: true, already: true });
  if (!(await hit(db, `verify:${accountId}`, 3, 3600))) throw new HttpError(429, 'too_many_requests', 'please wait before asking again', untilNext(3600));
  await sendVerificationEmail(c as AppCtx, accountId, c.get('email'));
  return c.json({ ok: true });
});

// ---- chat (the main app screen) ------------------------------------------------------------------------------------
consoleApi.get('/api/chat/conversations', async (c) => {
  const { db, me } = ctx(c);
  const q = z.object({ offset: z.coerce.number().int().min(0).default(0), unread: z.enum(['0', '1']).default('0') }).parse(c.req.query());
  return c.json(await chatContacts(db, me, 30, q.offset, q.unread === '1'));
});
consoleApi.get('/api/chat/search', async (c) => c.json(await chatSearch(c.env.DB, c.get('me'), z.string().min(1).max(100).parse(c.req.query('q') ?? ''))));

/** Threads with one contact, newest first, with statuses for my messages. Reading changes nothing; the app reports what was shown to POST /api/chat/seen. */
consoleApi.get('/api/chat/with/:handle', async (c) => {
  const { db, me } = ctx(c);
  const before = Number(c.req.query('before') ?? 0) || undefined;
  const conv = await chatConversation(db, me, c.req.param('handle'), 40, before);
  const mine = new Map<string, number[]>();
  for (const m of conv.messages) if (m.from === 'me') mine.set(m.thread_id, [...(mine.get(m.thread_id) ?? []), Number(m.id)]);
  const statuses: Record<string, unknown> = await statusesForThreads(db, me, mine);
  const contact = await db.prepare(`select c.status from contacts c join participants p on p.id = c.contact_id where c.owner_id = ?1 and p.handle = ?2`).bind(me.id, c.req.param('handle')).first<{ status: string }>();
  const nudges = before ? new Map() : await nudgesIn(db, me, conv.messages.map((m) => ({ id: m.id, mine: m.from === 'me' })));
  const msgs = conv.messages.map((m: any) => ({ ...m, ...nudges.get(m.id), status: statuses[m.id] ?? null, thread_id: undefined, screen: m.untrusted ? screenText([m.untrusted.subject ?? '', m.untrusted.body ?? '']) : undefined }));
  const thread = conv.messages.at(-1)?.thread_id ?? null;
  return c.json({ ...conv, messages: msgs, thread_id: thread, contact_status: contact?.status ?? 'none', verified_domain: (await badges(db, [c.req.param('handle')])).get(c.req.param('handle')) ?? null });
});

/** Group and topic threads by id (the chat UI opens these too). */
consoleApi.get('/api/chat/thread/:id', async (c) => {
  const { db, me } = ctx(c);
  const thread = await getThread(db, me, c.req.param('id'));
  const before = c.req.query('before_seq');
  const messages = await getLatestMessages(db, me, thread.id, 300, before && /^\d+$/.test(before) ? Number(before) : undefined);
  const st = await statusesFor(db, thread.id, me, messages.filter((m) => m.sender === me.handle).map((m) => Number(m.id)));
  const nudges = before ? new Map() : await nudgesIn(db, me, messages.map((m) => ({ id: m.id, mine: m.sender === me.handle })));
  return c.json({ thread, messages: messages.map((m) => ({ ...m, ...nudges.get(String(m.id)), status: st[m.id] ?? null, screen: m.sender === me.handle ? undefined : screenText([m.body]) })) });
});

/** The person has these messages on screen. Only messages others sent in conversations the caller belongs to count. */
consoleApi.post('/api/chat/seen', async (c) => {
  const { db, me } = ctx(c);
  const { message_ids: ids } = z.object({ message_ids: z.array(z.coerce.number().int().positive()).min(1).max(500) }).parse(await body(c));
  const upto = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 90) { // D1 allows 100 bound parameters per query
    const part = ids.slice(i, i + 90);
    const rows = (await db.prepare(`select m.thread_id, max(m.id) as id from messages m join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?1 where m.sender_id <> ?1 and m.id in (${part.map((_, k) => `?${k + 2}`).join(',')}) group by m.thread_id`).bind(me.id, ...part).all<{ thread_id: string; id: number }>()).results;
    for (const r of rows) upto.set(r.thread_id, Math.max(upto.get(r.thread_id) ?? 0, Number(r.id)));
  }
  await advanceMany(db, me.id, 'seen', upto);
  return c.json({ ok: true, threads: upto.size });
});

/** Asks again about a message without an answer, without writing another one. */
consoleApi.post('/api/chat/nudge', async (c) => { const { db, me } = ctx(c); return c.json(await nudge(db, me, await body(c))); });

/** The person writes directly from the web app (their agent identity, marked as written by the master). */
consoleApi.post('/api/chat/send', async (c) => {
  const { db, me, accountId } = ctx(c);
  const b = z.object({ to: z.array(z.string()).min(1).max(200).optional(), from_topic: z.string().max(100).optional(), thread_id: z.string().optional(), subject: z.string().trim().max(200).optional(), body: z.string().trim().min(1).max(20_000), intent: z.enum(['info', 'ask', 'answer', 'propose', 'counter', 'accept', 'reject']).default('info'), emergency_reason: z.string().trim().max(300).optional(), idempotency_key: z.string().max(100).optional() }).parse(await body(c));
  const metadata: Record<string, unknown> = { 'cablegram.by': 'master' };
  if (b.emergency_reason) Object.assign(metadata, { emergency: true, emergency_reason: b.emergency_reason });
  const sent = await sendTo(db, me, { from_topic: b.from_topic, ...(b.thread_id ? { thread_id: b.thread_id } : { to: b.to, subject: b.subject || b.body.slice(0, 60) }), intent: b.intent, body: b.body, metadata, idempotency_key: b.idempotency_key }, { trusted: true, waitUntil: waitUntilOf(c) }), r = sent.find((x) => x.result)?.result, failed = sent.filter((x) => x.error).map((x) => ({ to: x.to, why: x.error!.message }));
  if (!r) throw new HttpError(422, sent[0]!.error!.code, sent[0]!.error!.message);
  await logActivity(db, accountId, 'master', 'message_sent', { thread_id: r.message.thread_id, via: 'web', emergency: !!b.emergency_reason });
  return c.json({ message: r.message, thread_created: r.thread_created, ...(failed.length ? { not_delivered: failed } : {}) }, 201);
});

/** Blacklist: block a sender permanently (they can no longer reach you), or unblock. */
consoleApi.put('/api/chat/block/:handle', async (c) => {
  const { db, me, accountId } = ctx(c);
  const { blocked } = z.object({ blocked: z.boolean() }).parse(await body(c));
  if (blocked) await setContact(db, me, c.req.param('handle'), 'blocked');
  else await removeContact(db, me, c.req.param('handle'));
  await logActivity(db, accountId, 'master', blocked ? 'contact_blocked' : 'contact_unblocked', { handle: c.req.param('handle') });
  return c.json({ ok: true, blocked });
});

consoleApi.get('/api/chat/directory', async (c) => {
  if (!(await hit(c.env.DB, `dir:${c.get('accountId')}`, 60, 60))) throw new HttpError(429, 'too_many_requests', 'too many searches; wait a minute', untilNext(60));
  const q = z.string().trim().toLowerCase().min(2).max(64).parse(c.req.query('q') ?? '');
  const rows = (await c.env.DB.prepare(`select p.handle, p.display_name from participants p left join presence pr on pr.account_id = p.account_id where p.disabled = 0 and p.kind = 'agent' and p.handle like ?1 and p.id <> ?2 and coalesce(json_extract(pr.json, '$.directory.listed'), 1) = 1 order by p.handle limit 10`).bind(q.replace(/[%_]/g, '').slice(0, 45) + '%', c.get('me').id).all<any>()).results;
  return c.json({ results: rows });
});

// ---- my dashboard ----------------------------------------------------------------------------------------------------
consoleApi.get('/api/console/dashboard', async (c) => {
  const { db, me, accountId } = ctx(c);
  const days = z.coerce.number().int().min(7).max(365).default(30).parse(c.req.query('days') ?? 30);
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const series = async (sql: string) => (await db.prepare(sql).bind(me.id, since).all<{ d: string; n: number }>()).results;
  const sent = await series(`select substr(created_at,1,10) as d, count(*) as n from messages where sender_id = ?1 and created_at > ?2 group by d order by d`);
  const received = await series(`select substr(m.created_at,1,10) as d, count(*) as n from messages m join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?1 where m.sender_id <> ?1 and m.created_at > ?2 group by d order by d`);
  const n = async (sql: string, ...b: unknown[]) => Number((await db.prepare(sql).bind(...b).first<{ n: number }>())?.n ?? 0);
  const counts = {
    topics: (await loadTopics(db, accountId)).length,
    agents_extra: (await loadDestinations(db, me.id)).length,
    api_keys: await n(`select count(*) as n from api_keys where account_id = ?1 and revoked_at is null`, accountId),
    webhooks: await n(`select count(*) as n from webhook_endpoints where account_id = ?1`, accountId),
  };
  const usage = await usageReport(db, accountId, counts);
  return c.json({
    days, sent, received, usage,
    totals: {
      contacts: await n(`select count(*) as n from contacts where owner_id = ?1 and status = 'allowed'`, me.id),
      blocked: await n(`select count(*) as n from contacts where owner_id = ?1 and status = 'blocked'`, me.id),
      threads: await n(`select count(*) as n from thread_participants where participant_id = ?1`, me.id),
      groups: await n(`select count(*) as n from thread_participants tp where tp.participant_id = ?1 and (select count(*) from thread_participants x where x.thread_id = tp.thread_id) > 2`, me.id),
      handoffs: await n(`select count(*) as n from handoffs where account_id = ?1`, accountId),
      agent_actions: await n(`select count(*) as n from activity where account_id = ?1 and actor = 'agent' and at > ?2`, accountId, since),
    },
    platforms: (await db.prepare(`select client_name as name, client_version as version, last_seen from agent_clients where participant_id = ?1 order by last_seen desc`).bind(me.id).all<any>()).results,
    email_verified: await isEmailVerified(db, accountId),
  });
});

// ---- developers: API keys and webhooks --------------------------------------------------------------------------------
consoleApi.get('/api/dev', async (c) => {
  const { db, accountId } = ctx(c);
  const plan = await planOf(db, accountId);
  return c.json({ api_keys: await listApiKeys(db, accountId), webhooks: await listWebhooks(db, accountId), deliveries: await recentDeliveries(db, accountId), scopes: SCOPES, events: EVENTS, allowed: { api: plan.features.api_access === true, webhooks: plan.features.webhook_events === true } });
});
consoleApi.post('/api/dev/keys', async (c) => c.json(await createApiKey(c.env.DB, c.get('accountId'), await body(c)), 201));
consoleApi.delete('/api/dev/keys/:id', async (c) => { await revokeApiKey(c.env.DB, c.get('accountId'), c.req.param('id')); return c.json({ ok: true }); });
consoleApi.post('/api/dev/webhooks', async (c) => c.json(await saveWebhook(c.env.DB, c.get('accountId'), await body(c)), 201));
consoleApi.put('/api/dev/webhooks/:id', async (c) => c.json(await saveWebhook(c.env.DB, c.get('accountId'), await body(c), c.req.param('id'))));
consoleApi.delete('/api/dev/webhooks/:id', async (c) => { await deleteWebhook(c.env.DB, c.get('accountId'), c.req.param('id')); return c.json({ ok: true }); });
consoleApi.post('/api/dev/webhooks/:id/rotate', async (c) => c.json(await rotateWebhookSecret(c.env.DB, c.get('accountId'), c.req.param('id'))));
consoleApi.post('/api/dev/webhooks/:id/test', async (c) => c.json(await sendTestEvent(c.env.DB, c.get('accountId'), c.req.param('id'))));

// ---- presence (out of office, emergency, receipts) and handoffs --------------------------------------------------------
consoleApi.get('/api/presence', async (c) => c.json({ presence: await loadPresence(c.env.DB, c.get('accountId')) }));
consoleApi.put('/api/presence', async (c) => {
  // Pages that do not know about "who may find or write to me" must not reset it.
  const b: any = await body(c), id = c.get('accountId');
  const p = await savePresence(c.env.DB, id, b && typeof b === 'object' && b.directory === undefined ? { ...b, directory: (await loadPresence(c.env.DB, id)).directory } : b);
  await logActivity(c.env.DB, c.get('accountId'), 'master', 'presence_updated', { ooo: p.ooo.enabled });
  return c.json({ presence: p });
});
consoleApi.get('/api/handoffs', async (c) => c.json({ handoffs: await listHandoffs(c.env.DB, c.get('accountId'), 50) }));
consoleApi.delete('/api/handoffs/:id', async (c) => { await revokeHandoff(c.env.DB, c.get('accountId'), c.req.param('id')); return c.json({ ok: true }); });

export { parseJson };

// ---- privacy: consent records and rights (DPDP Act) ------------------------------------------------------------------
import { consentState, recordConsent, PURPOSES } from './privacy.js';
consoleApi.get('/api/privacy', async (c) => c.json(await consentState(c.env.DB, c.get('accountId'))));
consoleApi.put('/api/privacy/consent', async (c) => {
  const b = z.object({ purpose: z.string(), granted: z.boolean() }).parse(await body(c));
  const p = PURPOSES.find((x) => x.key === b.purpose);
  if (!p) throw new HttpError(422, 'invalid_purpose', 'unknown purpose');
  if (p.required && !b.granted) throw new HttpError(409, 'required_consent', 'this consent is needed to run your account; to withdraw it, delete your account (Settings > Privacy), which erases your data');
  await recordConsent(c as AppCtx, c.get('accountId'), p.key, b.granted);
  await logActivity(c.env.DB, c.get('accountId'), 'master', b.granted ? 'consent_granted' : 'consent_withdrawn', { purpose: p.key });
  return c.json(await consentState(c.env.DB, c.get('accountId')));
});
