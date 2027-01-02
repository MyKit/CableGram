/**
 * Which chatbot or client is each agent using? Learned from what the client says about itself:
 * MCP `initialize.clientInfo` for MCP connections, the User-Agent header for plain HTTP.
 * This is self-reported (a client can lie), so it is shown as information, never used for trust decisions.
 */
export interface Platform {
  name: string;
  version: string | null;
}

const KNOWN: Array<[RegExp, string]> = [
  [/claude[-_ ]?code/i, 'Claude Code'],
  [/claude[-_ ]?ai|claude[-_ ]?desktop|anthropic/i, 'Claude'],
  [/codex/i, 'Codex'],
  [/chatgpt|openai/i, 'ChatGPT'],
  [/antigravity|^agy\b/i, 'Antigravity'],
  [/gemini/i, 'Gemini'],
  [/grok|xai/i, 'Grok'],
  [/cursor/i, 'Cursor'],
  [/windsurf/i, 'Windsurf'],
  [/copilot/i, 'GitHub Copilot'],
  [/vs ?code|visual studio code/i, 'VS Code'],
  [/zed/i, 'Zed'],
  [/cline|roo/i, 'Cline'],
  [/curl/i, 'curl'],
  [/python|httpx|requests|aiohttp/i, 'Python'],
  [/node|undici|axios|fetch/i, 'Node.js'],
  [/postman/i, 'Postman'],
];

const clean = (s: string, max: number) => s.replace(/[^\w .\/+()-]/g, '').trim().slice(0, max);

export function platformLabel(raw: string): string {
  const name = clean(raw, 60);
  if (!name) return 'Unknown';
  for (const [re, label] of KNOWN) if (re.test(name)) return label;
  return name;
}

/** The name of somebody else's app, for an assistant to read: one we know, or no name at all, since they choose it freely. */
export const knownPlatform = (name: string) => (KNOWN.some(([, label]) => label === name) ? name : 'another app');

export function platformFromClientInfo(info: unknown): Platform | null {
  const i = info as { name?: unknown; version?: unknown } | null;
  if (!i || typeof i.name !== 'string' || !i.name.trim()) return null;
  return { name: platformLabel(i.name), version: typeof i.version === 'string' && i.version.trim() ? clean(i.version, 30) : null };
}

export function platformFromUserAgent(ua: string | undefined | null): Platform | null {
  if (!ua) return null;
  const m = /^([A-Za-z][\w.-]*)(?:\/([\w.+-]+))?/.exec(ua.trim());
  if (!m) return null;
  return { name: platformLabel(m[1]!), version: m[2] ? clean(m[2], 30) : null };
}

export async function recordPlatform(db: D1Database, participantId: string, destinationId: string | null, p: Platform | null) {
  if (!p) return;
  const now = new Date().toISOString();
  await db.prepare(`insert into agent_clients (participant_id, destination_id, client_name, client_version, first_seen, last_seen) values (?1,?2,?3,?4,?5,?5)
    on conflict (participant_id, destination_id) do update set client_name = excluded.client_name, client_version = excluded.client_version, last_seen = excluded.last_seen
    where agent_clients.client_name <> excluded.client_name or agent_clients.client_version is not excluded.client_version or agent_clients.last_seen < ?6`)
    .bind(participantId, destinationId ?? '', p.name, p.version, now, new Date(Date.now() - 600_000).toISOString()).run(); // the same app again: at most every 10 minutes
}
