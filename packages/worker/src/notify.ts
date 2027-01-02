/**
 * Push alerts: when a message arrives for a master, ping a channel THEY chose (ntfy, Slack, Discord, or a generic webhook).
 * The server cannot push into a chatbot session, so the alert goes to the master, who then tells the agent to check.
 * Alerts never contain message content: only who it is from and whether it needs a decision.
 */
import { z } from 'zod';
import { hit } from './db.js';
import { HttpError, nowIso, parseJson, safeError } from './util.js';
import { classify, screenText } from './screen.js';
import { emailAlert } from './digest.js';
import { getRuntimeEnv, loadBrand } from './settings.js';
import { pushToDevices } from './webpush.js';

/** Everything a master can subscribe to. `default` is what a fresh account gets. */
export const EVENT_CATALOG = [
  { key: 'contact_request', label: 'New contact request', description: 'Someone new wants to connect or writes for the first time. Decide: approve, hold, reject or ask.', default: true },
  { key: 'needs_approval', label: 'Approval request', description: 'A message involves money, contracts, credentials or anything else that needs your decision.', default: true },
  { key: 'flagged', label: 'Suspicious message', description: 'A message looks like a manipulation attempt. It is held, never acted on.', default: true },
  { key: 'agent_waiting', label: 'Your agent is waiting for you', description: 'Your agent finished a check and has questions only you can answer.', default: true },
  { key: 'contact_message', label: 'Message from an approved contact', description: 'Every new message from someone you have approved.', default: true },
  { key: 'unknown_message', label: 'More messages from someone not yet approved', description: 'Follow-ups from a sender you have not decided on.', default: true },
  { key: 'topic_message', label: 'Message on one of your topics', description: 'A message in one of your topics or in a topic you joined.', default: true },
  { key: 'request_update', label: 'News about your requests', description: 'Someone accepted your connection request or asked you a question.', default: true },
  { key: 'message_sent', label: 'Message sent by your assistant', description: 'Your AI app wrote to somebody for you. To follow what goes out as well.', default: false },
  { key: 'auto_reply_sent', label: 'Automatic reply sent', description: 'An automatic reply was sent for you.', default: false },
  { key: 'emergency', label: 'Emergency message', description: 'An approved contact marked a message as an emergency. Breaks through away status and quiet hours.', default: true },
  { key: 'nudge', label: 'Nudge', description: 'Somebody you know is still waiting for your answer and asked again with one tap.', default: true },
  { key: 'follow_up', label: 'Follow-up due', description: 'A reminder you set for a conversation is due.', default: true },
  { key: 'deadline', label: 'Answer due within a day', description: 'Someone needs an answer from you within 24 hours.', default: true },
  { key: 'commitment', label: 'Promise due', description: 'Something you committed to is due within a day or overdue.', default: true },
  { key: 'app_connected', label: 'AI app connected', description: 'An AI app was connected to your account or was given more permission.', default: true },
  { key: 'chat_replaced', label: 'A chat was replaced', description: 'A new chat took the name and the handoffs of one of your chats.', default: true },
  { key: 'handoff_ready', label: 'Context handoff ready', description: 'One of your agents sent context to another of your agents.', default: true },
] as const;
export type EventKey = (typeof EVENT_CATALOG)[number]['key'];

export const NotifySettings = z.object({
  enabled: z.boolean().default(false),
  /** ntfy is the default: open source push to phone and desktop, self-hostable. */
  kind: z.enum(['ntfy', 'slack', 'discord', 'webhook']).default('ntfy'),
  url: z.string().trim().max(500).default(''),
  /** Per-event switches; anything missing falls back to the catalog default. */
  events: z.record(z.string(), z.boolean()).default({}).transform((e) => Object.fromEntries(Object.entries(e).filter(([k]) => EVENT_CATALOG.some((x) => x.key === k)))),
});
export type NotifySettings = z.infer<typeof NotifySettings>;

export const eventEnabled = (s: NotifySettings, key: EventKey) => s.events[key] ?? EVENT_CATALOG.find((e) => e.key === key)!.default;

/** Only public https endpoints. Workers cannot reach private networks anyway; this also stops obvious misuse. */
export function validateWebhookUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(422, 'invalid_url', 'not a valid URL');
  }
  const h = u.hostname.toLowerCase().replace(/\.+$/, '');
  const rebinding = /(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me|traefik\.me|backname\.io|1u\.ms|localhost\.run)$/.test(h) || /(^|[.-])(\d{1,3}[.-]){3}\d{1,3}([.-]|$)/.test(h) || /^0x[0-9a-f]+$|^\d+$/.test(h) || h.endsWith('.arpa');
  const bad = u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || !h.includes('.') || h === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.startsWith('[') || rebinding || /\.(local|internal|lan|home|localhost|localdomain|svc|cluster|corp|intranet|private)$/.test(h);
  if (bad) throw new HttpError(422, 'invalid_url', 'use a public https:// address (no IP addresses, no custom ports, no credentials)');
  return u;
}

/**
 * A server of one's own can reach the network it stands in, and a public name can point there. Such a server looks the name up
 * first (node/server.ts). Cloudflare cannot reach private networks.
 */
let assertPublicHost: ((host: string) => Promise<void>) | null = null;
export const setHostCheck = (f: typeof assertPublicHost) => { assertPublicHost = f; };
/** For addresses that users typed. */
export async function fetchPublic(url: string, init: RequestInit) {
  if (assertPublicHost) await assertPublicHost(new URL(url).hostname);
  return fetch(url, init);
}

export async function loadNotify(db: D1Database, accountId: string): Promise<NotifySettings> {
  const row = await db.prepare(`select json from notify_settings where account_id = ?1`).bind(accountId).first<{ json: string }>();
  return NotifySettings.parse(parseJson(row?.json, {}));
}

export async function saveNotify(db: D1Database, accountId: string, s: NotifySettings) {
  await db.prepare(`insert into notify_settings (account_id, json, updated_at) values (?1,?2,?3) on conflict (account_id) do update set json = excluded.json, updated_at = excluded.updated_at`).bind(accountId, JSON.stringify(s), nowIso()).run();
}

export async function sendPush(s: NotifySettings, title: string, text: string, urgent = false): Promise<{ ok: boolean; status: number }> {
  const u = validateWebhookUrl(s.url);
  const json = (body: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const init: RequestInit =
    s.kind === 'ntfy'
      ? { headers: { Title: title, Tags: urgent ? 'rotating_light' : 'envelope', ...(urgent ? { Priority: 'urgent' } : {}) }, body: text }
      : s.kind === 'slack'
        ? json({ text: `*${title}*\n${text.replace(/[&<>]/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[x]!)}`, unfurl_links: false, unfurl_media: false })
        : s.kind === 'discord'
          ? json({ content: `**${title}**\n${text.replace(/[\\*_~|`>[\]()#]/g, '\\$&')}`.slice(0, 1900), allowed_mentions: { parse: [] } })
          : json({ event: 'cablegram.message', title, text });
  const res = await fetchPublic(u.toString(), { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(4000), ...init });
  return { ok: res.ok, status: res.status };
}

/** Sends one alert for `event` to the account's channel if notifications are on and the event is subscribed. Never throws. */
export async function notifyAccount(db: D1Database, accountId: string, event: EventKey, text: string, detail: Record<string, unknown> & { path?: string; request?: string } = {}) {
  try {
    const { path, request, ...logged } = detail;
    const s = await loadNotify(db, accountId);
    if (!eventEnabled(s, event)) return;
    const urgent = event === 'emergency';
    await emailAlert(db, getRuntimeEnv() ?? {}, accountId, text, urgent);
    const devices = !!(await db.prepare(`select 1 as x from push_subscriptions where account_id = ?1 limit 1`).bind(accountId).first()), channel = s.enabled && !!s.url;
    if (!devices && !channel) return;
    if (!urgent && !(await hit(db, `notify:${accountId}`, 60, 3600))) return; // at most 60 alerts an hour (emergencies always go through)
    const log = (via: string, outcome: string) => db.prepare(`insert into activity (account_id, at, actor, action, detail) values (?1,?2,'system','notification',?3)`).bind(accountId, nowIso(), JSON.stringify({ event, channel: via, outcome, ...logged })).run();
    if (devices) {
      const r = await pushToDevices(db, accountId, { title: (await loadBrand(db, getRuntimeEnv())).name, body: text.replace(/ Open your chat and ask your agent to check its inbox\.$/, ''), path, urgent, request, from: request && typeof detail.from === 'string' ? detail.from : undefined, tag: request ? `request-${request}` : typeof detail.from === 'string' ? `from-${detail.from}` : event });
      await log('web_push', r.sent ? 'sent' : 'failed');
    }
    if (!channel) return;
    let outcome = 'failed';
    try {
      const brand = await db.prepare(`select v from settings where k = 'brand'`).first<{ v: string }>();
      const res = await sendPush(s, parseJson<{ name?: string }>(brand?.v, {}).name ?? 'CableGram', text, urgent);
      outcome = res.ok ? 'sent' : `http_${res.status}`;
    } catch (e: any) {
      outcome = e instanceof HttpError ? 'invalid_url' : 'error';
    }
    await log(s.kind, outcome);
  } catch (e) {
    console.error('notify failed', safeError(e));
  }
}

/** An AI app wrote to somebody. Off unless the person wants to follow that too, so it looks at their choice before anything else. */
export async function notifySent(db: D1Database, me: { id: string; account_id: string | null }, threads: string[]) {
  if (!me.account_id || !threads.length) return;
  try {
    if (!eventEnabled(await loadNotify(db, me.account_id), 'message_sent')) return;
    const names = (await db.prepare(`select distinct coalesce(r.address, p.handle) as name from thread_participants tp join participants p on p.id = tp.participant_id left join topic_rooms r on r.thread_id = tp.thread_id where tp.thread_id in (select value from json_each(?1)) and (tp.participant_id <> ?2 or r.address is not null) limit 50`).bind(JSON.stringify(threads), me.id).all<{ name: string }>()).results.map((x) => x.name);
    if (!names.length) return;
    await notifyAccount(db, me.account_id, 'message_sent', `Your assistant wrote to ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}.`, { path: `/app#/thread/${threads[0]}` });
  } catch (e) { console.error('notify failed', safeError(e)); }
}

/** Called after a message is stored. Picks the single most important event for each recipient. Alerts never contain message content. */
export async function notifyRecipients(db: D1Database, m: { id: string; thread_id: string; sender_id: string; sender: string; intent: string; subject: string; body: string; hasItems: boolean; /** Address of the topic it was written in. */ topic?: string }) {
  try {
    const rcpts = (await db.prepare(`select p.id as pid, p.account_id, c.status as rel, t.slug,
        exists (select 1 from messages x join thread_participants y on y.thread_id = x.thread_id and y.participant_id = p.id where x.sender_id = ?2 and x.id < ?3) as earlier,
        (select count(*) from thread_participants z where z.thread_id = ?1) as group_size
      from thread_participants tp join participants p on p.id = tp.participant_id left join contacts c on c.owner_id = p.id and c.contact_id = ?2
      left join message_routes mr on mr.message_id = ?3 and mr.participant_id = p.id left join topics t on t.id = mr.topic_id
      where tp.thread_id = ?1 and tp.participant_id <> ?2 and p.account_id is not null`).bind(m.thread_id, m.sender_id, Number(m.id)).all<{ pid: string; account_id: string; rel: string | null; slug: string | null; earlier: number; group_size: number }>()).results;
    const screen = screenText([m.subject, m.body]);
    const kind = classify(`${m.subject}\n${m.body}`, m.hasItems);
    for (const r of rcpts) {
      if (r.rel === 'blocked') continue;
      const approved = !!m.topic || r.rel === 'allowed';
      // most important first
      const [event, text]: [EventKey, string] = screen.suspicious
        ? ['flagged', `Suspicious message from ${m.sender}: held, not acted on.`]
        : kind === 'risky'
          ? ['needs_approval', `${m.sender} sent something that needs your approval.`]
          : !approved && !r.earlier
            ? ['contact_request', `${m.sender} wants to contact you for the first time. Allow or block?`]
            : !approved
              ? ['unknown_message', `New message from ${m.sender} (not approved yet).`]
              : m.topic
                ? ['topic_message', `New message from ${m.sender} in ${m.topic}.`]
              : r.slug
                ? ['topic_message', `New message from ${m.sender} on #${r.slug}.`]
                : ['contact_message', `New message from ${m.sender}.`];
      await notifyAccount(db, r.account_id, event, `${text} Open your chat and ask your agent to check its inbox.`, { from: m.sender, path: m.topic ? `/app#/topics/${encodeURIComponent(m.topic)}` : r.group_size > 2 ? `/app#/thread/${m.thread_id}` : `/app#/chats/${encodeURIComponent(m.sender)}` });
    }
  } catch (e) {
    console.error('notify failed', safeError(e));
  }
}

/** One-click enable: creates a private, unguessable ntfy topic if the account has none. */
export async function enableNotifications(db: D1Database, accountId: string, rotate = false): Promise<NotifySettings> {
  const s = await loadNotify(db, accountId);
  if (!s.url || rotate) {
    const b = crypto.getRandomValues(new Uint8Array(12));
    s.url = 'https://ntfy.sh/cablegram-' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    s.kind = 'ntfy';
  }
  s.enabled = true;
  validateWebhookUrl(s.url);
  await saveNotify(db, accountId, s);
  return s;
}
