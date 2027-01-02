/** Web API (signed-in session) for connection requests, rules per connection, web push and invitations. */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Vars } from './env.js';
import { safeBaseUrl } from './env.js';
import type { AppCtx } from './auth.js';
import { hit } from './db.js';
import { logActivity } from './core.js';
import { answerRequest, cancelRequest, decideRequest, KINDS, listRequests, loadRules, requestConnection, saveRules, whoMay } from './connections.js';
import { loadPresence, savePresence } from './presence.js';
import { loadTopics } from './routing.js';
import { listChats, removeChat, setChecks } from './chats.js';
import { loadPolicy, savePolicy } from './policy.js';
import { createListener, LISTENER_APPS, listListeners, removeListener, WHAT } from './listeners.js';
import { addDevice, listDevices, pushToDevices, removeDevice, vapid } from './webpush.js';
import { loadBrand } from './settings.js';
import { changePeople, listRooms, openTopic, roomDetail, saveRules as saveRoomRules } from './topics.js';
import { removePermission } from './permissions.js';
import { HttpError, untilNext } from './util.js';

export const connectApi = new Hono<Vars>();
const body = async (c: any) => (await c.req.json().catch(() => ({}))) ?? {};
const did = (c: any, action: string, detail: Record<string, unknown> = {}) => logActivity(c.env.DB, c.get('accountId'), 'master', action, detail);

connectApi.get('/api/requests', async (c) => c.json(await listRequests(c.env.DB, c.get('me'))));
connectApi.post('/api/requests', async (c) => { const r = await requestConnection(c.env.DB, c.get('me'), await body(c)); await did(c, 'connection_requested', { handle: r.with }); return c.json(r, 201); });
connectApi.post('/api/requests/:id/decide', async (c) => { const r = await decideRequest(c.env.DB, c.get('me'), c.req.param('id'), await body(c)); await did(c, 'connection_decided', { handle: r.with, status: r.status }); return c.json(r); });
connectApi.post('/api/requests/:id/answer', async (c) => c.json(await answerRequest(c.env.DB, c.get('me'), c.req.param('id'), z.object({ answer: z.string() }).parse(await body(c)).answer)));
connectApi.delete('/api/requests/:id', async (c) => { await cancelRequest(c.env.DB, c.get('me'), c.req.param('id')); return c.json({ ok: true }); });

const topics = async (c: any) => (await loadTopics(c.env.DB, c.get('accountId'))).filter((t) => t.visibility === 'public').map((t) => ({ slug: t.slug, name: t.name }));
connectApi.get('/api/connection-options', async (c) => c.json({ kinds: KINDS, topics: await topics(c) }));
connectApi.get('/api/contacts/:handle/rules', async (c) => c.json({ rules: await loadRules(c.env.DB, c.get('me'), c.req.param('handle')), kinds: KINDS, topics: await topics(c) }));
connectApi.put('/api/contacts/:handle/rules', async (c) => { const rules = await saveRules(c.env.DB, c.get('me'), c.req.param('handle'), await body(c)); await did(c, 'contact_rules_set', { handle: c.req.param('handle') }); return c.json({ rules }); });

// ---- topics as rooms (creating, sorting and deleting them: /api/topics in web-api.ts) ----
connectApi.get('/api/rooms', async (c) => c.json(await listRooms(c.env.DB, c.get('me'))));
connectApi.post('/api/rooms', async (c) => c.json(await openTopic(c.env.DB, c.get('me'), z.object({ name: z.string().trim().min(2).max(60), description: z.string().trim().max(300).optional() }).parse(await body(c))), 201));
connectApi.get('/api/rooms/:address', async (c) => c.json(await roomDetail(c.env.DB, c.get('me'), c.req.param('address'), true)));
connectApi.put('/api/rooms/:address/rules', async (c) => { const rules = await saveRoomRules(c.env.DB, c.get('me'), c.req.param('address'), await body(c)); await did(c, 'topic_rules_set', { topic: c.req.param('address') }); return c.json({ rules }); });
connectApi.post('/api/rooms/:address/people', async (c) => { const b = await body(c), r = await changePeople(c.env.DB, c.get('me'), c.req.param('address'), b); await did(c, 'topic_people', { topic: c.req.param('address'), action: b.action, handles: b.handles }); return c.json(r); });

/** Takes one extra permission away from a connected app. */
connectApi.delete('/api/connections/:id/permissions/:scope', async (c) => { await removePermission(c.env.DB, c.get('accountId'), c.req.param('id'), c.req.param('scope')); await did(c, 'app_permission_removed', { access: c.req.param('scope') }); return c.json({ ok: true }); });

/** Who can find me and who may write to me. */
connectApi.get('/api/reach', async (c) => { const p = await loadPresence(c.env.DB, c.get('accountId')); return c.json({ listed: p.directory.listed, who: whoMay(p) }); });
connectApi.put('/api/reach', async (c) => {
  const b = z.object({ listed: z.boolean(), who: z.enum(['contacts', 'anyone']) }).parse(await body(c)), db = c.env.DB, id = c.get('accountId');
  await savePresence(db, id, { ...(await loadPresence(db, id)), directory: b }); await did(c, 'reach_changed', b);
  return c.json(b);
});

/** Wake-ups: programs next to an AI app that hear of new messages. */
connectApi.get('/api/chats', async (c) => c.json({ chats: await listChats(c.env.DB, c.get('accountId')), ask_in_new_chats: (await loadPolicy(c.env.DB, c.get('accountId'))).ask_in_new_chats }));
connectApi.put('/api/chats', async (c) => { const { ask_in_new_chats } = z.object({ ask_in_new_chats: z.boolean() }).parse(await body(c)); await savePolicy(c.env.DB, c.get('accountId'), { ...(await loadPolicy(c.env.DB, c.get('accountId'))), ask_in_new_chats }); return c.json({ ok: true }); });
connectApi.put('/api/chats/:id', async (c) => { const { checks } = z.object({ checks: z.enum(['on', 'paused', 'stopped']) }).parse(await body(c)); const r = await setChecks(c.env.DB, c.get('accountId'), c.req.param('id'), checks); await did(c, 'chat_checks_changed', { checks }); return c.json(r); });
connectApi.delete('/api/chats/:id', async (c) => { await removeChat(c.env.DB, c.get('accountId'), c.req.param('id')); await did(c, 'chat_removed'); return c.json({ ok: true }); });
connectApi.get('/api/listeners', async (c) => c.json({ listeners: await listListeners(c.env.DB, c.get('accountId')), apps: Object.entries(LISTENER_APPS).map(([id, name]) => ({ id, name, what: WHAT[id as keyof typeof WHAT] })) }));
connectApi.post('/api/listeners', async (c) => { const r = await createListener(c.env.DB, c.get('me'), await body(c), (c.env.PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, ''), true); await did(c, 'wake_up_created', { app: r.app, topic: r.topic }); return c.json(r, 201); });
connectApi.delete('/api/listeners/:id', async (c) => { await removeListener(c.env.DB, c.get('accountId'), c.req.param('id')); await did(c, 'wake_up_removed'); return c.json({ ok: true }); });

connectApi.get('/api/push', async (c) => c.json({ key: (await vapid(c.env.DB, c.env)).pub, devices: await listDevices(c.env.DB, c.get('accountId')) }));
connectApi.post('/api/push', async (c) => { if (!(await hit(c.env.DB, `pushadd:${c.get('accountId')}`, 30, 3600))) throw new HttpError(429, 'too_many_requests', 'try again later', untilNext(3600)); const b = await body(c), r = await addDevice(c.env.DB, c.get('accountId'), b); await did(c, 'push_device_added', { device: String(b.device ?? '').slice(0, 60) }); return c.json(r, 201); });
connectApi.delete('/api/push/:id', async (c) => { await removeDevice(c.env.DB, c.get('accountId'), c.req.param('id')); return c.json({ ok: true }); });
connectApi.post('/api/push/test', async (c) => {
  if (!(await hit(c.env.DB, `notifytest:${c.get('accountId')}`, 10, 3600))) throw new HttpError(429, 'too_many_requests', 'too many test alerts; try again later', untilNext(3600));
  return c.json(await pushToDevices(c.env.DB, c.get('accountId'), { title: (await loadBrand(c.env.DB, c.env)).name, body: 'Notifications work on this device.', path: '/app#/settings/notifications', tag: 'test' }));
});
