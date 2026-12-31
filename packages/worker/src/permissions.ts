/**
 * What an AI app may do beyond the everyday things, and how it asks for more from inside the chat.
 * An app connects with the everyday permissions only. When it tries something else it is told so, with two ways on: do it in the
 * web or phone app, or open a one-time page where the person allows exactly that one thing for that one app.
 */
import { hit } from './db.js';
import type { Me } from './core.js';
import { HttpError, nowIso, parseJson, randomToken, sha256Hex } from './util.js';

export interface Permission { /** Completes "allow this app to ..." */ may: string; /** Where the person can do the same thing. */ where: string; path: string }
export const EXTRA: Record<string, Permission> = {
  'settings:manage': { may: 'change your rules, status, out-of-office and notifications', where: 'Settings', path: '/app#/settings' },
  'topics:manage': { may: 'change or delete your topics and their rules', where: 'Topics', path: '/app#/topics' },
  planning: { may: 'record promises and run sealed rounds in your name', where: 'Waiting on you', path: '/app#/waiting' },
};
export const TOOL_EXTRA: Record<string, string> = {
  cablegram_update_settings: 'settings:manage', cablegram_set_status: 'settings:manage', cablegram_set_away: 'settings:manage', cablegram_notifications: 'settings:manage',
  cablegram_manage_topic: 'topics:manage', cablegram_commitments: 'planning', cablegram_round: 'planning',
};
const MINUTES = 30;

/** The answer an app gets when it tries something it may not do. Nothing has happened at this point. */
export async function notAllowed(db: D1Database, me: Me, tool: string, base: string): Promise<string> {
  const scope = TOOL_EXTRA[tool], p = scope ? EXTRA[scope] : undefined;
  if (!scope && !tool.includes('policy') && me.scopes && me.scopes.length < 4) return `not_authorised: this app asked for less when it was connected, so it cannot use ${tool}. Nothing was changed. Your master can disconnect it in the CableGram app (${base}/app#/settings/connect) and connect it again.`;
  if (!p || !me.grant_id || !me.account_id) return `not_authorised: ${tool} can only be used in the CableGram web or phone app.`;
  const lead = `not_authorised: your master has not allowed this app to ${p.may}. Nothing was changed. Tell them so in one or two plain sentences and offer two choices: "I'll do it myself" in the CableGram web or phone app under ${p.where} (${base}${p.path}), or "Open the permission screen".`;
  if (!(await hit(db, `permask:${me.grant_id}`, 20, 3600))) return `${lead} Too many permission links were made in the last hour, so for now only the first choice works.`;
  const token = randomToken('pr_'), ts = nowIso();
  await db.batch([
    db.prepare(`delete from permission_requests where grant_id = ?1 and scopes = ?2 and decided_at is null`).bind(me.grant_id, JSON.stringify([scope])),
    db.prepare(`insert into permission_requests (token_hash, grant_id, account_id, scopes, created_at, expires_at) values (?1,?2,?3,?4,?5,?6)`).bind(await sha256Hex(token), me.grant_id, me.account_id, JSON.stringify([scope]), ts, new Date(Date.now() + MINUTES * 60_000).toISOString()),
  ]);
  return `${lead} Only after they choose the second, open this link in their browser, or show it to them if you cannot open a browser: ${base}/oauth/permission/${token} . It works once, for ${MINUTES} minutes, and only for them. They press Allow there, not you. When they say it is done, call ${tool} again.`;
}

export interface Pending { token_hash: string; grant_id: string; account_id: string; app: string; scopes: string[] }
/** An open request, or null when it is unknown, used, too old, or its app was disconnected. */
export async function pendingPermission(db: D1Database, token: string): Promise<Pending | null> {
  const r = await db.prepare(`select q.token_hash, q.grant_id, q.account_id, q.scopes, c.name as app from permission_requests q join oauth_grants g on g.id = q.grant_id and g.account_id = q.account_id and g.revoked_at is null join oauth_clients c on c.id = g.client_id where q.token_hash = ?1 and q.decided_at is null and q.expires_at > ?2`).bind(await sha256Hex(token), nowIso()).first<any>();
  return r ? { ...r, scopes: parseJson<string[]>(r.scopes, []).filter((s) => EXTRA[s]) } : null;
}
/** Counts once: of two clicks only the first does anything. */
export async function decidePermission(db: D1Database, p: Pending, allow: boolean) {
  const r = await db.prepare(`update permission_requests set decided_at = ?2 where token_hash = ?1 and decided_at is null`).bind(p.token_hash, nowIso()).run();
  if (!r.meta.changes) throw new HttpError(409, 'already_decided', 'this link was already used');
  if (allow) for (const s of p.scopes) await db.prepare(`update oauth_grants set scopes = json_insert(scopes, '$[#]', ?2) where id = ?1 and not exists (select 1 from json_each(scopes) where value in (?2, 'agent'))`).bind(p.grant_id, s).run();
}
export async function removePermission(db: D1Database, accountId: string, grantId: string, scope: string) {
  if (!EXTRA[scope]) throw new HttpError(422, 'invalid_request', 'only extra permissions can be removed one by one; disconnect the app to end the rest');
  const r = await db.prepare(`update oauth_grants set scopes = (select json_group_array(value) from json_each(oauth_grants.scopes) where value <> ?3) where id = ?1 and account_id = ?2 and revoked_at is null`).bind(grantId, accountId, scope).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found', 'no such connection');
}
