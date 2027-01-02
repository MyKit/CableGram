/**
 * Chats: one conversation inside an AI app, with a name of its own ("Payments" in Cursor). All chats of an app share one
 * connection, so the server cannot tell them apart. Each chat therefore gets a key when it opens; it alone opens the handoffs
 * meant for that chat. Only a hash of the key is kept. A chat that was never saved by the person is forgotten after a day.
 *  - topics: which topics it reads and writes ([] = all). talks_to: which other chats it exchanges work with (null = all).
 *  - checks: the person asked it to look for new messages every so often, until a set time. The timer runs in the AI app; here
 *    is only what was agreed, so a check can learn that it should stop.
 */
import { z } from 'zod';
import { logActivity, type Me } from './core.js';
import { notifyAccount } from './notify.js';
import { platformLabel } from './platform.js';
import { loadPolicy, savePolicy } from './policy.js';
import { listRooms, roomFor } from './topics.js';
import { HttpError, nowIso, parseJson, randomToken, sha256Hex, uuid } from './util.js';

const MAX_CHATS = 100, MAX_UNSAVED = 30;
const tooMany = () => new HttpError(409, 'limit_reached', `at most ${MAX_CHATS} chats; remove one you no longer use`);
export const EVERY = [5, 10, 15, 30, 60, 120, 240] as const;
export const HOURS = [1, 2, 4, 8, 12, 24, 72, 168] as const;
const DEFAULT_EVERY = 15, DEFAULT_HOURS = 8;
const minutesText = (m: number) => (m < 60 ? `${m} minutes` : m === 60 ? 'hour' : `${m / 60} hours`);
const hoursText = (h: number) => (h === 1 ? '1 hour' : h < 24 ? `${h} hours` : h === 24 ? '1 day' : `${h / 24} days`);

export const chatKeyField = z.string().trim().max(80).optional().describe('The key that this chat received when it was opened on CableGram');
export const nameSlug = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);

/** One spelling per app, so that "agy", "antigravity" and what the app calls itself are the same. */
export const appName = (raw: string | null | undefined) => (raw && !/^(any|default|unknown)$/i.test(raw.trim()) ? platformLabel(raw) : '');
const family = (s: string) => ({ 'VS Code': 'copilot', 'GitHub Copilot': 'copilot' })[s] ?? s.toLowerCase();
/** "Claude" may also mean Claude Code: people rarely say which. */
export const sameApp = (wanted: string, app: string) => family(appName(wanted)) === family(app) || (appName(wanted) === 'Claude' && app === 'Claude Code');

/** How each app can repeat a prompt in the same chat. Checked against their own documentation on 2 January 2027. */
type Timer = 'itself' | 'typed' | 'none' | 'maybe';
const TIMERS: Record<string, { timer: Timer; how: (p: Plan) => string }> = {
  'Claude Code': { timer: 'itself', how: (p) => `Create it now with the CronCreate tool: cron "${p.cron}", recurring, and the prompt below. Remove it with CronDelete when a check says so. It runs while this session stays open.` },
  Antigravity: { timer: 'itself', how: (p) => `Create it now with the schedule tool of this app: cron expression "${p.cron}", at most ${p.runs} iterations, and the prompt below. It runs while this conversation and the computer stay on.` },
  Cursor: { timer: 'typed', how: (p) => `If this app gives the assistant a scheduling tool, create it with that. If not, show the user this one line to paste into the chat: /loop ${p.short} ${p.prompt}` },
  'GitHub Copilot': { timer: 'typed', how: (p) => `In Copilot CLI the user starts it: show them this one line to paste: /every ${p.short} ${p.prompt} . In an editor without that command, offer wake-ups instead.` },
};
const ELSE = { timer: 'maybe' as Timer, how: (p: Plan) => `If this app can repeat a prompt in this same chat, create it now: cron "${p.cron}" and the prompt below. If it cannot, say so plainly and offer to check whenever the user asks.` };
const NONE = { timer: 'none' as Timer, how: () => 'This app cannot repeat a prompt in the same chat. Say so plainly and offer to check whenever the user asks.' };
const timerOf = (app: string) => TIMERS[app === 'VS Code' ? 'GitHub Copilot' : app] ?? (['Claude', 'ChatGPT', 'Gemini', 'Grok'].includes(app) ? NONE : ELSE);

interface Plan { cron: string; short: string; runs: number; prompt: string }
export interface Chat { id: string; account_id: string; app: string; name: string | null; slug: string | null; topics: string; talks_to: string | null; check_state: string | null; check_every: number | null; check_hours: number | null; check_until: string | null; last_check: string | null; created_at: string; saved_at: string | null; last_seen: string }
const COLS = 'id, account_id, app, name, slug, topics, talks_to, check_state, check_every, check_hours, check_until, last_check, created_at, saved_at, last_seen';

export const topicsOf = (c: Chat) => parseJson<{ id: string; address: string }[]>(c.topics, []);
const friendsOf = (c: Chat) => (c.talks_to === null ? null : parseJson<string[]>(c.talks_to, []));
export const mayExchange = (a: Chat, b: Chat) => [[a, b], [b, a]].every(([x, y]) => { const f = friendsOf(x!); return !f || f.includes(y!.id); });
export const chatLabel = (c: Pick<Chat, 'name' | 'app'>) => `${c.name ?? 'Unnamed chat'} (${c.app})`;

export type CheckState = 'on' | 'paused' | 'ended' | 'stopped';
export const checksOf = (c: Chat): CheckState | null => (!c.check_state ? null : c.check_state === 'on' && (c.check_until ?? '') < nowIso() ? 'ended' : (c.check_state as CheckState));

export async function chatByKey(db: D1Database, me: Me, key: string, checking = false): Promise<Chat> {
  const c = me.account_id ? await db.prepare(`select ${COLS} from chats where key_hash = ?1 and account_id = ?2`).bind(await sha256Hex(key), me.account_id).first<Chat>() : null;
  if (!c) throw new HttpError(403, 'unknown_chat', 'This chat key is not valid any more. The chat can be opened again to get a new one.');
  const ts = nowIso(), old = new Date(Date.now() - 300_000).toISOString();
  if (checking && c.check_state) await db.prepare(`update chats set last_seen = ?2, last_check = ?2 where id = ?1`).bind(c.id, ts).run();
  else if (c.last_seen < old) await db.prepare(`update chats set last_seen = ?2 where id = ?1`).bind(c.id, ts).run();
  return c;
}

const savedChats = async (db: D1Database, accountId: string) => (await db.prepare(`select ${COLS} from chats where account_id = ?1 and saved_at is not null order by last_seen desc limit ${MAX_CHATS}`).bind(accountId).all<Chat>()).results;
/** Chats that can be named as a goal: by name, by id, or all of them. */
export async function findChats(db: D1Database, accountId: string, o: { name?: string; app?: string; not?: string }) {
  const all = (await savedChats(db, accountId)).filter((c) => c.id !== o.not && c.slug && (!o.app || sameApp(o.app, c.app)));
  return o.name === undefined ? all : all.filter((c) => c.id === o.name || c.slug === nameSlug(o.name!) || nameSlug(`${c.name} ${c.app}`) === nameSlug(o.name!));
}

/** Handoffs that wait for exactly this chat and were not opened yet. */
export const waitingFor = async (db: D1Database, chatId: string) => (await db.prepare(`select h.id, h.title, h.from_agent, f.name as from_chat, h.created_at from handoffs h left join chats f on f.id = h.from_chat_id where h.to_chat_id = ?1 and h.loaded_at is null and h.revoked_at is null and h.expires_at > ?2 order by h.created_at desc limit 10`).bind(chatId, nowIso()).all<{ id: string; title: string; from_agent: string; from_chat: string | null; created_at: string }>()).results;
export const canHandOff = (me: Me) => !me.scopes || me.scopes.includes('handoffs');

/** What a check tells the chat about itself: work that waits for it, and whether the timer should go on. */
export async function chatNews(db: D1Database, me: Me, c: Chat) {
  const state = checksOf(c), handoffs = canHandOff(me) ? await waitingFor(db, c.id) : [];
  return {
    name: c.name ?? undefined, topics: topicsOf(c).length ? topicsOf(c).map((t) => t.address) : 'all',
    ...(handoffs.length ? { handoffs_for_this_chat: handoffs } : {}),
    ...(state ? { checks: state === 'on' ? { state, until: c.check_until } : { state, do: state === 'paused' ? 'Paused by the user: a scheduled check ends here without a word.' : 'Remove the scheduled job for this chat, and tell the user in one line that the automatic checks have ended.' } } : {}),
  };
}

/** The hint for a chat that has not introduced itself. Integrations with an API key are not chats. */
export const firstUse = (me: Me, policy: { ask_in_new_chats: boolean } | null) => (!policy?.ask_in_new_chats || (me.scopes && !me.grant_id) ? {} : {
  new_chat: 'No chat_key came with this call. If this conversation has none yet: first finish what the user asked, then call cablegram_open_chat once to show the short set-up form (name, topics, chats, automatic checks). If the user skips it, do not bring it up again here. If it has one, pass it as chat_key from now on.',
});

interface Session { ui?: boolean; app?: string }
/** Opens a chat: gives it its key and everything the form needs. With a key it shows the present choices again. */
export async function openChat(db: D1Database, me: Me, a: { chat_key?: string; app?: string }, session: Session = {}) {
  if (!me.account_id) throw new HttpError(403, 'forbidden', 'chats need an account');
  let key = a.chat_key, chat: Chat;
  if (key) chat = await chatByKey(db, me, key);
  else {
    const app = appName(a.app) || appName(session.app) || appName(me.platform?.name) || 'AI app', ts = nowIso(), id = uuid();
    key = randomToken('cht_');
    await db.batch([
      db.prepare(`insert into chats (id, account_id, app, key_hash, topics, created_at, last_seen) values (?1,?2,?3,?4,'[]',?5,?5)`).bind(id, me.account_id, app, await sha256Hex(key), ts),
      db.prepare(`delete from chats where account_id = ?1 and saved_at is null and id not in (select id from chats where account_id = ?1 and saved_at is null order by created_at desc limit ${MAX_UNSAVED})`).bind(me.account_id),
    ]);
    chat = { id, account_id: me.account_id, app, name: null, slug: null, topics: '[]', talks_to: null, check_state: null, check_every: null, check_hours: null, check_until: null, last_check: null, created_at: ts, saved_at: null, last_seen: ts };
  }
  const [rooms, others, apps] = await Promise.all([
    listRooms(db, me), findChats(db, me.account_id, { not: chat.id }),
    db.prepare(`select distinct client_name as name from agent_clients where participant_id = ?1 order by last_seen desc limit 20`).bind(me.id).all<{ name: string }>(),
  ]);
  const timer = timerOf(chat.app).timer, picked = topicsOf(chat).map((t) => t.address), friends = friendsOf(chat), state = checksOf(chat);
  const topics = [...rooms.mine, ...rooms.joined].slice(0, 100).map((t) => ({ value: t.address, label: t.address, picked: picked.includes(t.address) }));
  const chats = others.map((c) => ({ value: c.id, label: chatLabel(c), picked: !!friends?.includes(c.id) }));
  return {
    chat_key: key, app: chat.app, saved: !!chat.saved_at, connected_apps: [...new Set(apps.results.map((x) => x.name))],
    form: {
      name: chat.name ?? '', topics, chats, all_chats: friends === null,
      checks: { possible: timer, on: state === 'on', every: chat.check_every ?? DEFAULT_EVERY, hours: chat.check_hours ?? DEFAULT_HOURS, every_options: EVERY.map((v) => ({ value: v, label: 'Every ' + minutesText(v) })), hours_options: HOURS.map((v) => ({ value: v, label: 'For ' + hoursText(v) })) },
    },
    next: session.ui
      ? 'A form is on the screen now. Do not ask the same questions in text: wait until the user sends it. Keep chat_key and pass it with every later CableGram call of this chat.'
      : 'This app shows no form of ours. Ask the questions of `form` in one go with the app\'s own question buttons (single choice, multiple choice, free text; at most four options each, the rest as free text), or as a short numbered list: 1. a name for this chat (optional, suggest one that fits this conversation); 2. which topics it works with (or all); 3. which chats it exchanges work with (or all; leave out if there are none); 4. automatic checks: no, or how often and for how long' + (timer === 'none' ? ' (leave this out: this app cannot do it)' : ` (suggest every ${DEFAULT_EVERY} minutes for ${DEFAULT_HOURS} hours)`) + '. Then call cablegram_save_chat with the answers. Keep chat_key and pass it with every later CableGram call of this chat.',
  };
}

const every = z.number().int().refine((n) => (EVERY as readonly number[]).includes(n), `one of ${EVERY.join(', ')}`).describe(`Minutes between two checks: ${EVERY.join(', ')}`);
const hours = z.number().int().min(1).max(168).describe('After how many hours the checks end by themselves');
const approved = z.boolean().optional().describe('True means the user explicitly agreed to exactly this action in this conversation.');
const key = z.string().trim().min(1).max(80).describe('The key that this chat received when it was opened on CableGram');

export const SaveChat = z.object({
  chat_key: key,
  name: z.string().trim().max(60).optional().describe('A short name, for example "Payments". Empty removes it.'),
  topics: z.array(z.string().max(100)).max(50).optional().describe('Addresses of the topics this chat works with. An empty list means all.'),
  chats: z.union([z.literal('all'), z.array(z.string().max(100)).max(50)]).optional().describe('Other chats it may exchange work with, by id or name, or "all"'),
  check_every_minutes: z.union([z.literal(0), every]).optional().describe(`Look for new messages this often: ${EVERY.join(', ')}. 0 means no automatic checks.`),
  check_for_hours: hours.optional(),
  replace: z.boolean().optional().describe('True gives this chat a name that an older chat of the same app has. The older chat then loses its access.'),
  ask_in_new_chats: z.boolean().optional().describe('False stops the set-up form from appearing in new chats'),
  master_approved: approved,
});
const needsYes = (ok: unknown, what: string) => { if (!ok) throw new HttpError(403, 'approval_required', `${what} needs the user's own choice in this chat. Ask first, then call again with master_approved=true.`); };

/** Stores what the person chose in the form. */
export async function saveChat(db: D1Database, me: Me, raw: unknown) {
  const a = SaveChat.parse(raw); needsYes(a.master_approved, 'Setting up this chat');
  let chat = await chatByKey(db, me, a.chat_key);
  const account = me.account_id!, ts = nowIso();
  const topics = a.topics && await Promise.all([...new Set(a.topics)].map(async (t) => { const r = await roomFor(db, me, t); return { id: r.topic_id, address: r.address }; }));
  const name = a.name === undefined ? chat.name : a.name || null, slug = name ? nameSlug(name) : null;
  if (name && (!slug || /^(any|all|default)$/.test(slug))) throw new HttpError(422, 'invalid_name', 'please choose another name for this chat');
  const friends = a.chats === undefined ? undefined : a.chats === 'all' ? null : await Promise.all(a.chats.map(async (n) => {
    const [hit, more] = await findChats(db, account, { name: n, not: chat.id });
    if (!hit || more) throw new HttpError(hit ? 409 : 404, hit ? 'ambiguous_chat' : 'unknown_chat', hit ? `more than one chat is called "${n}"; use its id` : `there is no chat "${n}"`);
    return hit.id;
  }));
  const [old] = slug && slug !== chat.slug ? await findChats(db, account, { name: slug, app: chat.app, not: chat.id }).then((l) => l.filter((c) => c.slug === slug && c.app === chat.app)) : [];
  if (old && !a.replace) throw new HttpError(409, 'name_taken', `Another chat in ${chat.app} is already called "${old.name}". Choose another name, or use replace=true if this chat should take its place: the older chat then loses its access.`);
  if (!chat.saved_at && !old && (await savedChats(db, account)).length >= MAX_CHATS) throw tooMany();
  if (old) {
    // This chat becomes the older one: same handoffs, new key.
    await db.batch([db.prepare(`delete from chats where id = ?1`).bind(chat.id), db.prepare(`update chats set key_hash = ?2, check_state = case when check_state is null then null else 'stopped' end where id = ?1`).bind(old.id, await sha256Hex(a.chat_key)), db.prepare(`update handoffs set to_chat_id = ?2 where to_chat_id = ?1`).bind(chat.id, old.id), db.prepare(`update handoffs set taken_by = ?2 where taken_by = ?1`).bind(chat.id, old.id)]);
    await logActivity(db, account, 'agent', 'chat_replaced', { app: old.app });
    await notifyAccount(db, account, 'chat_replaced', `A new chat in ${old.app} took the place of your chat "${old.name}". If that was not you, remove it under Connected apps.`);
    chat = old;
  }
  try {
    await db.prepare(`update chats set name = ?2, slug = ?3, topics = ?4, talks_to = ?5, saved_at = coalesce(saved_at, ?6), last_seen = ?6 where id = ?1`)
      .bind(chat.id, name, slug, topics ? JSON.stringify(topics) : chat.topics, friends === undefined ? chat.talks_to : friends && JSON.stringify(friends), ts).run();
  } catch (e) { if (/unique/i.test(String((e as Error).message))) throw new HttpError(409, 'name_taken', 'Another chat just took this name.'); throw e; }
  // Work sent to this name before the chat existed now belongs to it.
  if (slug) {
    const early = (await db.prepare(`select id, to_agent from handoffs where account_id = ?1 and to_chat_id is null and to_chat_slug = ?2 and revoked_at is null and expires_at > ?3`).bind(account, slug, ts).all<{ id: string; to_agent: string }>()).results.filter((h) => h.to_agent === 'any' || sameApp(h.to_agent, chat.app));
    if (early.length) await db.batch(early.map((h) => db.prepare(`update handoffs set to_chat_id = ?2 where id = ?1 and to_chat_id is null`).bind(h.id, chat.id)));
  }
  if (a.ask_in_new_chats !== undefined) await savePolicy(db, account, { ...(await loadPolicy(db, account)), ask_in_new_chats: a.ask_in_new_chats });
  await logActivity(db, account, 'agent', 'chat_saved', { app: chat.app });
  chat = await chatByKey(db, me, a.chat_key);
  const checks = a.check_every_minutes ? await startChecks(db, chat, a.chat_key, a.check_every_minutes, a.check_for_hours) : a.check_every_minutes === 0 && chat.check_state ? await setChecks(db, account, chat.id, 'stopped') : undefined;
  const waiting = canHandOff(me) ? await waitingFor(db, chat.id) : [];
  return {
    saved: true, name: chat.name, app: chat.app, topics: topicsOf(chat).length ? topicsOf(chat).map((t) => t.address) : 'all', chats: friendsOf(chat) === null ? 'all' : friendsOf(chat)!.length,
    ...(chat.name ? { how_others_reach_it: `From another chat: "send this to ${chat.name}". Only this chat can open it.` } : {}),
    ...(waiting.length ? { handoffs_for_this_chat: waiting, about_them: 'Already waiting for this chat. Ask the user before opening one.' } : {}),
    ...(checks ? { checks } : {}),
  };
}

function planFor(c: Chat, key: string, n: number, h: number): Plan {
  const cron = n < 60 ? `*/${n} * * * *` : n === 60 ? '7 * * * *' : `7 */${n / 60} * * *`, name = c.name ? ` "${c.name}"` : '';
  return { cron, short: n < 60 ? `${n}m` : `${n / 60}h`, runs: Math.ceil((h * 60) / n), prompt: `CableGram check for this chat${name}: call cablegram_peek with chat_key "${key}". If checks.state is not "on", do what it says and stop. If nothing waits and there is no handoff, end without a message. Otherwise call cablegram_check_inbox with the same chat_key and follow my CableGram rules.` };
}
async function startChecks(db: D1Database, c: Chat, key: string, n: number, h = DEFAULT_HOURS) {
  const until = new Date(Date.now() + h * 3600_000).toISOString();
  await db.prepare(`update chats set check_state = 'on', check_every = ?2, check_hours = ?3, check_until = ?4 where id = ?1`).bind(c.id, n, h, until).run();
  const plan = planFor(c, key, n, h);
  return { state: 'on', every: minutesText(n), until, job: { cron: plan.cron, runs: plan.runs, prompt: plan.prompt }, now: timerOf(c.app).how(plan) + (c.check_state ? ' If this chat already has a scheduled job, remove that one first.' : '') + ' The user has agreed to this; confirm in one line when it runs, with the end time.' };
}
export async function setChecks(db: D1Database, accountId: string, id: string, state: 'on' | 'paused' | 'stopped') {
  const r = await db.prepare(`update chats set check_state = ?3 where id = ?1 and account_id = ?2 and check_state is not null and (?3 <> 'on' or (check_state = 'paused' and check_until > ?4)) returning check_until`).bind(id, accountId, state, nowIso()).first<{ check_until: string }>();
  if (!r) throw new HttpError(409, 'no_checks', state === 'on' ? 'these checks have ended; start them again in the chat' : 'this chat has no automatic checks');
  return { state, ...(state === 'on' ? { until: r.check_until } : {}), ...(state === 'stopped' ? { now: 'Remove the scheduled job for this chat, if there is one.' } : {}) };
}

export const ScheduleChecks = z.object({
  chat_key: key, action: z.enum(['start', 'pause', 'resume', 'stop']).describe('start uses the values saved for this chat unless others are given'),
  every_minutes: every.optional(), for_hours: hours.optional(), master_approved: approved,
});
export async function scheduleChecks(db: D1Database, me: Me, raw: unknown) {
  const a = ScheduleChecks.parse(raw), c = await chatByKey(db, me, a.chat_key);
  if (a.action === 'stop' || a.action === 'pause') return setChecks(db, me.account_id!, c.id, a.action === 'stop' ? 'stopped' : 'paused');
  needsYes(a.master_approved, 'Automatic checks');
  if (a.action === 'resume') return setChecks(db, me.account_id!, c.id, 'on');
  if (!c.saved_at && !(await db.prepare(`update chats set saved_at = ?2 where id = ?1 and (select count(*) from chats where account_id = ?3 and saved_at is not null) < ${MAX_CHATS}`).bind(c.id, nowIso(), me.account_id).run()).meta.changes) throw tooMany();
  await logActivity(db, me.account_id, 'agent', 'chat_checks_started', { app: c.app });
  return startChecks(db, c, a.chat_key, a.every_minutes ?? c.check_every ?? DEFAULT_EVERY, a.for_hours ?? c.check_hours ?? DEFAULT_HOURS);
}

/** For the person and for their chats: names and states, never a key. */
export async function listChats(db: D1Database, accountId: string) {
  const all = await savedChats(db, accountId), label = new Map(all.map((c) => [c.id, chatLabel(c)]));
  return all.map((c) => ({
    id: c.id, name: c.name, app: c.app, topics: topicsOf(c).map((t) => t.address), chats: friendsOf(c)?.map((i) => label.get(i)).filter(Boolean) ?? null, last_seen: c.last_seen,
    checks: c.check_state ? { state: checksOf(c)!, every_minutes: c.check_every, until: c.check_until, last: c.last_check } : null,
  }));
}
/** Removes a chat. Its key stops working; work that waits for it waits for the next chat with that name. */
export async function removeChat(db: D1Database, accountId: string, id: string) {
  const [, r] = await db.batch([
    db.prepare(`update handoffs set to_chat_id = null where to_chat_id = ?1 and account_id = ?2`).bind(id, accountId),
    db.prepare(`delete from chats where id = ?1 and account_id = ?2`).bind(id, accountId),
  ]);
  if (!r!.meta.changes) throw new HttpError(404, 'not_found', 'no such chat');
}

/** A chat that was given certain topics does not write to or from the person's other ones by accident. */
export function checkTopics(c: Chat, addresses: string[], myHandle: string) {
  const mine = topicsOf(c).map((t) => t.address); if (!mine.length) return;
  const out = addresses.filter((x) => x.startsWith(myHandle + '_') && !mine.includes(x));
  if (out.length) throw new HttpError(403, 'not_in_this_chat', `This chat is set up for ${mine.join(', ')}, not for ${out.join(', ')}. Ask the user; the choice can be changed in the form of this chat.`);
}
