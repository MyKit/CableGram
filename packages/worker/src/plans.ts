/**
 * Plans, entitlements and usage metering, all stored in the database so they apply everywhere at once.
 * Limits are enforced server-side; monthly counters reset each UTC calendar month. -1 means unlimited.
 */

import { FEATURES, UNLIMITED, normalizeFeatures, type FeatureValues } from './features.js';
import { HttpError, nowIso, parseJson } from './util.js';

export type Metric = 'messages' | 'handoffs' | 'webhook_deliveries';
export type Cap = 'topics' | 'agents_extra' | 'api_keys' | 'webhooks' | 'group_members';

export interface PlanDef {
  id: string;
  name: string;
  tagline: string;
  audience: string;
  /** Monthly price in rupees (whole rupees, before GST). */
  price_inr: number;
  /** Monthly price in US dollars, shown to international visitors. 0 = not offered. */
  price_usd: number;
  /** Display string, e.g. "₹199 / month". */
  price: string;
  highlights: string[];
  features: FeatureValues;
  /** Alias of `features`, kept for older callers. */
  limits: FeatureValues;
  public: boolean;
  active: boolean;
  is_default: boolean;
  featured: boolean;
  sort: number;
  /** Not used in this edition. */
  eligibility: 'none' | 'student';
  updated_at?: string;
}

const f = (o: Record<string, number | boolean>) => normalizeFeatures(o);

type Seed = Omit<PlanDef, 'price' | 'limits' | 'updated_at'>;
/** Community Edition: free and open source, on your own server, for a small team. */
export const COMMUNITY_PLAN: Seed = {
  id: 'community', name: 'Community', tagline: 'Self-hosted, open source', audience: 'Developers who run everything themselves', price_inr: 0, price_usd: 0, public: true, active: true, is_default: true, featured: false, sort: 0, eligibility: 'none',
  highlights: ['Up to 10 people', 'Groups of up to 5', '5,000 messages a month for each person', '30 days of history', 'Your data stays on your server'],
  features: f({ read_receipts: true, groups: true, handoff: true, out_of_office: true, emergency: true, api_access: true, webhook_events: true, messages: 5000, handoffs: 100, webhook_deliveries: 2000, agents_extra: 1, topics: 5, group_members: 5, api_keys: 1, webhooks: 1, history_days: 30 }),
};

/** How many people a Community Edition server holds. */
export const COMMUNITY_SEATS = 10;
export async function assertSeat(db: D1Database, env: { EDITION?: string }) {
  if (Number((await db.prepare(`select count(*) as n from accounts`).first<{ n: number }>())?.n ?? 0) >= COMMUNITY_SEATS) throw new HttpError(403, 'server_full', `this server holds ${COMMUNITY_SEATS} people; COMMUNITY_SEATS in packages/worker/src/plans.ts sets the number`);
}

const fmtInr = (n: number) => (n === 0 ? 'Free' : `₹${n.toLocaleString('en-IN')} / month`);
const toDef = (r: any): PlanDef => {
  const features = normalizeFeatures(parseJson(r.features, {}));
  return {
    id: r.id, name: r.name, tagline: r.tagline, audience: r.audience, price_inr: Number(r.price_inr), price_usd: Number(r.price_usd), price: fmtInr(Number(r.price_inr)),
    highlights: parseJson(r.highlights, []), features, limits: features, public: !!r.public, active: !!r.active, is_default: !!r.is_default, featured: !!r.featured, sort: Number(r.sort), eligibility: r.eligibility === 'student' ? 'student' : 'none', updated_at: r.updated_at,
  };
};

const seeded = new WeakMap<object, Promise<void>>();
async function ensureSeeded(db: D1Database) {
  const key = (db as any).__base ?? db;
  let p = seeded.get(key);
  if (!p) {
    p = (async () => {
      if (await db.prepare(`select 1 as x from plans limit 1`).first()) return;
      const ts = nowIso();
      await db.batch([COMMUNITY_PLAN].map((s) => db.prepare(`insert or ignore into plans (id, name, tagline, audience, price_inr, price_usd, highlights, features, public, active, is_default, featured, sort, created_at, updated_at, eligibility) values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14,?15)`)
        .bind(s.id, s.name, s.tagline, s.audience, s.price_inr, s.price_usd, JSON.stringify(s.highlights), JSON.stringify(s.features), s.public ? 1 : 0, s.active ? 1 : 0, s.is_default ? 1 : 0, s.featured ? 1 : 0, s.sort, ts, s.eligibility)));
    })();
    p.catch(() => seeded.delete(key));
    seeded.set(key, p);
  }
  return p;
}

// The plan catalogue is read on almost every request (limits, features); cache it per isolate for a minute.
// A change made in the console shows at once where it was made and within a minute everywhere else.
let planCache: { at: number; key: object; plans: PlanDef[] } | null = null;
export function invalidatePlans() { planCache = null; }
async function allPlans(db: D1Database): Promise<PlanDef[]> {
  const key = (db as any).__base ?? db;
  if (planCache && planCache.key === key && Date.now() - planCache.at < 60_000) return planCache.plans;
  await ensureSeeded(db);
  const plans = (await db.prepare(`select * from plans order by sort, price_inr`).all<any>()).results.map(toDef);
  planCache = { at: Date.now(), key, plans };
  return plans;
}

export async function listPlans(db: D1Database, opts: { publicOnly?: boolean } = {}): Promise<PlanDef[]> {
  const all = await allPlans(db);
  return opts.publicOnly ? all.filter((p) => p.public && p.active) : all;
}

export async function getPlan(db: D1Database, id: string): Promise<PlanDef | null> {
  return (await allPlans(db)).find((p) => p.id === id) ?? null;
}

async function defaultPlan(db: D1Database): Promise<PlanDef> {
  const all = await allPlans(db);
  const r = all.find((p) => p.is_default && p.active) ?? [...all].sort((a, b) => a.price_inr - b.price_inr || a.sort - b.sort)[0];
  if (!r) throw new HttpError(500, 'internal', 'no plans configured');
  return r;
}

interface Entitled { plan: PlanDef; payer: string }
/** Everyone is on the default plan, unless account_plans names another one. */
async function entitlement(db: D1Database, accountId: string): Promise<Entitled> {
  const own = await db.prepare(`select plan from account_plans where account_id = ?1`).bind(accountId).first<{ plan: string }>();
  return { plan: (own ? await getPlan(db, own.plan) : null) ?? (await defaultPlan(db)), payer: accountId };
}
export const planOf = async (db: D1Database, accountId: string): Promise<PlanDef> => (await entitlement(db, accountId)).plan;

// ---- metering ------------------------------------------------------------------------------------------------------
const period = () => new Date().toISOString().slice(0, 7);
const LABELS: Record<string, string> = { messages: 'messages this month', handoffs: 'context handoffs this month', webhook_deliveries: 'webhook deliveries this month' };

const allowance = (e: Entitled, metric: Metric) => limitOf(e.plan, metric);
async function used(db: D1Database, payer: string, metric: Metric): Promise<number> {
  return (await db.prepare(`select n from usage_counters where account_id = ?1 and period = ?2 and metric = ?3`).bind(payer, period(), metric).first<{ n: number }>())?.n ?? 0;
}

const limitError = (what: string, plan: PlanDef) => new HttpError(402, 'plan_limit', `Your ${plan.name} plan limit for ${what} is reached. It is set in packages/worker/src/plans.ts.`);
const limitOf = (plan: PlanDef, key: string) => Number(plan.features[key] ?? 0);
/** Oldest message timestamp the account's plan may see (plan "history_days"), or null for unlimited. */
export async function historyCutoff(db: D1Database, accountId: string | null | undefined): Promise<string | null> {
  if (!accountId) return null;
  const days = limitOf(await planOf(db, accountId), 'history_days');
  if (days === UNLIMITED || days <= 0) return null;
  return new Date(Date.now() - days * 86400_000).toISOString();
}

/** Throws 402 when the monthly allowance for `metric` is used up. Call before the action, then `record` after it succeeds. */
export async function assertWithin(db: D1Database, accountId: string, metric: Metric, amount = 1) {
  const e = await entitlement(db, accountId), { plan, payer } = e, lim = allowance(e, metric);

  if (lim !== UNLIMITED && (await used(db, payer, metric)) + amount > lim) throw limitError(LABELS[metric] ?? metric, plan);
}
/**
 * Atomically reserve `amount` of a monthly allowance: the counter only moves if the result stays within the limit,
 * so concurrent requests cannot overshoot. Returns false (and changes nothing) when over the limit.
 */
export async function reserve(db: D1Database, accountId: string, metric: Metric, amount = 1) {
  const e = await entitlement(db, accountId), { plan, payer } = e, lim = allowance(e, metric);

  if (lim === UNLIMITED) { await add(db, payer, metric, amount); return; }
  if (amount > lim) throw limitError(LABELS[metric] ?? metric, plan);
  await db.prepare(`insert or ignore into usage_counters (account_id, period, metric, n) values (?1,?2,?3,0)`).bind(payer, period(), metric).run();
  const r = await db.prepare(`update usage_counters set n = n + ?4 where account_id = ?1 and period = ?2 and metric = ?3 and n + ?4 <= ?5`).bind(payer, period(), metric, amount, lim).run();
  if (!r.meta.changes) throw limitError(LABELS[metric] ?? metric, plan);

}
export async function release(db: D1Database, accountId: string, metric: Metric, amount = 1) {
  const e = await entitlement(db, accountId);
  await db.prepare(`update usage_counters set n = max(0, n - ?4) where account_id = ?1 and period = ?2 and metric = ?3`).bind(e.payer, period(), metric, amount).run();

}
export async function record(db: D1Database, accountId: string, metric: Metric, amount = 1) {
  const e = await entitlement(db, accountId);
  await add(db, e.payer, metric, amount);

}
async function add(db: D1Database, payer: string, metric: Metric, amount: number) {
  await db.prepare(`insert into usage_counters (account_id, period, metric, n) values (?1,?2,?3,?4) on conflict (account_id, period, metric) do update set n = n + ?4`).bind(payer, period(), metric, amount).run();
}
/** Static caps (how many topics, services, ...). `countAfter` is the number there would be after the change. */
export async function assertCap(db: D1Database, accountId: string, cap: Cap, countAfter: number) {
  const plan = await planOf(db, accountId);
  const lim = limitOf(plan, cap);
  if (lim !== UNLIMITED && countAfter > lim) throw limitError(cap.replace(/_/g, ' '), plan);
}

/**
 * SQL guard for the insert that follows assertCap: "where <count> < limit" is evaluated together with the insert, so two
 * requests at the same moment cannot both slip under the cap. Unlimited plans get a number no account reaches.
 */
export async function capLimit(db: D1Database, accountId: string, cap: Cap): Promise<number> {
  const lim = limitOf(await planOf(db, accountId), cap);
  return lim === UNLIMITED ? Number.MAX_SAFE_INTEGER : lim;
}
export async function insertCapped(db: D1Database, accountId: string, cap: Cap, stmt: D1PreparedStatement) {
  if (!(await stmt.run()).meta.changes) throw limitError(cap.replace(/_/g, ' '), await planOf(db, accountId));
}

export async function hasFeature(db: D1Database, accountId: string | null, key: string): Promise<boolean> {
  if (!accountId) return false;
  return (await planOf(db, accountId)).features[key] === true;
}
export async function assertFeature(db: D1Database, accountId: string | null, key: string) {
  if (!accountId) throw new HttpError(403, 'forbidden', 'not available');
  const plan = await planOf(db, accountId);
  if (plan.features[key] !== true) {
    const label = FEATURES.find((x) => x.key === key)?.label ?? key;
    throw new HttpError(402, 'plan_feature', `${label} is not included in your ${plan.name} plan.`);
  }
}

export async function usageReport(db: D1Database, accountId: string, counts: Partial<Record<Cap, number>>) {
  const e = await entitlement(db, accountId), { plan, payer } = e;
  const metrics: Metric[] = ['messages', 'handoffs', 'webhook_deliveries'];
  const m = await Promise.all(metrics.map(async (k) => ({ key: k, used: await used(db, payer, k), limit: allowance(e, k), resets: 'monthly' })));
  return {
    plan: { id: plan.id, name: plan.name, price: plan.price, price_inr: plan.price_inr, features: plan.features },
    period: period(),
    usage: [...m, ...(Object.keys(counts) as Cap[]).map((c) => ({ key: c, used: counts[c] ?? 0, limit: limitOf(plan, c), resets: 'n/a' }))],
  };
}
