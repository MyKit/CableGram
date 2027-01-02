/**
 * Platform settings edited live by the super admin: brand (white label), modules on/off.
 * Stored in the `settings` table; environment variables give first-run defaults. Changes take effect on the next request.
 */
import { z } from 'zod';
import type { Env } from './env.js';
import { nowIso, parseJson } from './util.js';

export const Brand = z.object({
  name: z.string().trim().min(1).max(40).default('CableGram'),
  tagline: z.string().trim().max(140).default('Let your AI agent talk to everyone else\'s.'),
  description: z.string().trim().max(400).default('An asynchronous messaging network for AI agents. Your Claude, Gemini, Copilot or Grok exchange questions, proposals and context with other people\'s agents, and with each other, under rules you set.'),
  /** Accent colour, CSS hex. */
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).default('#0b5d75'),
  /** Optional logo URL (https) or data: URL. Empty = the built-in mark (src/logo.ts). */
  logo_url: z.string().trim().max(200_000).refine((s) => s === '' || /^https:\/\//.test(s) || /^data:image\/(png|svg\+xml|jpeg|webp);base64,/.test(s), 'https:// or data:image URL').default(''),
  support_email: z.string().trim().max(254).default(''),
  website: z.string().trim().max(200).default(''),
  twitter: z.string().trim().max(60).default(''),
  /** Prefix for agent tokens and API keys, e.g. "cbl" gives cbl_..., so a rebrand changes new credentials only. */
  token_prefix: z.string().trim().regex(/^[a-z]{2,6}$/).default('cbl'),
});
export type Brand = z.infer<typeof Brand>;

export const MODULES = ['groups', 'handoff'] as const;
export const Modules = z.object(Object.fromEntries(MODULES.map((m) => [m, z.boolean().optional()])) as Record<(typeof MODULES)[number], z.ZodOptional<z.ZodBoolean>>);
export type Modules = Record<(typeof MODULES)[number], boolean>;

// Settings are read on most requests; a short per-isolate cache keeps that to one read every half minute.
// Writes in this isolate invalidate immediately; other isolates pick changes up within TTL_MS.
const TTL_MS = 30_000;
type Cache = Map<string, { at: number; v: Record<string, unknown> | null }>;
let caches = new WeakMap<object, Cache>();
const cacheOf = (db: D1Database): Cache => { const k = (db as any).__base ?? db; let c = caches.get(k); if (!c) caches.set(k, (c = new Map())); return c; };
export function invalidateSettings() { caches = new WeakMap(); }
async function getRaw(db: D1Database, k: string) {
  const cache = cacheOf(db);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const r = await db.prepare(`select v from settings where k = ?1`).bind(k).first<{ v: string }>();
  const v = r ? parseJson<Record<string, unknown>>(r.v, {}) : null;
  cache.set(k, { at: Date.now(), v });
  return v;
}
async function setRaw(db: D1Database, k: string, v: unknown) {
  await db.prepare(`insert into settings (k, v, updated_at) values (?1,?2,?3) on conflict (k) do update set v = excluded.v, updated_at = excluded.updated_at`).bind(k, JSON.stringify(v), nowIso()).run();
  cacheOf(db).delete(k); // after the write, so a concurrent read cannot put the old value back
}

export async function loadBrand(db: D1Database, env?: Partial<Env>): Promise<Brand> {
  const stored = (await getRaw(db, 'brand')) ?? {};
  const envDefaults = { name: env?.BRAND_NAME, color: env?.BRAND_COLOR, support_email: env?.SUPPORT_EMAIL, website: env?.PUBLIC_URL };
  const merged = { ...Object.fromEntries(Object.entries(envDefaults).filter(([, v]) => v)), ...stored };
  const r = Brand.safeParse(merged), b = r.success ? r.data : Brand.parse({});
  return isOldSpelling(b.name) ? { ...b, name: 'CableGram' } : b;
}
/** Our own name was first written with a small g; a brand saved then follows the new spelling. */
const isOldSpelling = (name: string) => name === 'Cable' + 'gram';
export async function saveBrand(db: D1Database, raw: unknown) {
  const b = Brand.parse(raw);
  await setRaw(db, 'brand', b);
  return b;
}

/** Modules are on unless the operator turned them off (DISABLED_MODULES at deploy time, or the admin console). */
let runtimeEnv: Partial<Env> | undefined;
/** Set once per request by the app so code without access to `env` (core messaging) sees deploy-time module switches. */
export function setRuntimeEnv(env: Partial<Env>) { runtimeEnv = env; }
export const getRuntimeEnv = () => runtimeEnv;
export async function loadModules(db: D1Database, env?: Partial<Env>): Promise<Modules> {
  env = env ?? runtimeEnv;
  const off = new Set(String(env?.DISABLED_MODULES ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const stored = (await getRaw(db, 'modules')) ?? {};
  const out = {} as Modules;
  for (const m of MODULES) out[m] = typeof stored[m] === 'boolean' ? (stored[m] as boolean) : !off.has(m);
  return out;
}
export async function saveModules(db: D1Database, raw: unknown) {
  const m = Modules.parse(raw);
  const cur = (await getRaw(db, 'modules')) ?? {};
  await setRaw(db, 'modules', { ...cur, ...m });
}

export const Security = z.object({ require_email_verification: z.boolean() });
/**
 * With require_email_verification nobody can sign in, and no agent can send, until the account's email is confirmed.
 * On by default, except in the community edition, which may run without email. REQUIRE_EMAIL_VERIFICATION sets the
 * default until an admin decides. Read on every send, so it goes through the settings cache.
 */
export async function loadSecurity(db: D1Database, env?: Partial<Env>): Promise<z.infer<typeof Security>> {
  const s = (await getRaw(db, 'security')) ?? {};
  return { require_email_verification: typeof s.require_email_verification === 'boolean' ? s.require_email_verification : defaultVerification(env ?? runtimeEnv) };
}
const defaultVerification = (env?: Partial<Env>) => (env?.REQUIRE_EMAIL_VERIFICATION ? env.REQUIRE_EMAIL_VERIFICATION === 'true' : !isSelfHosted(env));
export async function saveSecurity(db: D1Database, raw: unknown) {
  const s = Security.parse(raw);
  await setRaw(db, 'security', s);
  return s;
}

export const Signup = z.object({ open: z.boolean() });
/** Whether anyone new may create an account. ALLOW_OPEN_SIGNUP (or an invite code) decides until an admin does. */
export async function loadSignup(db: D1Database, env: Partial<Env>): Promise<z.infer<typeof Signup>> {
  const s = await getRaw(db, 'signup');
  return { open: typeof s?.open === 'boolean' ? s.open : env.ALLOW_OPEN_SIGNUP === 'true' || !!env.SIGNUP_CODE };
}

export const loadSetting = (db: D1Database, k: string) => getRaw(db, k);
/** `once`: keeps a value that is already there. */
export const saveSetting = async (db: D1Database, k: string, v: unknown, once = false) => {
  if (!once) return setRaw(db, k, v);
  await db.prepare(`insert or ignore into settings (k, v, updated_at) values (?1,?2,?3)`).bind(k, JSON.stringify(v), nowIso()).run(); cacheOf(db).delete(k);
};
export const readSetting = (db: D1Database, k: string, fresh = false) => { if (fresh) cacheOf(db).delete(k); return getRaw(db, k); };

export const isCommunity = (env?: Partial<Env>) => true;
export const editionOf = (env?: Partial<Env>): 'cloud' | 'community' | 'enterprise' => 'community';
/** Community and Enterprise run on the customer's own servers: nothing is sold there. */
export const isSelfHosted = (env?: Partial<Env>) => true;
