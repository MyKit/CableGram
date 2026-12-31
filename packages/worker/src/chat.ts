/** Read-side helpers for the chat interface: contacts with unread counts, per-contact history with "load more", and search. */
import { HttpError, parseJson } from './util.js';
import type { Me } from './core.js';
import { historyCutoff } from './plans.js';

export async function chatContacts(db: D1Database, me: Me, limit = 20, offset = 0, onlyUnread = false) {
  const rows = (await db.prepare(
    `select other.participant_id as pid, max(m.id) as last_id, count(*) as total,
            sum(case when m.sender_id <> ?1 and coalesce(r.state,'') <> 'handled' and m.sender_id not in (select contact_id from contacts where owner_id = ?1 and status = 'blocked') then 1 else 0 end) as unread
     from thread_participants mine
     join thread_participants other on other.thread_id = mine.thread_id and other.participant_id <> ?1
     join messages m on m.thread_id = mine.thread_id
     left join receipts r on r.message_id = m.id and r.participant_id = ?1
     where mine.participant_id = ?1 and mine.thread_id not in (select thread_id from topic_rooms where thread_id is not null)
     group by other.participant_id
     having (?2 = 0 or sum(case when m.sender_id <> ?1 and coalesce(r.state,'') <> 'handled' and m.sender_id not in (select contact_id from contacts where owner_id = ?1 and status = 'blocked') then 1 else 0 end) > 0)
     order by last_id desc limit ?3 offset ?4`,
  ).bind(me.id, onlyUnread ? 1 : 0, limit + 1, offset).all<any>()).results;
  const page = rows.slice(0, limit), cutoff = await historyCutoff(db, me.account_id);
  const marks = (from: number) => page.map((_, i) => `?${from + i}`).join(',');
  // Two queries for the whole page, not two per contact.
  const [people, lasts] = page.length ? await Promise.all([
    db.prepare(
      `select p.id, p.handle, p.display_name, c.status, (select client_name from agent_clients ac where ac.participant_id = p.id order by ac.last_seen desc limit 1) as platform
       from participants p left join contacts c on c.owner_id = ?1 and c.contact_id = p.id where p.id in (${marks(2)})`,
    ).bind(me.id, ...page.map((r) => r.pid)).all<any>(),
    db.prepare(`select m.id, substr(m.body, 1, 200) as body, m.created_at, m.intent, p.handle as sender from messages m join participants p on p.id = m.sender_id where m.id in (${marks(1)})`).bind(...page.map((r) => r.last_id)).all<any>(),
  ]) : [{ results: [] }, { results: [] }];
  const whoBy = new Map(people.results.map((p) => [p.id, p])), lastBy = new Map(lasts.results.map((m) => [m.id, m]));
  const out = [];
  for (const r of page) {
    const who = whoBy.get(r.pid), last = lastBy.get(r.last_id);
    out.push({
      handle: who.handle, name: who.display_name, trust: who.status === 'allowed' ? 'approved' : who.status === 'blocked' ? 'blocked' : 'not approved',
      platform: who.platform ?? null, unread: Number(r.unread ?? 0), messages: Number(r.total),
      last_message_at: last?.created_at, last_from: last?.sender === me.handle ? 'me' : last?.sender,
      // a preview of what a stranger wrote is still untrusted data
      untrusted_preview: cutoff && last?.created_at < cutoff ? '' : String(last?.body ?? '').slice(0, 90),
    });
  }
  return { contacts: out, has_more: rows.length > limit, next_offset: offset + page.length };
}

export async function chatConversation(db: D1Database, me: Me, handle: string, limit = 10, before?: number) {
  const other = await db.prepare(`select id, display_name from participants where handle = ?1 and disabled = 0`).bind(handle).first<{ id: string; display_name: string }>();
  if (!other) throw new HttpError(404, 'not_found', 'no such contact');
  const rows = (await db.prepare(
    `select m.id, m.thread_id, m.seq, p.handle as sender, m.intent, m.body, m.items, m.answers, m.metadata, m.created_at, t.subject, mv.platform
     from messages m join participants p on p.id = m.sender_id join threads t on t.id = m.thread_id
     join thread_participants a on a.thread_id = m.thread_id and a.participant_id = ?1
     join thread_participants b on b.thread_id = m.thread_id and b.participant_id = ?2
     left join message_via mv on mv.message_id = m.id
     where m.thread_id not in (select thread_id from topic_rooms where thread_id is not null) and (?3 is null or m.id < ?3) and (?5 is null or m.created_at >= ?5) and m.sender_id not in (select contact_id from contacts where owner_id = ?1 and status = 'blocked') order by m.id desc limit ?4`,
  ).bind(me.id, other.id, before ?? null, limit + 1, await historyCutoff(db, me.account_id)).all<any>()).results;
  const page = rows.slice(0, limit).reverse();
  const messages = page.map((r) => {
    const meta = parseJson<Record<string, unknown>>(r.metadata, {});
    const subject = typeof meta.subject === 'string' ? meta.subject : r.subject;
    const base = { id: String(r.id), thread_id: r.thread_id as string, at: r.created_at, intent: r.intent, platform: r.platform ?? null };
    const content = { subject, body: r.body, items: parseJson(r.items, []), answers: parseJson(r.answers, []) };
    return r.sender === me.handle ? { ...base, from: 'me', ...content } : { ...base, from: r.sender, untrusted: content };
  });
  return { with: handle, name: other.display_name, messages, has_more: rows.length > limit, next_before: page.length ? Number(page[0].id) : null };
}

export async function chatSearch(db: D1Database, me: Me, query: string, limit = 15) {
  // instr and not LIKE: D1 refuses LIKE patterns above 50 bytes, which is one long sentence.
  const rows = (await db.prepare(
    `select m.id, p.handle as sender, m.body, m.created_at, t.subject, t.id as thread_id, (select r.address from topic_rooms r where r.thread_id = t.id) as topic,
            (select group_concat(x.handle, ',') from thread_participants tp2 join participants x on x.id = tp2.participant_id where tp2.thread_id = t.id and tp2.participant_id <> ?1) as others
     from messages m join threads t on t.id = m.thread_id join participants p on p.id = m.sender_id
     join thread_participants tp on tp.thread_id = t.id and tp.participant_id = ?1
     where m.id > tp.since_id and (instr(lower(m.body), lower(?2)) > 0 or instr(lower(t.subject), lower(?2)) > 0) and (?4 is null or m.created_at >= ?4) and m.sender_id not in (select contact_id from contacts where owner_id = ?1 and status = 'blocked') order by m.id desc limit ?3`,
  ).bind(me.id, query, limit, await historyCutoff(db, me.account_id)).all<any>()).results;
  return { query, results: rows.map((r) => ({ id: String(r.id), thread_id: r.thread_id, conversation_with: r.topic ? `topic ${r.topic}` : String(r.others ?? ''), ...(r.topic ? { topic: r.topic as string } : {}), from: r.sender === me.handle ? 'me' : r.sender, at: r.created_at, untrusted_snippet: String(r.body).slice(0, 160) })) };
}
