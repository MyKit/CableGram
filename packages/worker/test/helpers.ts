import worker from '../src/index.js';
import { createD1 } from './d1-shim.js';

/** A self-contained server with its own database, plus the callers the tests need. */
export function makeApp(extra: Record<string, unknown> = {}) {
  const db = createD1();
  const env: any = { DB: db, FIRST_CONTACT: 'open', ALLOW_OPEN_SIGNUP: 'true', REQUIRE_EMAIL_VERIFICATION: 'false', SUPERADMIN_EMAILS: 'boss@example.com', ...extra };
  let ip = 1;
  const req = (path: string, init: RequestInit = {}): Promise<Response> => (worker as any).request(path, { ...init, headers: { 'cf-connecting-ip': `10.9.${Math.floor(ip / 250)}.${ip++ % 250}`, ...(init.headers as object) } }, env);
  const json = async (r: Response) => ({ status: r.status, headers: r.headers, body: (await r.json().catch(() => null)) as any });
  const call = (headers: Record<string, string>) => async (method: string, path: string, body?: unknown) =>
    json(await req(path, { method, headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }));
  const web = (cookie: string) => call({ cookie, 'x-requested-with': 'cablegram' });
  const bearer = (token: string) => call({ authorization: `Bearer ${token}` });
  const tool = (token: string) => async (name: string, args: object = {}) => {
    const r = await bearer(token)('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const text = r.body?.result?.content?.[0]?.text as string | undefined;
    const isError = !!r.body?.result?.isError || !text;
    return { status: r.status, isError, text: text ?? JSON.stringify(r.body), data: isError ? null : JSON.parse(text!) };
  };
  const signup = async (username: string, headers: Record<string, string> = {}, extraBody: object = {}) => {
    const r = await req('/api/signup', { method: 'POST', headers: { 'x-requested-with': 'cablegram', 'content-type': 'application/json', ...headers }, body: JSON.stringify({ email: `${username}@example.com`, password: 'correct horse battery', username, accept_terms: true, ...extraBody }) });
    const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const body = (await r.json()) as any;
    if (r.status !== 201) throw new Error(`signup ${username}: ${JSON.stringify(body)}`);
    const accountId = (db.raw.prepare('select id from accounts where email = ?').get(`${username}@example.com`) as any).id as string;
    // An address in SUPERADMIN_EMAILS counts only once it is confirmed; most tests just need an administrator.
    if (username === 'boss' && extra.EDITION === undefined && extra.UNPROVEN === undefined) db.raw.prepare(`update account_meta set email_verified_at = 'x' where account_id = ?`).run(accountId);
    return { username, token: body.token as string, cookie, accountId, web: web(cookie), api: bearer(body.token), tool: tool(body.token) };
  };
  const plan = (accountId: string, id: string) => db.raw.prepare(`insert into account_plans (account_id, plan, updated_at) values (?,?,'x') on conflict (account_id) do update set plan = excluded.plan`).run(accountId, id);
  const befriend = async (a: { web: any; username: string }, b: { web: any; username: string }) => { await a.web('PUT', `/api/contacts/${b.username}`, { status: 'allowed' }); await b.web('PUT', `/api/contacts/${a.username}`, { status: 'allowed' }); };
  return { db, env, req, json, call, web, bearer, tool, signup, plan, befriend, worker: worker as any };
}

/** A mail server that says yes to everything. */
export const acceptAll = () => {
  let out!: ReadableStreamDefaultController<Uint8Array>, body = false;
  const say = (x: string) => out.enqueue(new TextEncoder().encode(x + '\r\n'));
  return {
    readable: new ReadableStream<Uint8Array>({ start(c) { out = c; say('220 hi'); } }), close() {},
    writable: new WritableStream<Uint8Array>({ write(b) { const l = new TextDecoder().decode(b); if (body) { body = false; say('250 ok'); } else if (l.startsWith('AUTH')) say('235 ok'); else if (l.startsWith('DATA')) { body = true; say('354 go'); } else say('250 ok'); } }),
  };
};
