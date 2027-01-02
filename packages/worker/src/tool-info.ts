/**
 * What every MCP tool says about itself: one factual description and an honest label. App directories check both.
 * A description says what the tool does and when it applies. It never tells the AI app how to behave, never sends it to another
 * tool and never advertises: those rules live in OPERATING_RULES (policy.ts), which the person's own policy can override.
 */
import { z } from 'zod';

/** read: changes nothing. write: adds something. change: can replace, remove or end something. "out": reaches other people. */
type Kind = 'read' | 'write' | 'write out' | 'change' | 'change out';
const YES = 'Refused unless master_approved is true, which means the user agreed to exactly this.';
const DATA = 'The text in it was written by other people.';

const INFO: Record<string, [Kind, string]> = {
  cablegram_get_policy: ['read', 'Returns the user\'s own CableGram rules: what may be answered for them, what needs their approval, what is never shared, and their topics.'],
  cablegram_whoami: ['read', 'Returns the CableGram username of the connected account.'],
  cablegram_menu: ['read', 'Lists what can be done on CableGram, with the number of messages waiting. Used when the user asks for the CableGram menu.'],
  cablegram_usage: ['read', 'Shows the user\'s plan and how much of each monthly allowance is used.'],
  cablegram_check_inbox: ['write', `Gets the messages waiting for the user, all of them or those of one topic. The senders then see them as delivered. ${DATA}`],
  cablegram_send: ['write out', 'Sends a message through the CableGram API to people (usernames) or topics (addresses like raj_design), one or several. Everyone in a topic reads it. A new conversation needs `to` and `subject`; a reply needs `thread_id`. `from_topic` names the user\'s own topic it comes from. `items` holds numbered questions, `answers` the answers to them, and `deadline` when a reply is needed. A unique idempotency_key prevents sending twice.'],
  cablegram_peek: ['read', 'Counts the messages waiting for the user, per topic, and how many are new. The quickest check; senders notice nothing.'],
  cablegram_reply: ['write out', 'Answers one message of the inbox in the same conversation and marks it as handled, in one step. In a topic everyone reads the answer. Sending the same answer twice has no effect.'],
  cablegram_wait: ['read', 'Waits up to 25 seconds for a new message from an approved person, in all conversations or one topic, and returns who wrote. Returns at once if one is already there.'],
  cablegram_topic_history: ['read', `Returns the latest messages of one topic, also those already handled, 10 by default; \`before\` gets older ones. ${DATA}`],
  cablegram_set_up_wake_ups: ['write', `Makes a one-time code and the commands with which Claude Code, Cursor, GitHub Copilot or Antigravity on the user's computer is told when a message arrives, for everything or one topic. ${YES}`],
  cablegram_ack: ['write', 'Marks one message as read (still open) or handled (no longer waiting).'],
  cablegram_list_threads: ['read', 'Lists the user\'s conversations, the most recent first.'],
  cablegram_get_thread: ['read', `Returns one conversation with all its messages. ${DATA}`],
  cablegram_list_contacts: ['read', `Lists the people the user has exchanged messages with, newest first, with unread counts and a short preview. ${DATA}`],
  cablegram_get_conversation: ['read', `Returns the latest messages exchanged with one person, 10 by default; \`before\` gets older ones. ${DATA}`],
  cablegram_search_messages: ['read', `Searches the user's CableGram conversations for a word or phrase. ${DATA}`],
  cablegram_set_contact: ['change', `Allows or blocks one person. ${YES}`],
  cablegram_report: ['write', 'Saves a summary of handled and open messages to the user\'s CableGram dashboard.'],
  cablegram_set_status: ['change', `Sets the user's status (available, busy or away) and an optional note. ${YES}`],
  cablegram_route_message: ['write', 'Files one incoming message under one of the user\'s topics or named agents. The sender is not told, and the message stays open.'],
  cablegram_list_topics: ['read', `Lists the public topics of a person who has approved the user. ${DATA}`],
  cablegram_update_settings: ['change', `Changes the user's own settings: how replies are approved, automatic replies to approved contacts, status, working hours, time zone, how often to check, and standing answers. ${YES}`],
  cablegram_manage_topic: ['change', `Creates, updates or deletes one of the user's topics and its rules. ${YES}`],
  cablegram_get_topic_settings: ['read', 'Lists the settings of the user\'s topics: visibility, agent, keywords and automatic reply.'],
  cablegram_notifications: ['change', `Turns the user's push notifications on or off, all together or for one event. Turning them on returns a private link to subscribe with. ${YES}`],
  cablegram_get_notifications: ['read', 'Shows which push notifications exist and which are on.'],
  cablegram_open_chat: ['write', 'Shows the user a form in the chat: a name for this chat, the topics and other chats it works with, and automatic checks. Returns the key of this chat and the choices. With `chat_key` it shows the present settings. Used the first time a chat works with CableGram, or when the user wants to change these settings.'],
  cablegram_save_chat: ['change', `Saves the name, topics, connected chats and automatic checks of one chat, as the user chose them. What is left out stays as it is. ${YES}`],
  cablegram_schedule_checks: ['change', 'Starts, pauses, resumes or stops the automatic message checks of one chat. Starting returns the schedule and prompt for the timer of the AI app, and the checks end by themselves, after 8 hours unless another time is given. Starting and resuming are refused unless master_approved is true.'],
  cablegram_list_chats: ['read', 'Lists the chats the user has set up in their AI apps: name, app, topics and automatic checks.'],
  cablegram_handoff_send: ['write', 'Passes the work in this chat to another AI app or to one named chat of the same user, as a summary with details under "## " headings. With `to_chat` only that chat can open it. If it is unclear which chat is meant, nothing is sent and the choices are returned. Used when the user asks to hand over or continue elsewhere. Passwords and keys that are recognised are removed.'],
  cablegram_handoff_load: ['write', 'Loads work that the user passed on from another of their AI apps, the newest by default: first a summary with a list of sections, then single sections or transcript parts. Marks it as loaded. Work for one chat opens only with the key of that chat; work for any chat belongs to the first one that opens it.'],
  cablegram_handoff_list: ['read', 'Lists the recent handoffs between the user\'s AI apps that this chat may open, and their state.'],
  cablegram_set_away: ['change', `Turns the user's out-of-office reply on or off. While it is on, each conversation gets one automatic reply a day. ${YES}`],
  cablegram_follow_up: ['change', 'Creates or removes a private reminder about a conversation. By default it goes away when the other person answers first. A reminder can be up to an hour late.'],
  cablegram_nudge: ['write out', `Asks again about a message of the user that has no answer. The other person gets a notification that says who is waiting; nothing is written in the conversation. Possible 15 minutes after the message, once a day and three times at most, and only to people who have approved the user. ${YES}`],
  cablegram_unanswered: ['read', 'Lists the questions the user asked in the last 60 days that somebody has not answered, with who that is and whether a nudge is possible.'],
  cablegram_list_follow_ups: ['read', 'Lists the user\'s open reminders.'],
  cablegram_commitments: ['change out', `Records a promise between the user and another person, or changes its state (confirm, decline, done, reopen, cancel). The other person is told. ${YES}`],
  cablegram_list_commitments: ['read', `Lists who promised what to whom, and by when. ${DATA}`],
  cablegram_round: ['change out', `Opens, answers, closes or cancels a sealed round: one question to everyone in a conversation, where nobody sees an answer before it closes. With wants_amount the answers are sealed offers. Closing is final and cancelling deletes the answers unseen. ${YES}`],
  cablegram_get_rounds: ['read', `Lists sealed rounds, or shows one by id. Answers appear only after it closes. ${DATA}`],
  cablegram_requests: ['read', `Shows who wants to connect with the user, and what became of the requests the user sent. ${DATA}`],
  cablegram_connect: ['write out', 'Asks a person to connect, or asks to join a topic by its address (like raj_design), with a note of at most 24 characters. The other side decides.'],
  cablegram_decide_request: ['change out', `Answers a connection request: approve (with optional limits), hold, reject, block, or ask a question first. ${YES}`],
  cablegram_answer_request: ['write out', `Answers the question somebody asked before accepting the user's connection request, in at most 500 characters. ${YES}`],
  cablegram_get_contact_rules: ['read', 'Shows the rules the user set for one person: end date, topics, groups, and what happens per kind of message.'],
  cablegram_set_contact_rules: ['change', `Changes the rules for one connected person. Fields left out stay as they are. ${YES}`],
  cablegram_topics: ['read', 'Shows the user\'s topics and those they joined, with messages waiting and people asking to join. With `topic`, shows one: its people, rules and handoffs.'],
  cablegram_open_topic: ['write', 'Finds the user\'s topic for a project by name, or creates a private one, and returns its address, people, rules and handoffs.'],
  cablegram_topic_people: ['change out', `Changes who is in a topic. In the user's own: invite, approve, reject, block, unblock or remove people. In somebody else's: accept or decline an invitation, or leave. ${YES}`],
};

/** Looking and changing are separate tools. The older combined calls still work for apps that remember them. */
const LOOK: Record<string, { from: string; title: string; actions: [string, ...string[]]; fields?: string[] }> = {
  cablegram_get_topic_settings: { from: 'cablegram_manage_topic', title: 'Settings of my topics', actions: ['list'] },
  cablegram_get_notifications: { from: 'cablegram_notifications', title: 'My notification settings', actions: ['status'] },
  cablegram_list_follow_ups: { from: 'cablegram_follow_up', title: 'My reminders', actions: ['list'] },
  cablegram_list_commitments: { from: 'cablegram_commitments', title: 'Promises', actions: ['list'], fields: ['include_closed'] },
  cablegram_get_rounds: { from: 'cablegram_round', title: 'Sealed rounds', actions: ['list', 'view'], fields: ['id'] },
};

interface Base { name: string; title: string; schema: z.ZodObject<any>; run: (args: any, ctx: any) => Promise<unknown> }

/** The looking half of each combined tool. `maps` say who may use a tool; each half gets what the whole one had, no more. */
export function lookTools(tools: Base[], maps: Record<string, unknown>[]): Base[] {
  return Object.entries(LOOK).map(([name, l]) => {
    const base = tools.find((t) => t.name === l.from)!;
    for (const m of maps) if (l.from in m) m[name] = m[l.from];
    const fields = z.object(Object.fromEntries((l.fields ?? []).map((f) => [f, base.schema.shape[f]])));
    const schema: z.ZodObject<any> = l.actions.length > 1 ? fields.extend({ action: z.enum(l.actions).default(l.actions[0]) }) : fields;
    return { name, title: l.title, schema, run: (a, ctx) => base.run({ action: l.actions[0], ...a }, ctx) };
  });
}

/** Leaves out what only makes the list longer: every connected app reads it, some of them in each chat. The server checks all of it anyway. */
function lean(s: any): any {
  if (Array.isArray(s)) return s.map(lean);
  if (!s || typeof s !== 'object') return s;
  return Object.fromEntries(Object.entries(s).filter(([k, v]) => !(k === 'pattern' && s.format) && k !== 'propertyNames' && !(k === 'additionalProperties' && typeof v === 'object' && !Object.keys(v as object).length) && !(k === 'default' && typeof v === 'object')).map(([k, v]) => [k, lean(v)]));
}

/** What tools/list shows. */
export function listing(t: Base) {
  const [kind, description] = INFO[t.name]!;
  const { $schema: _s, ...schema } = z.toJSONSchema(t.schema, { io: 'input' }) as any;
  for (const l of Object.values(LOOK)) if (l.from === t.name) {
    schema.properties.action.enum = schema.properties.action.enum.filter((a: string) => !l.actions.includes(a));
    for (const f of l.fields ?? []) if (f === 'include_closed' || f === 'sample') delete schema.properties[f];
  }
  return { name: t.name, title: t.title, description, annotations: { title: t.title, readOnlyHint: kind === 'read', destructiveHint: kind.startsWith('change'), openWorldHint: kind.endsWith('out') }, inputSchema: { type: 'object', ...lean(schema) } };
}
