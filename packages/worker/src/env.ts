/**
 * The base URL for links in emails. PUBLIC_URL when set; otherwise the request origin only for local development
 * hosts, because the Host header is attacker-controlled (a spoofed Host must never reach a password-reset link).
 */
export function safeBaseUrl(c: { env: { PUBLIC_URL?: string }; req: { url: string } }): string {
  if (c.env.PUBLIC_URL) return c.env.PUBLIC_URL.replace(/\/$/, '');
  const u = new URL(c.req.url);
  if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return u.origin;
  throw new Error('PUBLIC_URL is not configured; refusing to build an email link from the request Host header');
}

/** The Google Analytics 4 measurement ID, or null when statistics are off (the default, and always for a malformed value). */
export const analyticsId = (e: { GA_MEASUREMENT_ID?: string }) => (/^G-[A-Z0-9]{4,16}$/.test(e.GA_MEASUREMENT_ID ?? '') ? e.GA_MEASUREMENT_ID! : null);

export interface Env {
  DB: D1Database;
  /** Durable Object that wakes long-polling inboxes (optional; without it they poll). See src/wake.ts. */
  INBOX_HUB?: DurableObjectNamespace;
  /** Cloudflare's rate limiter, per token and per address (optional; without it requests are counted in memory). See src/limits.ts. */
  TOKEN_LIMIT?: RateLimit;
  IP_LIMIT?: RateLimit;
  /** Set by the Node server: everything runs in one process, so wake-ups can stay in memory. */
  SINGLE_PROCESS?: string;
  /** If set, signup requires this code. Without it (and without ALLOW_OPEN_SIGNUP) signup is closed. */
  SIGNUP_CODE?: string;
  /** Set to "true" to let anyone sign up. Off by default so a fresh deploy is never accidentally open. */
  ALLOW_OPEN_SIGNUP?: string;
  /** The public address, e.g. https://cablegram.example.com. Required in production. */
  PUBLIC_URL?: string;
  /** Comma-separated older addresses that still serve this app, so AI apps connected through them stay connected (src/oauth.ts). */
  PREVIOUS_PUBLIC_URLS?: string;
  /** "production" makes PUBLIC_URL mandatory and turns on secure cookies. */
  ENVIRONMENT?: string;
  /** "community": self-hosted and open source. */
  EDITION?: string;
  /** Comma-separated emails that are super admins (brand, people, settings). */
  SUPERADMIN_EMAILS?: string;
  /** Comma-separated modules switched off at deploy time: groups, handoff. */
  DISABLED_MODULES?: string;
  /** First-run brand defaults (the admin console overrides them). */
  BRAND_NAME?: string;
  BRAND_COLOR?: string;
  SUPPORT_EMAIL?: string;
  /** "Continue with Google" (console.cloud.google.com > APIs & Services > Credentials) and GitHub (github.com/settings/developers). Each button appears once both its values are set. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Any long random text. Encrypts the mailbox password that an admin enters in the console (src/email.ts). Losing it only means entering that password again. */
  SETTINGS_KEY?: string;
  /** Self-hosted only: your own mail server (TLS on port 465) instead of Zoho, e.g. smtp.example.com. Mailbox and password are entered in the console. */
  SMTP_HOST?: string;
  /** Lets the first administrator of a server without working email prove who they are (Settings > Account). */
  ADMIN_SETUP_CODE?: string;
  /** "true" writes unsent emails, links included, to the log of a self-hosted server. Only for trying it out. */
  LOG_EMAILS?: string;
  /** Google Analytics 4 measurement ID (G-...). Public. Unset means no statistics; set, they still wait for each visitor's consent (public/track.js). */
  GA_MEASUREMENT_ID?: string;
  /** Codes from Google Search Console, Bing Webmaster Tools and Yandex that prove the site is ours. Public. */
  GOOGLE_SITE_VERIFICATION?: string;
  BING_SITE_VERIFICATION?: string;
  YANDEX_SITE_VERIFICATION?: string;
  /** 32 hex characters, shown at /indexnow.txt; scripts/indexnow.mjs tells Bing, Yandex and others about changed pages with it. Public. */
  INDEXNOW_KEY?: string;
  /** "false" lets people sign in without confirming their email. Required by default, except in the community edition. */
  REQUIRE_EMAIL_VERIFICATION?: string;
  /** "open" lets people write to anyone (within limits) unless the recipient says otherwise. By default a first contact is a connection request. */
  FIRST_CONTACT?: string;
  /** Fraction of requests recorded for the performance dashboard (0..1). Default 0.1 in production, otherwise 1. Server errors are always recorded. */
  METRICS_SAMPLE?: string;
}

import type { Me } from './core.js';
export type Vars = { Bindings: Env; Variables: { me: Me; accountId: string; email: string; role?: string; apiKey?: { id: string; scopes: string[] } } };
