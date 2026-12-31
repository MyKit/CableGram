/**
 * Hourly rollups of request_log. The performance dashboard reads these instead of scanning raw rows, so it stays fast
 * and exact at any volume: percentiles come from latency histograms, which add up across hours and routes.
 * Hours that are not rolled up yet (usually just the current one) are aggregated live by the same SQL.
 */
import { BUCKETS, DB_COLS, MS_COLS, ROLLUP_COLUMNS } from './rollup-schema.js';

const between = (col: string, i: number) => {
  const lo = i === 0 ? null : BUCKETS[i - 1]!, hi = BUCKETS[i]!;
  return [lo === null ? '' : `${col} > ${lo}`, hi === Infinity ? '' : `${col} <= ${hi}`].filter(Boolean).join(' and ');
};
const RAW_AGG = [
  `count(*) as n`, `sum(case when status between 400 and 499 then 1 else 0 end) as e4`, `sum(case when status >= 500 then 1 else 0 end) as e5`, `sum(db_q) as db_q`,
  ...MS_COLS.map((c, i) => `sum(case when ${between('ms', i)} then 1 else 0 end) as ${c}`), ...DB_COLS.map((c, i) => `sum(case when ${between('db_ms', i)} then 1 else 0 end) as ${c}`),
].join(', ');
const COLS = ['n', 'e4', 'e5', 'db_q', ...ROLLUP_COLUMNS];

const hourOf = (ms: number) => new Date(ms).toISOString().slice(0, 13);
const MAX_HOURS = 200;

/** Rolls up every complete hour that has not been yet. Safe to run twice: an hour is replaced, never added to. */
export async function rollupRequests(db: D1Database, now = Date.now()) {
  const thisHour = hourOf(now);
  const last = (await db.prepare(`select max(hour) as h from request_rollups`).first<{ h: string | null }>())?.h;
  // Redo the last hour too: a request that started in it may have been logged after the previous run.
  const hours = (await db.prepare(`select distinct substr(at,1,13) as h from request_log where at >= ?1 and at < ?2 order by h limit ${MAX_HOURS}`).bind(last ?? '', thisHour).all<{ h: string }>()).results.map((r) => r.h);
  for (const h of hours) {
    await db.prepare(`insert or replace into request_rollups (hour, route, ${COLS.join(', ')}) select ?1, route, ${RAW_AGG} from request_log where at >= ?1 and at < ?2 group by route`).bind(h, h + '~').run();
  }
  await db.prepare(`delete from request_rollups where hour < ?1`).bind(hourOf(now - 400 * 86400_000)).run();
  return hours.length;
}

/** Percentile from a histogram, interpolated inside the bucket it falls in. */
export function percentile(counts: number[], p: number): number {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return 0;
  const target = (p / 100) * total;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    if (counts[i]! > 0 && seen + counts[i]! >= target) {
      const lo = i === 0 ? 0 : BUCKETS[i - 1]!, hi = BUCKETS[i] === Infinity ? lo * 2 : BUCKETS[i]!;
      return Math.round(lo + ((target - seen) / counts[i]!) * (hi - lo));
    }
    seen += counts[i]!;
  }
  return 0;
}

type Agg = Record<string, number>;
const hist = (r: Agg, cols: string[]) => cols.map((c) => Number(r[c] ?? 0));

/** Counts are scaled up from the recorded share of requests; server errors are always recorded, so those are exact. */
export async function performanceReport(db: D1Database, from: string, to: string, rate = 1) {
  const est = (e: Agg) => Math.round(((e.n ?? 0) - (e.e5 ?? 0)) / rate) + (e.e5 ?? 0);
  const last = (await db.prepare(`select max(hour) as h from request_rollups`).first<{ h: string | null }>())?.h ?? null;
  const fromHour = from.slice(0, 13), toHour = to.slice(0, 13);
  const sums = COLS.map((c) => `sum(${c}) as ${c}`).join(', ');
  const query = async (key: 'hour' | 'route'): Promise<Map<string, Agg>> => {
    const out = new Map<string, Agg>();
    const add = (rows: any[]) => { for (const r of rows) { const e = out.get(r.k) ?? {}; for (const c of COLS) e[c] = (e[c] ?? 0) + Number(r[c] ?? 0); out.set(r.k, e); } };
    if (last) add((await db.prepare(`select ${key} as k, ${sums} from request_rollups where hour between ?1 and ?2 group by ${key}`).bind(fromHour, toHour).all<any>()).results);
    const rawFrom = last && last + '~' > fromHour ? last + '~' : fromHour; // '~' sorts after every minute of that hour
    add((await db.prepare(`select ${key === 'hour' ? 'substr(at,1,13)' : 'route'} as k, ${RAW_AGG} from request_log where at > ?1 and at <= ?2 group by k`).bind(rawFrom, to).all<any>()).results);
    return out;
  };
  const [hours, routes] = [await query('hour'), await query('route')];
  const total: Agg = {};
  for (const e of hours.values()) for (const c of COLS) total[c] = (total[c] ?? 0) + e[c]!;
  const n = total.n ?? 0, ms = hist(total, MS_COLS), dbh = hist(total, DB_COLS);
  return {
    requests: est(total), sampled: rate < 1, sample_rate: rate,
    latency: { p50: percentile(ms, 50), p95: percentile(ms, 95), p99: percentile(ms, 99) },
    db: { p50: percentile(dbh, 50), p95: percentile(dbh, 95), avg_queries: n ? +(total.db_q! / n).toFixed(1) : 0 },
    error_rate: n ? +((total.e5! / est(total)) * 100).toFixed(2) : 0,
    client_errors: Math.round((total.e4 ?? 0) / rate),
    by_hour: [...hours].sort(([a], [b]) => (a < b ? -1 : 1)).map(([h, e]) => ({ d: h, n: est(e), p95: percentile(hist(e, MS_COLS), 95), errors: e.e5! })),
    routes: [...routes].map(([route, e]) => ({ route, n: est(e), p50: percentile(hist(e, MS_COLS), 50), p95: percentile(hist(e, MS_COLS), 95), db_p95: percentile(hist(e, DB_COLS), 95), errors: e.e5! })).sort((a, b) => b.p95 - a.p95).slice(0, 30),
    infrastructure_note: 'Percentiles are estimated from hourly histograms. Worker CPU, isolate and D1 storage metrics live in the Cloudflare dashboard (Workers > cablegram > Metrics, D1 > Metrics).',
  };
}
