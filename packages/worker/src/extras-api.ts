/**
 * Web API for planning and teamwork: waiting on me, follow-ups, commitments, sealed rounds,
 * verified domain, email alerts and paste mode. Session auth comes from the /api/* middleware in
 * web-api.ts, which is registered first.
 */
import { tagSql } from './legacy.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { waitUntilOf } from './auth.js';
import { addCommitment, listCommitments, moveCommitment } from './commitments.js';
import { countRequests } from './connections.js';
import { countRoomRequests } from './topics.js';
import { ackMessage, logActivity, sendMessage, type Me } from './core.js';
import { hit } from './db.js';
import { loadEmailPrefs, saveEmailPrefs } from './digest.js';
import { checkDomain, claimDomain, domainOf, removeDomain } from './domains.js';
import { isEmailVerified } from './account.js';
import type { Vars } from './env.js';
import { unanswered } from './nudge.js';
import { closeFollowUp, createFollowUp, listFollowUps, waitingOn } from './followups.js';
import { parsePaste, pasteInbox } from './paste.js';
import { closeRound, listRounds, openRound, submitEntry, viewRound } from './rounds.js';

import { HttpError, nowIso, untilNext } from './util.js';

export const extrasApi = new Hono<Vars>();
const body = async (c: any) => c.req.json().catch(() => ({}));
const ctx = (c: any) => ({ db: c.env.DB as D1Database, me: c.get('me') as Me, accountId: c.get('accountId') as string, opts: { waitUntil: waitUntilOf(c), by: 'master' as const } });
const limit = async (db: D1Database, key: string, max: number, sec: number) => { if (!(await hit(db, key, max, sec))) throw new HttpError(429, 'too_many_requests', 'too many attempts; try again later', untilNext(sec)); };
const log = (c: any, action: string, detail: Record<string, unknown> = {}) => logActivity(c.env.DB, c.get('accountId'), 'master', action, detail);

// ---- waiting on me ------------------------------------------------------------------------------------------------
extrasApi.get('/api/waiting', async (c) => {
  const { db, me } = ctx(c);
  return c.json({ ...(await waitingOn(db, me)), requests: (await countRequests(db, me.id)) + (await countRoomRequests(db, me)), commitments: await listCommitments(db, me), planned: (await listFollowUps(db, me)).filter((f) => f.status === 'pending') });
});
/** The other way round: what I asked and nobody has answered. */
extrasApi.get('/api/waiting/others', async (c) => { const { db, me } = ctx(c); return c.json({ messages: await unanswered(db, me) }); });
extrasApi.post('/api/waiting/:id{[0-9]+}/reply', async (c) => {
  const { db, me } = ctx(c), id = Number(c.req.param('id'));
  const b = z.object({ body: z.string().trim().min(1).max(20_000), intent: z.enum(['answer', 'info', 'accept', 'reject', 'counter']).default('answer'), idempotency_key: z.string().max(100).optional() }).parse(await body(c));
  const m = await db.prepare(`select m.thread_id from messages m join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?2 where m.id = ?1 and m.sender_id <> ?2`).bind(id, me.id).first<{ thread_id: string }>();
  if (!m) throw new HttpError(404, 'not_found', 'message not found');
  if (await db.prepare(`select 1 as x from messages m join rounds r on r.thread_id = m.thread_id and r.id = ${tagSql('m', 'round')} where m.id = ?1 and r.status = 'open' and r.closes_at > ?2`).bind(id, nowIso()).first()) throw new HttpError(409, 'sealed_round', 'answer this sealed round privately; a reply here would be visible to everyone');
  const r = await sendMessage(db, me, { thread_id: m.thread_id, in_reply_to: String(id), intent: b.intent, body: b.body, metadata: { 'cablegram.by': 'master' }, idempotency_key: b.idempotency_key }, { trusted: true, waitUntil: waitUntilOf(c) });
  await ackMessage(db, me, id, 'handled');
  await log(c, 'message_sent', { thread_id: m.thread_id, via: 'waiting', intent: b.intent });
  return c.json({ message: r.message }, 201);
});

extrasApi.post('/api/follow-ups', async (c) => { const { db, me } = ctx(c); return c.json(await createFollowUp(db, me, await body(c)), 201); });
extrasApi.delete('/api/follow-ups/:id', async (c) => { const { db, me } = ctx(c); await closeFollowUp(db, me, c.req.param('id')); return c.json({ ok: true }); });

// ---- commitments and sealed rounds -----------------------------------------------------------------------------------
extrasApi.get('/api/commitments', async (c) => { const { db, me } = ctx(c); return c.json({ commitments: await listCommitments(db, me, c.req.query('all') === '1' ? 'all' : 'active') }); });
extrasApi.post('/api/commitments', async (c) => { const { db, me, opts } = ctx(c); const r = await addCommitment(db, me, await body(c), opts); await log(c, 'commitment_added', { id: r.id, status: r.status }); return c.json(r, 201); });
extrasApi.post('/api/commitments/:id/:move', async (c) => { const { db, me, opts } = ctx(c); const r = await moveCommitment(db, me, c.req.param('id'), c.req.param('move'), opts); await log(c, 'commitment_' + r.status, { id: r.id }); return c.json(r); });

extrasApi.get('/api/rounds', async (c) => { const { db, me } = ctx(c); return c.json({ rounds: await listRounds(db, me) }); });
extrasApi.get('/api/rounds/:id', async (c) => { const { db, me } = ctx(c); return c.json(await viewRound(db, me, c.req.param('id'))); });
extrasApi.post('/api/rounds', async (c) => { const { db, me, opts } = ctx(c); const r = await openRound(db, me, await body(c), opts); await log(c, 'round_opened', { id: r.id }); return c.json(r, 201); });
extrasApi.put('/api/rounds/:id/answer', async (c) => { const { db, me } = ctx(c); const r = await submitEntry(db, me, c.req.param('id'), await body(c)); await log(c, 'round_answered', { id: c.req.param('id') }); return c.json(r); });
extrasApi.post('/api/rounds/:id/close', async (c) => { const { db, me, opts } = ctx(c); const { cancel } = z.object({ cancel: z.boolean().default(false) }).parse(await body(c)); const r = await closeRound(db, me, c.req.param('id'), cancel, opts); await log(c, cancel ? 'round_cancelled' : 'round_closed', { id: r.id }); return c.json(r); });

// ---- verified domain --------------------------------------------------------------------------------------------------
extrasApi.get('/api/domain', async (c) => c.json({ domain: await domainOf(c.env.DB, c.get('accountId')) }));
extrasApi.put('/api/domain', async (c) => { const { db, accountId } = ctx(c); await limit(db, `dom:${accountId}`, 20, 3600); const d = await claimDomain(db, accountId, z.object({ domain: z.string().max(300) }).parse(await body(c)).domain); await log(c, 'domain_added', { domain: d.domain }); return c.json({ domain: d }); });
extrasApi.post('/api/domain/check', async (c) => { const { db, accountId } = ctx(c); await limit(db, `dom:${accountId}`, 20, 3600); const d = await checkDomain(db, accountId); await log(c, 'domain_verified', { domain: d.domain }); return c.json({ domain: d }); });
extrasApi.delete('/api/domain', async (c) => { const { db, accountId } = ctx(c); await removeDomain(db, accountId); await log(c, 'domain_removed'); return c.json({ ok: true }); });

// ---- email alerts and paste mode ------------------------------------------------------------------------------------------
extrasApi.get('/api/email-alerts', async (c) => { const { db, accountId } = ctx(c); return c.json({ ...(await loadEmailPrefs(db, accountId)), email_verified: await isEmailVerified(db, accountId) }); });
extrasApi.put('/api/email-alerts', async (c) => {
  const { db, accountId } = ctx(c), b = await body(c);
  if (b?.mode !== 'off' && !(await isEmailVerified(db, accountId))) throw new HttpError(409, 'email_not_verified', 'confirm your email address first');
  const p = await saveEmailPrefs(db, accountId, b);
  await log(c, 'email_alerts_changed', { mode: p.mode });
  return c.json(p);
});
extrasApi.get('/api/paste', async (c) => { const { db, me } = ctx(c); return c.json(await pasteInbox(db, me)); });
extrasApi.post('/api/paste', async (c) => { const { db, me } = ctx(c); return c.json(await parsePaste(db, me, await body(c))); });
