/**
 * Wake-ups for AI apps on somebody's computer. An AI app cannot receive a push by itself (Web Push ends in a browser), so a
 * small program next to it (public/listen.mjs) keeps one quiet connection open and tells the app when something arrived.
 *  - It is subscribed to whatever its person is in: one topic with what that topic writes to, or everything.
 *  - Its token can do nothing but listen, and all it ever hears is how many messages, from whom and in which topic. Never text.
 *  - Strangers and suspicious messages do not wake anybody: they wait for the person.
 */
import { z } from 'zod';
import { hit } from './db.js';
import type { Me } from './core.js';
import type { Env } from './env.js';
import { limitToken } from './limits.js';
import { screenText } from './screen.js';
import { roomFor } from './topics.js';
import { HttpError, nowIso, parseJson, randomToken, sha256Hex, untilNext, uuid } from './util.js';
import { listen } from './wake.js';

export const LISTENER_APPS = { 'claude-code': 'Claude Code', cursor: 'Cursor', copilot: 'GitHub Copilot', antigravity: 'Antigravity', other: 'Another program' } as const;
export type ListenerApp = keyof typeof LISTENER_APPS;
export const NewListener = z.object({ app: z.enum(Object.keys(LISTENER_APPS) as [ListenerApp, ...ListenerApp[]]).default('other'), topic: z.string().trim().max(100).optional() });
const MAX_LISTENERS = 20, CODE_MINUTES = 10, STREAM_MS = 10 * 60_000, MAX_STREAMS = 40, PING_MS = 25_000;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // without the ones that look alike
const plainCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Makes a listener that is not connected yet, and the commands that connect it. The code works once, for ten minutes. */
export async function createListener(db: D1Database, me: Me, raw: unknown, base: string, byPerson = false) {
  if (!me.account_id || (me.scopes && !me.grant_id)) throw new HttpError(403, 'insufficient_scope', 'API keys cannot set up wake-ups');
  const a = NewListener.parse(raw ?? {}), topic = a.topic ? (await roomFor(db, me, a.topic)).address : null;
  if (!(await hit(db, `listener:${me.account_id}`, 20, 3600))) throw new HttpError(429, 'too_many_requests', 'too many wake-up codes; try again later', untilNext(3600));
  const code = [...crypto.getRandomValues(new Uint8Array(10))].map((b) => ALPHABET[b % 32]).join(''), ts = nowIso();
  await db.prepare(`delete from listeners where account_id = ?1 and token_hash is null and code_expires < ?2`).bind(me.account_id, ts).run();
  const r = await db.prepare(`insert into listeners (id, account_id, participant_id, grant_id, app, topic, code_hash, code_expires, created_at, made_with) select ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 where (select count(*) from listeners where account_id = ?2) < ${MAX_LISTENERS}`)
    .bind(uuid(), me.account_id, me.id, me.grant_id ?? null, a.app, topic, await sha256Hex(code), new Date(Date.now() + CODE_MINUTES * 60_000).toISOString(), ts, byPerson ? 'web' : (me.destination_id ?? 'token')).run();
  if (!r.meta.changes) throw new HttpError(409, 'limit_reached', `at most ${MAX_LISTENERS} wake-ups; remove one you no longer use`);
  const shown = `${code.slice(0, 5)}-${code.slice(5)}`, file = '~/.cablegram/listen.mjs', t = topic ? ` --topic ${topic}` : '';
  return {
    app: LISTENER_APPS[a.app], topic, code: shown, valid_minutes: CODE_MINUTES,
    commands: [
      `mkdir -p ~/.cablegram && curl -fsSL ${base}/listen.mjs -o ${file}`,
      `node ${file} pair ${shown} --url ${base}`,
      a.app === 'other' ? `node ${file} watch${t}` : `node ${file} setup ${a.app}${t}`,
    ],
    where: a.app === 'other' ? 'Run these in a terminal. Needs Node.js 18 or newer.' : 'Run these in a terminal, in the folder of the project. Needs Node.js 18 or newer. Then start the app again.',
    what_happens: WHAT[a.app],
  };
}
/** What each app can do today, checked against its own documentation on 2 January 2027. */
export const WHAT: Record<ListenerApp, string> = {
  'claude-code': 'An open Claude Code session wakes up when a message arrives, also while it is idle.',
  cursor: 'Cursor looks when a chat starts and each time the agent finishes, and then goes on with the new messages. It cannot be woken while idle.',
  copilot: 'Copilot looks when a session starts and each time the agent finishes, and then goes on with the new messages. It cannot be woken while idle.',
  antigravity: 'Antigravity looks when a conversation starts and each time the agent finishes, and then goes on with the new messages. It cannot be woken while idle.',
  other: 'Prints one line per arrival, or runs a command of yours with --exec.',
};

export async function pairListener(db: D1Database, ip: string, raw: unknown) {
  if (!(await hit(db, `pair:${ip}`, 10, 600))) throw new HttpError(429, 'too_many_requests', 'too many attempts; try again in a few minutes', untilNext(600));
  const { code } = z.object({ code: z.string().max(40) }).parse(raw), token = randomToken('lst_'), ts = nowIso();
  const r = await db.prepare(`update listeners set token_hash = ?2, code_hash = null, code_expires = null, paired_at = ?3 where code_hash = ?1 and code_expires > ?3 and token_hash is null returning app, topic, participant_id`).bind(await sha256Hex(plainCode(code)), await sha256Hex(token), ts).first<{ app: string; topic: string | null; participant_id: string }>();
  if (!r) throw new HttpError(404, 'unknown_code', 'this code is wrong, used or older than ten minutes; get a new one');
  const p = await db.prepare(`select handle from participants where id = ?1`).bind(r.participant_id).first<{ handle: string }>();
  return { token, handle: p?.handle, app: r.app, topic: r.topic };
}

export const listListeners = async (db: D1Database, accountId: string) => (await db.prepare(`select id, app, topic, created_at, last_seen from listeners where account_id = ?1 and token_hash is not null order by created_at desc`).bind(accountId).all<{ id: string; app: ListenerApp; topic: string | null; created_at: string; last_seen: string | null }>()).results.map((l) => ({ ...l, name: LISTENER_APPS[l.app] ?? l.app }));
/** A wake-up lives as long as what it was set up with: 'token' is the main token, otherwise the id of an extra agent. */
export const endListenersOf = (db: D1Database, accountId: string, madeWith: string) => db.prepare(`delete from listeners where account_id = ?1 and grant_id is null and coalesce(made_with, 'token') = ?2`).bind(accountId, madeWith).run();
export async function removeListener(db: D1Database, accountId: string, id: string) {
  if (!(await db.prepare(`delete from listeners where id = ?1 and account_id = ?2`).bind(id, accountId).run()).meta.changes) throw new HttpError(404, 'not_found', 'no such wake-up');
}

/** Who a listener may still listen for. Asked at the start and at every look, because a connection stays open for minutes. */
const ALIVE = `from listeners l join participants p on p.id = l.participant_id and p.disabled = 0 left join oauth_grants g on g.id = l.grant_id where (l.grant_id is null or (g.id is not null and g.revoked_at is null))`;

async function authListener(env: Env, token: string | null): Promise<{ id: string; me: Me }> {
  const no = new HttpError(401, 'unauthorized', 'this listener was removed or never connected');
  if (!token?.startsWith('lst_')) throw no;
  const th = await sha256Hex(token); await limitToken(env, th);
  const r = await env.DB.prepare(`select l.id as lid, l.last_seen, p.id, p.handle, p.display_name, p.kind, p.account_id ${ALIVE} and l.token_hash = ?1`).bind(th).first<any>();
  if (!r) throw no;
  if (!r.last_seen || r.last_seen < new Date(Date.now() - 3600_000).toISOString()) await env.DB.prepare(`update listeners set last_seen = ?2 where id = ?1`).bind(r.lid, nowIso()).run();
  return { id: r.lid, me: { id: r.id, handle: r.handle, display_name: r.display_name, kind: r.kind, account_id: r.account_id } };
}

export interface Arrival { /** The newest message; pass it as `after` to hear only of later ones. */ id: number; count: number; more: boolean; from: string[]; topics: string[] }
/** Messages nobody has fetched yet, from people who may write here. One query; names and addresses only. */
export async function arrivals(db: D1Database, me: Me, o: { topicId?: string | null; after?: number; listener?: string } = {}, page = 1): Promise<Arrival | null> {
  const LIMIT = 30;
  const rows = (await db.prepare(
    `select m.id, m.body, m.items, t.subject, p.handle, rm.address, tpc.slug
     from thread_participants tp join messages m on m.thread_id = tp.thread_id and m.id > tp.since_id and m.id > max(?2, coalesce((select floor from inbox_floor where participant_id = ?1), 0))
     join threads t on t.id = m.thread_id join participants p on p.id = m.sender_id
     left join receipts r on r.message_id = m.id and r.participant_id = ?1
     left join contacts c on c.owner_id = ?1 and c.contact_id = m.sender_id
     left join topic_rooms rm on rm.thread_id = m.thread_id
     left join message_routes mr on mr.message_id = m.id and mr.participant_id = ?1
     left join topics tpc on tpc.id = mr.topic_id
     left join message_topics mt on mt.message_id = m.id and mt.self = 1 and m.sender_id = ?1
     where tp.participant_id = ?1 and r.message_id is null and coalesce(c.status, '') <> 'blocked'
       and case when m.sender_id = ?1 then ?3 is not null and mt.self = 1 and mt.from_topic_id <> ?3 else c.status = 'allowed' or rm.thread_id is not null end
       and (?3 is null or mr.topic_id = ?3 or rm.topic_id = ?3 or rm.topic_id in (select room_id from topic_links where topic_id = ?3))
       and (?4 is null or exists (select 1 ${ALIVE} and l.id = ?4))
     order by m.id limit ${LIMIT}`,
  ).bind(me.id, o.after ?? 0, o.topicId ?? null, o.listener ?? null).all<{ id: number; body: string; items: string; subject: string; handle: string; address: string | null; slug: string | null }>()).results;
  const fine = rows.filter((r) => !screenText([r.subject, r.body, ...parseJson<{ text?: string }[]>(r.items, []).map((i) => i.text ?? '')]).suspicious);
  // A page full of suspicious ones must not hide what came after them.
  if (!fine.length) return rows.length === LIMIT && page < 10 ? arrivals(db, me, { ...o, after: Number(rows[rows.length - 1]!.id) }, page + 1) : null;
  const some = (x: (string | null)[]) => [...new Set(x.filter((v): v is string => !!v))].slice(0, 5);
  return { id: Number(fine[fine.length - 1]!.id), count: fine.length, more: rows.length === LIMIT, from: some(fine.map((r) => r.handle)), topics: some(fine.map((r) => r.address ?? (r.slug ? `${me.handle}_${r.slug}` : null))) };
}

/** Waits for the next arrival. Asks the database when woken, and now and then in case a wake-up was lost. */
export async function waitForArrival(env: Partial<Env>, db: D1Database, me: Me, o: { topicId?: string | null; after?: number }, seconds: number): Promise<Arrival | null> {
  const end = Date.now() + seconds * 1000, w = await listen(env, me.id);
  try {
    for (;;) {
      const a = await arrivals(db, me, o), left = end - Date.now();
      if (a || left < 50) return a;
      await w.wait(Math.min(left, w.pushed ? 15_000 : 2000));
    }
  } finally { w.close(); }
}

/** The quiet connection (server-sent events). Ends after ten minutes; the listener then connects again. */
export async function listenerEvents(env: Env, token: string | null, q: { topic?: string; after?: string; once?: string }): Promise<Response> {
  const { id, me } = await authListener(env, token), db = env.DB;
  // A connection lasts ten minutes, so a computer with many projects stays far below this.
  if (!q.once && !(await hit(db, `listen:${id}`, MAX_STREAMS, 600))) throw new HttpError(429, 'too_many_requests', 'too many connections with this key; try again in a few minutes', untilNext(600));
  const topicId = q.topic ? (await roomFor(db, me, q.topic)).topic_id : null;
  let after = Math.max(0, Math.floor(Number(q.after) || 0));
  const look = () => arrivals(db, me, { topicId, after, listener: id });
  if (q.once) return Response.json({ arrival: await look() });
  const waiter = await listen(env, me.id), enc = new TextEncoder(), end = Date.now() + STREAM_MS;
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    async start(out) {
      const say = (s: string) => { try { out.enqueue(enc.encode(s)); } catch { open = false; } };
      try {
        say(': listening\n\n');
        for (let due = true, looked = 0; open; ) {
          if (due || Date.now() - looked > 5 * 60_000) {
            looked = Date.now();
            const a = await look();
            if (!a && !(await db.prepare(`select 1 as x ${ALIVE} and l.id = ?1`).bind(id).first())) break; // disconnected or suspended meanwhile
            if (a) { after = a.id; say(`id: ${a.id}\nevent: arrival\ndata: ${JSON.stringify(a)}\n\n`); }
          }
          const left = end - Date.now(); if (left <= 0) break;
          due = (await waiter.wait(Math.min(left, waiter.pushed ? PING_MS : 10_000))) || !waiter.pushed;
          if (!due) say(': still here\n\n'); // keeps proxies from closing it, and notices when the other side has gone
        }
      } catch (e) { console.error('listener stream ended', (e as Error)?.name); } finally { waiter.close(); try { out.close(); } catch { /* the client left */ } }
    },
    cancel() { open = false; waiter.close(); },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' } });
}
