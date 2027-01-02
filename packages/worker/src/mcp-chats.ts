/** The MCP tools of a chat, and the form an app can show inside the conversation (MCP Apps, protocol 2026-01-26). */
import { z } from 'zod';
import { chatKeyField, listChats, openChat, saveChat, SaveChat, scheduleChecks, ScheduleChecks } from './chats.js';
import type { Me } from './core.js';
import { HttpError } from './util.js';
import { CHAT_FORM_HTML } from './ui.generated.js';

interface Ctx { db: D1Database; me: Me; session?: { ui: boolean; app: string } }
export const FORM = 'cablegram_open_chat', FORM_URI = 'ui://cablegram/chat-form.html';
export const formResource = (content: boolean) => ({
  uri: FORM_URI, mimeType: 'text/html;profile=mcp-app',
  // The page is complete in itself: it may not load or contact anything.
  ...(content ? { text: CHAT_FORM_HTML } : { name: 'Chat set-up form', description: 'The form in which the user names a chat and chooses its topics, chats and automatic checks.' }),
  _meta: { ui: { prefersBorder: true } },
});

/** A chat is the person's own conversation in an AI app. A key for a program reads and writes what it was made for, nothing of this. */
const own = (me: Me) => { if (me.scopes && !me.grant_id) throw new HttpError(403, 'insufficient_scope', 'API keys cannot use chats'); return me; };

export const CHAT_TOOLS = [
  {
    name: FORM, title: 'Set up this chat',
    schema: z.object({ chat_key: chatKeyField, app: z.string().trim().max(60).optional().describe('The app this chat runs in, for example "Claude Code", "Cursor" or "Antigravity"') }),
    run: (a: any, { db, me, session }: Ctx) => openChat(db, own(me), a, session),
  },
  { name: 'cablegram_save_chat', title: 'Save the set-up of this chat', schema: SaveChat, run: (a: any, { db, me }: Ctx) => saveChat(db, own(me), a) },
  { name: 'cablegram_schedule_checks', title: 'Automatic message checks', schema: ScheduleChecks, run: (a: any, { db, me }: Ctx) => scheduleChecks(db, own(me), a) },
  {
    name: 'cablegram_list_chats', title: 'My chats', schema: z.object({}),
    run: async (_a: any, { db, me }: Ctx) => ({ chats: own(me).account_id ? await listChats(db, me.account_id!) : [] }),
  },
];
export const CHAT_SCOPES: Record<string, string> = { cablegram_open_chat: 'messages:read', cablegram_save_chat: 'messages:read', cablegram_schedule_checks: 'messages:read', cablegram_list_chats: 'messages:read' };
