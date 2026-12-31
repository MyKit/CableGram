/**
 * General request limits, on top of the per-action ones that use `hit()` (sign-in, sign-up, codes...).
 *  - Cloudflare: the built-in rate limiter (wrangler.jsonc "ratelimits"). It keeps its counts at each location, so it costs no
 *    database query; the limits are approximate.
 *  - Elsewhere (Node, tests): a counter in memory.
 * Agents often share an address (hosted AI apps call from a few), so the address limit is generous and the token limit is the real one.
 */
import type { Env } from './env.js';
import { HttpError, safeError } from './util.js';

/** Requests a minute. Keep in step with "ratelimits" in wrangler.jsonc. */
export const PER_TOKEN = 120;
export const PER_IP = 1200;
const WINDOW = 60;

const counts = new Map<string, number>();
let current = 0;
function local(key: string, max: number): boolean {
  const w = Math.floor(Date.now() / 1000 / WINDOW);
  if (w !== current) { counts.clear(); current = w; }
  const n = (counts.get(key) ?? 0) + 1;
  counts.set(key, n);
  return n <= max;
}

async function allow(limiter: Env['TOKEN_LIMIT'], key: string, max: number): Promise<boolean> {
  if (!limiter) return local(key, max);
  try {
    return (await limiter.limit({ key })).success;
  } catch (e) {
    console.error('rate limiter unavailable, letting the request through', safeError(e));
    return true;
  }
}

const slow = (what: string) => new HttpError(429, 'too_many_requests', `too many requests from this ${what}; wait a minute and try again`, WINDOW);

export async function limitIp(env: Env, ip: string) {
  if (!(await allow(env.IP_LIMIT, `ip:${ip}`, PER_IP))) throw slow('address');
}

/** `tokenHash` is the stored hash, never the token. A batch of MCP calls counts as that many requests. */
export async function limitToken(env: Env, tokenHash: string, requests = 1) {
  const ok = await Promise.all(Array.from({ length: requests }, () => allow(env.TOKEN_LIMIT, `token:${tokenHash}`, PER_TOKEN)));
  if (ok.includes(false)) throw slow('token');
}
