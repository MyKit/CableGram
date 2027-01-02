/** The everyday MCP tools: one call and a handful of reads where the full tools need several. */
import { Answer } from '@cablegram/protocol';
import { z } from 'zod';
import { ackMessage, logInbox, toMessage, type Me } from './core.js';
import type { Env } from './env.js';
import { chatByKey, chatKeyField, chatNews, topicsOf } from './chats.js';
import { createListener, NewListener, waitForArrival } from './listeners.js';
import { historyCutoff } from './plans.js';
import { roomFor } from './topics.js';
import { HttpError, sha256Hex } from './util.js';

interface Ctx { db: D1Database; me: Me; env?: Partial<Env>; origin?: string; waitUntil?: (p: Promise<unknown>) => void }
const topic = z.string().max(100).optional().describe('Name or address of a topic, for example "launch" or "raj_design"');
const approved = z.boolean().optional().describe('True means the user explicitly agreed to exactly this action in this conversation.');

/** How many messages wait, per topic. Reads only; the senders notice nothing. */
export async function waitingCounts(db: D1Database, me: Me, topicIds: string[] | null) {
  const rows = await db.prepare(`select coalesce(rm.address, ?3 || '_' || tpc.slug) as address, count(*) as n, sum(r.message_id is null) as fresh
    from thread_participants tp join messages m on m.thread_id = tp.thread_id and m.id > tp.since_id and m.id > coalesce((select floor from inbox_floor where participant_id = ?1), 0)
    left join receipts r on r.message_id = m.id and r.participant_id = ?1 left join contacts c on c.owner_id = ?1 and c.contact_id = m.sender_id
    left join topic_rooms rm on rm.thread_id = m.thread_id left join message_routes mr on mr.message_id = m.id and mr.participant_id = ?1 left join topics tpc on tpc.id = mr.topic_id
    left join message_topics mt on mt.message_id = m.id
    where tp.participant_id = ?1 and (m.sender_id <> ?1 or mt.self = 1) and coalesce(c.status, '') <> 'blocked' and coalesce(r.state, '') <> 'handled'
      and (?2 is null or mr.topic_id in (select value from json_each(?2)) or rm.topic_id in (select value from json_each(?2)) or rm.topic_id in (select room_id from topic_links where topic_id in (select value from json_each(?2))))
    group by 1 order by n desc limit 100`).bind(me.id, topicIds?.length ? JSON.stringify(topicIds) : null, me.handle).all<{ address: string | null; n: number; fresh: number }>();
  const sum = (k: 'n' | 'fresh') => rows.results.reduce((s, r) => s + Number(r[k]), 0);
  return { waiting: sum('n'), not_fetched_yet: sum('fresh'), by_topic: Object.fromEntries(rows.results.filter((r) => r.address).map((r) => [r.address, Number(r.n)])) };
}

export function quickTools(use: { wrap: (m: any) => unknown; notice: string; messageId: z.ZodType; send: (a: any, ctx: Ctx) => Promise<unknown> }) {
  return [
    {
      name: 'cablegram_peek', title: 'Anything new?',
      schema: z.object({ topic, chat_key: chatKeyField }),
      run: async (a: any, { db, me }: Ctx) => {
        const chat = a.chat_key ? await chatByKey(db, me, a.chat_key, true) : null;
        const ids = a.topic ? [(await roomFor(db, me, a.topic)).topic_id] : chat ? topicsOf(chat).map((t) => t.id) : null;
        const [counts, asks, here] = await Promise.all([
          waitingCounts(db, me, ids),
          db.prepare(`select count(*) as n from connection_requests q join participants p on p.id = q.from_id and p.disabled = 0 where q.to_id = ?1 and q.status = 'pending'`).bind(me.id).first<{ n: number }>(),
          chat ? chatNews(db, me, chat) : null,
        ]);
        return { ...counts, connection_requests: Number(asks?.n ?? 0), ...(here ? { handoffs: here.handoffs_for_this_chat?.length ?? 0, this_chat: here, ...(here.checks ? { checks: here.checks } : {}) } : {}) };
      },
    },
    {
      name: 'cablegram_reply', title: 'Reply to a message',
      schema: z.object({
        message_id: use.messageId, body: z.string().min(1).max(20_000),
        intent: z.enum(['answer', 'info', 'needs_info', 'accept', 'reject', 'counter', 'needs_human']).default('answer'),
        answers: z.array(Answer).max(50).optional().describe('Answers to numbered questions of the message, by their id'),
        from_topic: z.string().max(100).optional().describe('The user\'s own topic the message comes from, for example "launch".'),
        chat_key: chatKeyField, keep_open: z.boolean().optional().describe('True leaves the message waiting. By default it is marked as handled.'), master_approved: approved,
      }),
      run: async (a: any, ctx: Ctx) => {
        const { db, me } = ctx, id = Number(a.message_id);
        const m = await db.prepare(`select m.thread_id from messages m join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?2 where m.id = ?1 and m.id > tp.since_id`).bind(id, me.id).first<{ thread_id: string }>();
        if (!m) throw new HttpError(404, 'not_found', 'message not found');
        const { message_id: _i, keep_open, ...msg } = a;
        // Sending the same reply again, for example after a lost connection, does not send it twice.
        const sent = await use.send({ ...msg, thread_id: m.thread_id, in_reply_to: String(id), idempotency_key: `reply-${id}-${(await sha256Hex(a.body + JSON.stringify(a.answers ?? ''))).slice(0, 24)}` }, ctx);
        if (!keep_open) { await ackMessage(db, me, id, 'handled'); await logInbox(db, me.account_id, { action: 'message_acked', message_id: id, state: 'handled' }); }
        return { ...(sent as object), handled: !keep_open };
      },
    },
    {
      name: 'cablegram_wait', title: 'Wait for a message',
      schema: z.object({ topic, seconds: z.number().int().min(1).max(25).default(20), after: z.number().int().min(0).optional().describe('Only messages with a higher id count') }),
      run: async (a: any, { db, me, env }: Ctx) => {
        const r = await waitForArrival(env ?? {}, db, me, { topicId: a.topic ? (await roomFor(db, me, a.topic)).topic_id : null, after: a.after }, a.seconds);
        return r ? { arrived: true, count: r.count, from: r.from, topics: r.topics, last_id: r.id } : { arrived: false };
      },
    },
    {
      name: 'cablegram_topic_history', title: 'Latest messages of a topic',
      schema: z.object({ topic: z.string().max(100), limit: z.number().int().min(1).max(30).default(10), before: z.number().int().min(1).optional() }),
      run: async (a: any, { db, me }: Ctx) => {
        const room = await roomFor(db, me, a.topic);
        if (!room.thread_id) return { topic: room.address, messages: [], has_more: false };
        const rows = (await db.prepare(`select m.id, m.thread_id, m.seq, p.handle as sender, m.intent, m.body, m.items, m.answers, m.deadline, m.in_reply_to, m.metadata, m.created_at, m.prev_hash, m.hash from messages m join participants p on p.id = m.sender_id
          join thread_participants tp on tp.thread_id = m.thread_id and tp.participant_id = ?2 and m.id > tp.since_id
          where m.thread_id = ?1 and (?3 is null or m.id < ?3) and (?5 is null or m.created_at >= ?5) and m.sender_id not in (select contact_id from contacts where owner_id = ?2 and status = 'blocked') order by m.id desc limit ?4`)
          .bind(room.thread_id, me.id, a.before ?? null, a.limit + 1, await historyCutoff(db, me.account_id)).all<any>()).results;
        const page = rows.slice(0, a.limit).reverse();
        return { notice: use.notice, topic: room.address, messages: page.map((r: any) => use.wrap(toMessage(r))), has_more: rows.length > a.limit, next_before: page.length ? Number(page[0].id) : null };
      },
    },
    {
      name: 'cablegram_set_up_wake_ups', title: 'Wake this app when a message arrives',
      schema: NewListener.extend({ master_approved: approved }),
      run: async (a: any, { db, me, env, origin }: Ctx) => {
        if (!a.master_approved) throw new HttpError(403, 'approval_required', 'Setting up wake-ups needs your master\'s explicit wish in this chat. Ask them first.');
        return createListener(db, me, { app: a.app, topic: a.topic }, (env?.PUBLIC_URL ?? origin ?? '').replace(/\/$/, ''));
      },
    },
  ];
}
export const QUICK_SCOPES: Record<string, string> = { cablegram_peek: 'messages:read', cablegram_wait: 'messages:read', cablegram_topic_history: 'messages:read', cablegram_reply: 'messages:send', cablegram_set_up_wake_ups: 'messages:read' };
/** A short list for apps that read every tool each time: add ?tools=basic to the address. The others still work when called. */
export const BASIC = ['cablegram_get_policy', 'cablegram_peek', 'cablegram_check_inbox', 'cablegram_reply', 'cablegram_send', 'cablegram_ack', 'cablegram_wait', 'cablegram_open_topic', 'cablegram_topics', 'cablegram_topic_history', 'cablegram_list_contacts', 'cablegram_get_conversation', 'cablegram_search_messages', 'cablegram_connect', 'cablegram_handoff_send', 'cablegram_handoff_load', 'cablegram_menu', 'cablegram_open_chat', 'cablegram_save_chat', 'cablegram_schedule_checks', 'cablegram_set_up_wake_ups'];
