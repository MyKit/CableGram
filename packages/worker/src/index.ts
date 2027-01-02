import { limitIp, limitToken } from './limits.js';
import { bodyLimit } from 'hono/body-limit';
import { Hono } from 'hono';
import { ZodError, z } from 'zod';
import { analyticsId, type Env, type Vars } from './env.js';
import { BADGE, ICON_192, ICON_512, MAIL_LOGO, SHARE } from './images.generated.js';
import { agentApi } from './agent-api.js';
import { authAgent, bearer, waitUntilOf, type AppCtx, clientIp } from './auth.js';
import { ensureSchema } from './db.js';
import { handleMcp, readSession } from './mcp.js';
import { webApi } from './web-api.js';
import { consoleApi } from './console-api.js';
import { adminConsole } from './admin-api.js';
import { site } from './site.js';
import { oauth, resourceMetadataUrl } from './oauth.js';
import { guardianSite } from './guardian.js';
import { editionOf, isSelfHosted } from './settings.js';
import { extrasApi } from './extras-api.js';
import { connectApi } from './connect-api.js';
import { emailSite } from './digest.js';
import { ADMIN_JS, APP_JS, CLASSIC_CSS, CLASSIC_HTML, CLASSIC_JS, INDEX_HTML, STYLE_CSS, LISTEN_MJS, SW_JS } from './ui.generated.js';
import { HttpError, nowIso, safeError, scrub, sha256Hex } from './util.js';
import { loadBrand, loadModules, setRuntimeEnv } from './settings.js';
import { DAILY, HOURLY, HOURLY_CRON, runJobs } from './jobs.js';
import { sampleRate, timedD1, type DbTimer } from './metrics.js';

const app = new Hono<Vars>();

// Strict CSP. Messages from other people are
// always rendered as plain text, never as HTML.
const CSP_SITE = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; connect-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const CSP_APP = CSP_SITE.replace("frame-ancestors", "frame-src 'self'; frame-ancestors"); // email previews in the admin console
/** Google Analytics may load only where a measurement ID is configured. */
const withAnalytics = (csp: string, env: Env) => (analyticsId(env) ? csp.replace("script-src 'self'", "script-src 'self' https://www.googletagmanager.com").replace("connect-src 'self'", "connect-src 'self' https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com") : csp);
const SKIP_LOG = /^\/(app\.js|admin\.js|style\.css|classic\.(js|css)|site\.css|site\.js|home\.(css|js|json)|sw\.js|manifest|icon-|badge|share\.png|favicon|healthz|robots\.txt|sitemap\.xml)/;
const routeKey = (path: string) => path.replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id').replace(/\/\d+(?=\/|$)/g, '/:n').replace(/\/(t|with|block|contacts|topics|requests|i|customers|keys|webhooks|handoffs|threads|calendar|members)\/[^/:][^/]*/g, '/$1/:x').slice(0, 80);

/**
 * What a cache in front of the Worker may keep. None is in use now: see "cache" in wrangler.jsonc for why. It is shared by all visitors and its key is only
 * the path and query, so this is limited to successful GETs of pages that are the same for everybody. `Vary` adds what does change them:
 * the host (www redirects, the main address does not) and, where prices show, the country. The app shell is the same for everybody too;
 * browsers still ask for it every time (`no-cache`), and a new release never meets an old copy.
 */
const SHELL = new Set(['/app', '/app/classic']);
function atTheEdge(c: AppCtx) {
  const own = c.res.headers.get('cache-control') ?? '';
  const open = own.startsWith('public') || SHELL.has(c.req.path);
  if (c.req.method !== 'GET' || c.res.status !== 200 || !open || c.res.headers.has('set-cookie')) return;
  const age = SHELL.has(c.req.path) ? 86400 : Number(/max-age=(\d+)/.exec(own)?.[1] ?? 0);
  c.header('cloudflare-cdn-cache-control', `public, max-age=${age}, stale-while-revalidate=86400`);
  c.header('cache-tag', 'site');
  c.header('vary', [c.res.headers.get('vary'), 'host'].filter(Boolean).join(', '));
}

app.use('*', async (c, next) => {
  setRuntimeEnv(c.env);
  if (c.env.ENVIRONMENT === 'production' && !c.env.PUBLIC_URL) throw new HttpError(500, 'misconfigured', 'PUBLIC_URL must be set in production');
  const started = Date.now();
  const timer: DbTimer = { ms: 0, q: 0 };
  c.env = { ...c.env, DB: timedD1(c.env.DB, timer) } as Env;
  await ensureSchema(c.env.DB);
  await next();
  const isApp = c.req.path === '/app' || c.req.path.startsWith('/app/');
  if (!c.res.headers.get('content-security-policy')) c.header('content-security-policy', withAnalytics(isApp ? CSP_APP : CSP_SITE, c.env));
  c.header('x-content-type-options', 'nosniff');
  c.header('referrer-policy', 'strict-origin-when-cross-origin');
  c.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  c.header('cross-origin-opener-policy', 'same-origin-allow-popups');
  c.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
  c.header('cache-control', c.res.headers.get('cache-control') ?? 'no-store');
  atTheEdge(c as AppCtx);
  // Request metrics are sampled (METRICS_SAMPLE; default 0.1 in production, else every request) to bound database writes at scale.
  if (!SKIP_LOG.test(c.req.path) && (c.res.status >= 500 || Math.random() < sampleRate(c.env))) {
    // A path nobody made is counted under one name, or anybody could fill the statistics by trying addresses.
    const named = !!c.req.routePath && !c.req.routePath.includes('*');
    const row = c.env.DB.prepare(`insert into request_log (at, method, route, status, ms, db_ms, db_q, account_id, country) values (?1,?2,?3,?4,?5,?6,?7,?8,?9)`)
      .bind(nowIso(), c.req.method, routeKey(!named && c.res.status >= 300 && c.res.status !== 304 ? '/other' : named ? c.req.routePath : c.req.path), c.res.status, Date.now() - started, Math.round(timer.ms), timer.q, (c.get('accountId') as string | undefined) ?? null, c.req.header('cf-ipcountry') ?? null);
    const p = row.run().then(() => (Math.random() < 0.005 ? c.env.DB.prepare(`delete from request_log where at < ?1`).bind(new Date(Date.now() - 30 * 86400_000).toISOString()).run() : null)).catch(() => {});
    const w = waitUntilOf(c);
    if (w) w(p); else await p;
  }
});

// www is only a way in: pages there move to the public address, so sign-in cookies and links live in one place.
app.get('*', async (c, next) => {
  const u = new URL(c.req.url), base = c.env.PUBLIC_URL?.replace(/\/$/, '');
  return base && u.origin === base.replace('://', '://www.') ? c.redirect(base + u.pathname + u.search, 301) : next();
});

// Modules the operator switched off answer 404 everywhere (API and pages).
// Request size limits: large only where files or transcripts are uploaded.
const BIG_BODY = /^\/(v1\/handoffs|api\/handoffs|api\/admin\/settings)/;
const smallBody = bodyLimit({ maxSize: 512 * 1024, onError: (c) => c.json({ error: { code: 'payload_too_large', message: 'request body too large' } }, 413) });
const bigBody = bodyLimit({ maxSize: 3 * 1024 * 1024, onError: (c) => c.json({ error: { code: 'payload_too_large', message: 'request body too large' } }, 413) });
app.use('*', async (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
  return (BIG_BODY.test(c.req.path) ? bigBody : smallBody)(c, next);
});

// Every programmatic request counts towards its address; requests with a token are also counted per token (src/auth.ts).
const LIMITED = /^\/(mcp|v1|api|oauth|auth)(\/|$)/;
app.use('*', async (c, next) => {
  if (LIMITED.test(c.req.path)) await limitIp(c.env, clientIp(c as AppCtx));
  await next();
});

app.use('/api/*', async (c, next) => {
  const p = c.req.path;
  const m = await loadModules(c.env.DB, c.env);
  if ((!m.handoff && p.startsWith('/api/handoffs'))) {
    throw new HttpError(404, 'not_found', 'this feature is not enabled on this server');
  }
  await next();
});

app.use('/v1/handoffs*', async (c, next) => {
  if (!(await loadModules(c.env.DB, c.env)).handoff) throw new HttpError(404, 'not_found', 'this feature is not enabled on this server');
  await next();
});

app.onError(async (err, c) => {
  const log = async (code: string, message: string, stack = '') => {
    try {
      await c.env.DB.prepare(`insert into error_log (at, route, code, message, stack, account_id) values (?1,?2,?3,?4,?5,?6)`).bind(nowIso(), routeKey(c.req.path), code, message.slice(0, 500), stack.slice(0, 2000), (c.get('accountId') as string | undefined) ?? null).run();
    } catch { /* never fail the response because logging failed */ }
  };
  if (err instanceof HttpError) {
    if (err.status >= 500) await log(err.code, scrub(err.message));
    if (err.status === 429) c.header('retry-after', String(err.retryAfter ?? 60)); // agents wait this long instead of hammering
    // Tells MCP clients where to sign in, which is what starts the OAuth flow.
    if (err.status === 401 && c.req.path === '/mcp') c.header('www-authenticate', `Bearer resource_metadata="${resourceMetadataUrl(c)}"${err.code === 'invalid_token' ? ', error="invalid_token"' : ''}`);
    return c.json({ error: { code: err.code, message: err.message } }, err.status as 400);
  }
  if (err instanceof ZodError) return c.json({ error: { code: 'invalid_request', message: err.issues[0]?.message ?? 'validation failed', details: z.treeifyError(err) } }, 400);
  const safe = safeError(err);
  console.error('unhandled', safe);
  await log('internal', safe.message, safe.stack);
  return c.json({ error: { code: 'internal', message: 'internal error' } }, 500);
});

app.get('/healthz', (c) => c.json({ ok: true, protocol: '0.1', edition: editionOf(c.env) }));

// ---- hosted MCP (Streamable HTTP, stateless) --------------------------------------------------------------------
// Auth: `Authorization: Bearer <token or API key>` (preferred) or /mcp/t/<token> for clients that can only take a URL.
async function mcp(c: AppCtx, token: string | null, viaUrl = false) {
  const me = await authAgent(c, token);
  const body = await c.req.json().catch(() => null);
  if (body === null) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
  if (Array.isArray(body) && body.length > 1 && body.length <= 20) await limitToken(c.env, await sha256Hex(token!), body.length - 1); // the first was counted on arrival
  const r = await handleMcp(body, { db: c.env.DB, me, waitUntil: waitUntilOf(c), env: c.env, origin: new URL(c.req.url).origin, basic: c.req.query('tools') === 'basic', session: readSession(c.req.header('mcp-session-id')) });
  if (r.session) c.header('mcp-session-id', r.session);
  // Token-in-URL is deprecated: the secret can leak through logs and screenshots. Clients should send a header.
  if (viaUrl) c.header('deprecation', 'true');
  return r.json === undefined ? c.body(null, r.status as 202) : c.json(r.json, r.status as 200);
}
app.post('/mcp', (c) => mcp(c as AppCtx, bearer(c as AppCtx)));
app.post('/mcp/t/:token', (c) => mcp(c as AppCtx, c.req.param('token'), true));
const noStream = (c: AppCtx) => c.body(null, 405, { allow: 'POST' }); // we do not offer a server-initiated SSE stream
// Without credentials answer 401 first, so clients that probe with GET discover the sign-in flow too.
app.get('/mcp', async (c) => { await authAgent(c as AppCtx, bearer(c as AppCtx)); return noStream(c as AppCtx); });
app.get('/mcp/t/:token', (c) => noStream(c as AppCtx));
app.delete('/mcp', (c) => noStream(c as AppCtx));

app.route('/', oauth);
app.route('/', guardianSite);
app.use('/api/public/contact', async (c, next) => { if (isSelfHosted(c.env)) throw new HttpError(404, 'not_found', 'not found'); await next(); }); // our own sales form
app.route('/', agentApi);
app.route('/', webApi);
app.route('/', consoleApi);
app.route('/', adminConsole);
app.route('/', extrasApi);
app.route('/', connectApi);
app.route('/', emailSite);

// ---- web app (static, served under /app) ----------------------------------------------------------------------
const asset = (type: string, body: string) => (c: AppCtx) => c.body(body, 200, { 'content-type': type, 'cache-control': c.req.query('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=300' });
app.get('/app', (c) => c.html(INDEX_HTML, 200, { 'cache-control': 'no-cache', 'x-robots-tag': 'noindex' }));
app.get('/app/', (c) => c.redirect('/app'));
app.get('/app/classic', (c) => c.html(CLASSIC_HTML, 200, { 'cache-control': 'no-cache' }));
app.get('/classic.js', (c) => asset('text/javascript; charset=utf-8', CLASSIC_JS)(c as AppCtx));
app.get('/classic.css', (c) => asset('text/css; charset=utf-8', CLASSIC_CSS)(c as AppCtx));
app.get('/admin.js', (c) => asset('text/javascript; charset=utf-8', ADMIN_JS)(c as AppCtx));
app.get('/app.js', (c) => asset('text/javascript; charset=utf-8', APP_JS)(c as AppCtx));
app.get('/style.css', (c) => asset('text/css; charset=utf-8', STYLE_CSS)(c as AppCtx));

for (const [path, bytes] of [['/mail-logo.png', MAIL_LOGO], ['/icon-192.png', ICON_192], ['/icon-512.png', ICON_512], ['/apple-touch-icon.png', ICON_192], ['/badge.png', BADGE], ['/share.png', SHARE]] as const) app.get(path, (c) => c.body(bytes, 200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' }));

// ---- installable app and notifications ---------------------------------------------------------------------------
app.get('/listen.mjs', (c) => c.body(LISTEN_MJS.replace('__PUBLIC_URL__', () => (c.env.PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, '')), 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-robots-tag': 'noindex' }));
app.get('/sw.js', (c) => c.body(SW_JS, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' }));
app.get('/manifest.webmanifest', async (c) => {
  const b = await loadBrand(c.env.DB, c.env);
  return c.body(JSON.stringify({ name: b.name, short_name: b.name, description: b.tagline, id: '/app', start_url: '/app#/chats', scope: '/app', display: 'standalone', background_color: '#f5f8f9', theme_color: b.color, icons: [192, 512].flatMap((n) => ['any', 'maskable'].map((purpose) => ({ src: `/icon-${n}.png`, sizes: `${n}x${n}`, type: 'image/png', purpose }))), shortcuts: [{ name: 'Waiting on you', url: '/app#/waiting' }, { name: 'Requests', url: '/app#/requests' }] }), 200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' });
});

// ---- public website, SEO and AI discovery ----------------------------------------------------------------------
app.route('/', site);

app.notFound((c) => c.json({ error: { code: 'not_found', message: 'not found' } }, 404));

/** Cron (wrangler.jsonc "triggers"): hourly jobs on the hourly trigger, daily jobs on every other one. */
async function scheduled(event: { cron?: string } | unknown, env: Env, ctx: { waitUntil: (p: Promise<unknown>) => void }) {
  setRuntimeEnv(env);
  await ensureSchema(env.DB);
  ctx.waitUntil(runJobs((event as { cron?: string })?.cron === HOURLY_CRON ? HOURLY : DAILY, env));
}

export default { fetch: app.fetch, request: app.request.bind(app), scheduled };
export { app };
export { InboxHub } from './wake.js'; // Durable Object class, named in wrangler.jsonc
