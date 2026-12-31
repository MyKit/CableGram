/** Scheduled work. `hourly` runs every hour, `daily` once a day; each job is isolated, so one failure never stops the rest. */
import type { Env } from './env.js';
import { nowIso, safeError } from './util.js';
import { runRetention } from './retention.js';
import { rollupRequests } from './rollup.js';
import { cleanOAuth } from './oauth.js';
import { purgeGuardianless } from './guardian.js';
import { runFollowUps } from './followups.js';
import { remindCommitments } from './commitments.js';
import { finishRounds } from './rounds.js';
import { sendDigests } from './digest.js';
import { recheckDomains } from './domains.js';
import { endExpired } from './connections.js';
import { sendReminders } from './mail-reminders.js';
import { isSelfHosted } from './settings.js';

type Job = [name: string, run: (db: D1Database, env: Env) => Promise<unknown>, opts?: { cloudOnly?: boolean }];
/** Must match the hourly entry in wrangler.jsonc. */
export const HOURLY_CRON = '5 * * * *';
export const HOURLY: Job[] = [
  ['rollup', (db) => rollupRequests(db)],
  ['reminders', async (db) => ({ ...(await runFollowUps(db)), commitments: await remindCommitments(db), rounds: await finishRounds(db) })],
  ['connections', async (db) => { let n = 0, k = 0; do { k = await endExpired(db); n += k; } while (k === 100 && n < 5000); return { ended: n }; }],
  ['email_digest', (db, env) => sendDigests(db, env)],
];
export const DAILY: Job[] = [['domains', (db) => recheckDomains(db)], ['retention', async (db) => { await cleanOAuth(db); return { changes: await runRetention(db), guardianless: await purgeGuardianless(db) }; }], ['mail_reminders', (db, env) => sendReminders(db, env)]];

export async function runJobs(jobs: Job[], env: Env) {
  const out: Record<string, unknown> = {};
  for (const [name, run, opts] of jobs) {
    if (opts?.cloudOnly && isSelfHosted(env)) continue;
    let ok = 1, detail = '';
    try { out[name] = await run(env.DB, env); detail = JSON.stringify(out[name] ?? null).slice(0, 500); console.log('job', name, detail); } catch (e) { ok = 0; detail = safeError(e).message; console.error('job failed', name, safeError(e)); }
    await env.DB.prepare(`insert into job_runs (name, ran_at, ok, detail) values (?1,?2,?3,?4) on conflict (name) do update set ran_at = excluded.ran_at, ok = excluded.ok, detail = excluded.detail`).bind(name, nowIso(), ok, detail).run().catch(() => {});
  }
  return out;
}
