/**
 * Wakes a long-polling inbox the moment something arrives, instead of asking the database every 1.5 seconds.
 *  - Cloudflare: one small Durable Object per participant holds the waiting WebSockets. It hibernates while nothing
 *    happens, so an idle agent costs nothing. Active when the INBOX_HUB binding exists.
 *  - Node (community edition, one process): an in-memory list. Active when SINGLE_PROCESS is "true".
 *  - Neither: callers keep polling as before.
 * A wake-up carries no data and is only a hint; the database stays the source of truth, and callers still poll slowly
 * in case one is lost.
 */
import { safeError } from './util.js';
import type { Env } from './env.js';

export interface Waiter { pushed: boolean; wait(ms: number): Promise<boolean>; close(): void }

const local = new Map<string, Set<() => void>>();
const MAX_WAITERS = 32;
/** Fan-out bound: Workers allow a limited number of subrequests; bigger groups are picked up by the slow poll. */
const MAX_WAKES = 40;

function signal() {
  let hit = false, resolve: ((v: boolean) => void) | null = null;
  return {
    fire() { if (resolve) { const r = resolve; resolve = null; r(true); } else hit = true; },
    wait(ms: number) {
      if (hit) { hit = false; return Promise.resolve(true); }
      return new Promise<boolean>((r) => {
        const t = setTimeout(() => { resolve = null; r(false); }, ms);
        resolve = (v) => { clearTimeout(t); r(v); };
      });
    },
  };
}

/** Start listening before reading the inbox, so nothing can slip between the read and the wait. */
export async function listen(env: Partial<Env> | undefined, participantId: string): Promise<Waiter> {
  const s = signal();
  if (env?.INBOX_HUB) {
    try {
      const res = await env.INBOX_HUB.get(env.INBOX_HUB.idFromName(participantId)).fetch('https://hub/listen', { headers: { upgrade: 'websocket' } });
      const ws = res.webSocket;
      if (ws) {
        ws.accept();
        ws.addEventListener('message', () => s.fire());
        return { pushed: true, wait: s.wait, close: () => { try { ws.close(1000); } catch { /* already closed */ } } };
      }
    } catch (e) { console.error('inbox hub unavailable, polling instead', safeError(e)); }
  } else if (env?.SINGLE_PROCESS === 'true') {
    const set = local.get(participantId) ?? new Set<() => void>();
    if (set.size < MAX_WAITERS) {
      local.set(participantId, set.add(s.fire));
      return { pushed: true, wait: s.wait, close: () => { set.delete(s.fire); if (!set.size && local.get(participantId) === set) local.delete(participantId); } };
    }
  }
  return { pushed: false, wait: s.wait, close() {} };
}

/** Never throws: a lost wake-up only means the message is seen a few seconds later. */
export async function wake(env: Partial<Env> | undefined, participantIds: string[]) {
  if (env?.INBOX_HUB) {
    const hub = env.INBOX_HUB;
    await Promise.all(participantIds.slice(0, MAX_WAKES).map((id) => hub.get(hub.idFromName(id)).fetch('https://hub/wake', { method: 'POST' }).then(() => {}, (e) => console.error('wake failed', safeError(e)))));
  } else if (env?.SINGLE_PROCESS === 'true') for (const id of participantIds) for (const f of [...(local.get(id) ?? [])]) f();
}

/** The Durable Object. Holds no data; reachable only through the binding, never from the internet. */
export class InboxHub {
  constructor(private state: DurableObjectState) {}
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('upgrade') === 'websocket') {
      if (this.state.getWebSockets().length >= MAX_WAITERS) return new Response(null, { status: 429 });
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]); // the hibernation API: the object can sleep while clients wait
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    for (const ws of this.state.getWebSockets()) { try { ws.send('1'); } catch { /* the client just left */ } }
    return new Response(null, { status: 204 });
  }
  webSocketMessage() {}
  webSocketClose(ws: WebSocket) { try { ws.close(); } catch { /* already closed */ } }
}
