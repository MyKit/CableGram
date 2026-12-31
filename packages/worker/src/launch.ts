/**
 * Launch readiness: everything the operator still has to decide or configure before selling the service, checked
 * against the live configuration. Reports only whether a secret is set, never its value.
 */
import { canSendEmail } from './email.js';
import { DAILY } from './jobs.js';
import type { Env } from './env.js';
import { socialProviders } from './social.js';
import { loadBrand, loadSecurity, isSelfHosted } from './settings.js';

export type Level = 'ok' | 'warn' | 'blocker';
export interface Check { key: string; group: string; label: string; level: Level; detail: string; fix?: string }

export async function launchChecks(db: D1Database, env: Partial<Env>): Promise<{ ready: boolean; blockers: number; warnings: number; checks: Check[] }> {
  const [brand, security] = await Promise.all([loadBrand(db, env), loadSecurity(db, env)]);
  const checks: Check[] = [];
  const add = (group: string, key: string, label: string, level: Level, detail: string, fix?: string) => checks.push({ key, group, label, level, detail, ...(level === 'ok' ? {} : { fix }) });
  const community = isSelfHosted(env);
  const need = (v: unknown, hard: boolean): Level => (v ? 'ok' : hard ? 'blocker' : 'warn');

  add('Brand', 'brand_name', 'Product name', 'ok', `The product is called "${brand.name}".`);
  add('Brand', 'support_email', 'Support email', need(brand.support_email, !community), brand.support_email || 'Not set: legal pages show a made-up support@ address.', 'Set a mailbox you read in Platform settings > Brand.');

  let host = '';
  try { host = new URL(env.PUBLIC_URL ?? '').hostname; } catch { /* missing or invalid */ }
  add('Domain', 'public_url', 'Public address', !host ? 'blocker' : /\.workers\.dev$/.test(host) || ['localhost', '127.0.0.1'].includes(host) ? 'warn' : 'ok', host || 'PUBLIC_URL is missing.', 'Point your own domain at this server and set PUBLIC_URL to it. Emails and OAuth use this address.');
  add('Domain', 'environment', 'Production mode', env.ENVIRONMENT === 'production' ? 'ok' : 'warn', `ENVIRONMENT is ${env.ENVIRONMENT ?? 'not set'}.`, 'Set ENVIRONMENT=production.');

  const mail = await canSendEmail(env);
  add('Email', 'mailbox', 'Email sending', need(mail, !community), mail ? 'Connected.' : 'Codes, confirmations, and password resets are not sent.', 'Connect your mail account under Email.');

  add('Security', 'superadmin', 'Super admin', need(env.SUPERADMIN_EMAILS, true), env.SUPERADMIN_EMAILS ? 'Set.' : 'Nobody is named as administrator.', 'Set SUPERADMIN_EMAILS.');
  const reachable = mail || socialProviders(env).length > 0, required = security.require_email_verification;
  add('Security', 'email_verification', 'Confirmed email before signing in', required ? (reachable ? 'ok' : 'blocker') : 'warn', !required ? 'People can sign in without confirming their email.' : reachable ? 'Required.' : 'Required, but no confirmation can be sent and neither Google nor GitHub is connected: nobody can sign in with an unconfirmed address.', required ? 'Connect your mailbox (Email), or Google or GitHub (Integrations).' : 'Turn it on in Platform settings > Access and safety.');

  const jobs = (await db.prepare(`select name, ran_at, ok from job_runs`).all<{ name: string; ran_at: string; ok: number }>()).results;
  const stale = jobs.filter((j) => !j.ok || j.ran_at < new Date(Date.now() - (DAILY.some(([name]) => name === j.name) ? 49 : 3) * 3600_000).toISOString());
  add('Operations', 'cron', 'Scheduled jobs', jobs.length && !stale.length ? 'ok' : 'warn', !jobs.length ? 'No scheduled job has run yet.' : stale.length ? `Late or failing: ${stale.map((j) => j.name).join(', ')}.` : 'All jobs ran on time.', 'Check the cron triggers in the Cloudflare dashboard and the Worker logs.');

  const blockers = checks.filter((x) => x.level === 'blocker').length;
  return { ready: blockers === 0, blockers, warnings: checks.filter((x) => x.level === 'warn').length, checks };
}
