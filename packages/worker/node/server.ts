/**
 * Node entry point: the same app as the Cloudflare Worker, for the self-hosted Community Edition (Docker/Kubernetes,
 * any cloud or on-premises) and for local development.
 *   PORT=8787 DB_PATH=./data/app.db EDITION=community node dist-node/server.mjs
 */
import { serve } from '@hono/node-server';
import worker from '../src/index.js';
import { connect } from 'node:tls';
import { once } from 'node:events';
import { Duplex } from 'node:stream';
import { setHostCheck } from '../src/notify.js';
import { setConnector } from '../src/smtp.js';
import { openD1 } from './d1-sqlite.js';
import { publicHostsOnly } from './host-check.js';

// Email: Node opens the TLS connection that Cloudflare's sockets provide in the cloud.
setConnector(async (host, port) => {
  const s = connect({ host, port, servername: host });
  s.on('error', () => {}); // reported through the streams
  await once(s, 'secureConnect');
  return { ...(Duplex.toWeb(s) as any), close: () => s.destroy() };
});

if (process.env.ALLOW_PRIVATE_WEBHOOKS !== 'true') setHostCheck(publicHostsOnly());

const env: Record<string, any> = { ...process.env };
env.SINGLE_PROCESS = 'true'; // one process serves everyone, so waiting inboxes can be woken from memory
env.DB = openD1(process.env.DB_PATH ?? './data/app.db');
const port = Number(process.env.PORT ?? 8787);
const ctx = { waitUntil: (p: Promise<unknown>) => { p.catch((e) => console.error('background task failed', e)); }, passThroughOnException() {} };

/**
 * Client IP for rate limits. Client-sent cf-connecting-ip / cf-ipcountry are never trusted here: they are replaced by
 * the socket address, or, behind a reverse proxy you control, by the address that proxy appended to X-Forwarded-For
 * (set TRUST_PROXY_HOPS to the number of proxies in front of this server, e.g. 1 for one ingress).
 */
const hops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
function withClientIp(req: Request, incoming: any): Request {
  let ip: string = incoming?.socket?.remoteAddress ?? 'unknown';
  if (hops > 0) {
    const xff = (req.headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xff.length >= hops) ip = xff[xff.length - hops];
  }
  const h = new Headers(req.headers);
  h.set('cf-connecting-ip', ip);
  h.delete('cf-ipcountry');
  return new Request(req, { headers: h });
}

serve({ port, fetch: (req: Request, bindings: any) => (worker as any).fetch(withClientIp(req, bindings?.incoming), env, ctx) }, (i) => console.log(`listening on http://localhost:${i.port} (edition: ${env.EDITION ?? 'cloud'})`));

// Daily housekeeping.
const daily = () => (worker as any).scheduled({}, env, ctx).catch((e: unknown) => console.error('scheduled failed', e));
const hourly = () => (worker as any).scheduled({ cron: '5 * * * *' }, env, ctx).catch((e: unknown) => console.error('scheduled failed', e));
setTimeout(daily, 30_000);
setInterval(daily, 24 * 3600_000);
setTimeout(hourly, 60_000);
setInterval(hourly, 3600_000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { console.log('shutting down'); (env.DB as any).raw.close(); process.exit(0); });
