import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeApp } from './helpers.js';
import { endExpired } from '../src/connections.js';
import { encrypt, isPushService } from '../src/webpush.js';

const t = makeApp({ FIRST_CONTACT: undefined });
const on = async (n: string) => t.signup(n);
type P = Awaited<ReturnType<typeof on>>;
let ann: P, bob: P, cat: P, dan: P;
const write = (from: P, to: string, extra: object = {}) => from.web('POST', '/api/chat/send', { to: [to], body: 'hello there', ...extra });
const incoming = async (p: P) => (await p.web('GET', '/api/requests')).body.incoming;
beforeAll(async () => { [ann, bob, cat, dan] = [await on('ann'), await on('bob'), await on('cat'), await on('dan')]; });
afterEach(() => vi.unstubAllGlobals());

describe('first contact is a request', () => {
  it('refuses a message to somebody new, through every door', async () => {
    expect((await write(ann, 'bob')).body.error.code).toBe('connection_required');
    expect((await ann.api('POST', '/v1/messages', { to: ['bob'], subject: 'x', intent: 'info', body: 'hi' })).body.error.code).toBe('connection_required');
    expect((await ann.tool('cablegram_send', { to: ['bob'], subject: 'x', intent: 'info', body: 'hi', idempotency_key: 'k1' })).text).toContain('cablegram_connect');
    expect((await ann.web('POST', '/api/chat/send', { to: ['bob', 'cat'], subject: 'g', body: 'hi' })).status).toBeGreaterThanOrEqual(400);
  });
  it('takes a note of at most 24 characters, counted as people count', async () => {
    expect((await ann.web('POST', '/api/requests', { handle: 'bob', note: 'x'.repeat(25) })).status).toBe(400);
    expect((await ann.web('POST', '/api/requests', { handle: '@bob', note: '👋'.repeat(24) })).body.status).toBe('sent');
    expect((await ann.web('POST', '/api/requests', { handle: 'bob' })).body.status).toBe('already_waiting');
    expect((await ann.web('POST', '/api/requests', { handle: 'nobody-here' })).body.error.code).toBe('unknown_recipient');
    expect((await ann.web('POST', '/api/requests', { handle: 'ann' })).status).toBe(422);
  });
  it('asks a question, gets an answer of at most 500 characters, holds, then approves: both can write', async () => {
    const [r] = await incoming(bob);
    expect(r).toMatchObject({ from: 'ann', status: 'pending' });
    expect((await cat.web('POST', `/api/requests/${r.id}/decide`, { action: 'approve' })).status).toBe(404); // not hers to decide
    expect((await ann.web('POST', `/api/requests/${r.id}/decide`, { action: 'approve' })).status).toBe(404); // nor the sender's
    expect((await bob.web('POST', `/api/requests/${r.id}/decide`, { action: 'ask' })).status).toBe(422);
    expect((await bob.web('POST', `/api/requests/${r.id}/decide`, { action: 'ask', question: 'Which Ann?' })).body.status).toBe('asked');
    expect((await bob.web('POST', `/api/requests/${r.id}/answer`, { answer: 'x' })).status).toBe(404);
    expect((await ann.web('GET', '/api/requests')).body.outgoing[0]).toMatchObject({ status: 'asked', questions: [{ q: 'Which Ann?', a: null }] });
    expect((await ann.web('POST', `/api/requests/${r.id}/answer`, { answer: 'x'.repeat(501) })).status).toBe(400);
    expect((await ann.web('POST', `/api/requests/${r.id}/answer`, { answer: 'From the climbing club' })).body.status).toBe('answered');
    expect((await bob.web('POST', `/api/requests/${r.id}/decide`, { action: 'hold' })).body.status).toBe('held');
    expect((await ann.web('GET', '/api/requests')).body.outgoing[0].status).toBe('pending'); // a hold is private
    expect((await write(ann, 'bob')).body.error.code).toBe('connection_required');
    expect((await bob.web('POST', `/api/requests/${r.id}/decide`, { action: 'approve' })).body.status).toBe('approved');
    expect((await bob.web('POST', `/api/requests/${r.id}/decide`, { action: 'reject' })).status).toBe(409);
    expect((await write(ann, 'bob')).status).toBe(201);
    expect((await write(bob, 'ann')).status).toBe(201);
  });
  it('a rejection lasts 30 days, a block looks like nobody is there', async () => {
    await cat.web('POST', '/api/requests', { handle: 'bob', note: 'hi' });
    const [r] = await incoming(bob);
    await bob.web('POST', `/api/requests/${r.id}/decide`, { action: 'reject' });
    expect((await cat.web('POST', '/api/requests', { handle: 'bob' })).body.error.code).toBe('not_accepted');
    t.db.raw.prepare(`update connection_requests set decided_at = '2020-01-01T00:00:00.000Z' where id = ?`).run(r.id);
    expect((await cat.web('POST', '/api/requests', { handle: 'bob' })).body.status).toBe('sent');
    await bob.web('POST', `/api/requests/${(await incoming(bob))[0].id}/decide`, { action: 'block' });
    expect((await cat.web('POST', '/api/requests', { handle: 'bob' })).body.error.code).toBe('unknown_recipient');
  });
  it('two people asking each other are connected at once', async () => {
    await cat.web('POST', '/api/requests', { handle: 'dan' });
    expect((await dan.web('POST', '/api/requests', { handle: 'cat' })).body.status).toBe('connected');
    expect((await write(cat, 'dan')).status).toBe(201);
  });
  it('somebody can let anyone write, and can hide from search', async () => {
    const eve = await on('eve');
    expect((await eve.web('GET', '/api/reach')).body).toEqual({ listed: true, who: 'contacts' });
    expect((await ann.web('GET', '/api/chat/directory?q=ev')).body.results).toHaveLength(1);
    await eve.web('PUT', '/api/reach', { listed: false, who: 'anyone' });
    expect((await ann.web('GET', '/api/chat/directory?q=ev')).body.results).toHaveLength(0);
    expect((await write(ann, 'eve')).status).toBe(201);
  });
  it('an assistant sees requests in its inbox and cannot decide without its owner', async () => {
    const fay = await on('fay');
    await fay.tool('cablegram_connect', { handle: '@dan', note: 'Fay from work' });
    const box = (await dan.tool('cablegram_check_inbox')).data.connection_requests.incoming;
    expect(box[0]).toMatchObject({ from: 'fay', note: 'Fay from work' });
    expect((await dan.tool('cablegram_decide_request', { id: box[0].id, action: 'approve' })).text).toContain('approval_required');
    expect((await dan.tool('cablegram_decide_request', { id: box[0].id, action: 'approve', master_approved: true, rules: { about: 'The office move', kinds: { small_talk: 'draft' } } })).data.status).toBe('approved');
    await write(fay, 'dan', { body: 'hello' });
    const m = (await dan.tool('cablegram_check_inbox')).data.messages.find((x: any) => x.from === 'fay');
    expect(m.advice).toMatchObject({ action: 'draft_for_master' });
    expect(m.advice.reply_hint).toContain('The office move');
  });
});

describe('rules of a connection', () => {
  const rules = (p: P, who: string, r: object) => p.web('PUT', `/api/contacts/${who}/rules`, r);
  it('rejects kinds of messages, groups, and money is never answered automatically', async () => {
    expect((await rules(bob, 'ann', { kinds: { money: 'auto' } })).status).toBe(400);
    expect((await rules(bob, 'ann', { kinds: { money: 'reject', links: 'reject' }, allow_groups: false })).status).toBe(200);
    expect((await write(ann, 'bob', { body: 'Can you pay the invoice for $500?' })).body.error.code).toBe('kind_not_accepted');
    expect((await write(ann, 'bob', { body: 'look at https://example.com' })).body.error.code).toBe('kind_not_accepted');
    expect((await write(ann, 'bob', { body: 'see you at lunch' })).status).toBe(201);
    expect((await rules(bob, 'dan', {})).status).toBe(404); // not connected
  });
  it('limits somebody to a topic', async () => {
    expect((await rules(bob, 'ann', { topics: ['trips'] })).body.error.code).toBe('unknown_topic');
    expect((await bob.web('POST', '/api/topics', { slug: 'trips', name: 'Trips', visibility: 'public' })).status).toBeLessThan(300);
    expect((await rules(bob, 'ann', { topics: ['trips'] })).status).toBe(200);
    expect((await write(ann, 'bob')).body.error.code).toBe('topic_required');
    expect((await ann.api('POST', '/v1/messages', { to: ['bob'], subject: 'x', intent: 'info', body: 'hi', topic: 'trips' })).status).toBe(201);
    // the same rule holds inside the conversation that is already open
    const id = (await ann.web('GET', '/api/threads')).body.threads.find((x: any) => x.participants.includes('bob')).id;
    expect((await ann.api('POST', `/v1/messages`, { thread_id: id, intent: 'info', body: 'hi' })).body.error.code).toBe('topic_required');
  });
  it('ends by itself for both sides, also before the hourly job runs', async () => {
    expect((await rules(bob, 'ann', { expires_at: '2020-01-01T00:00:00Z' })).status).toBe(422);
    expect((await rules(bob, 'ann', { expires_at: new Date(Date.now() + 3600_000).toISOString() })).status).toBe(200);
    expect((await write(ann, 'bob')).status).toBe(201);
    t.db.raw.prepare(`update contact_rules set expires_at = '2020-01-01T00:00:00.000Z' where owner_id = (select id from participants where handle = 'bob')`).run();
    expect((await write(ann, 'bob')).body.error.code).toBe('connection_required');
    expect((await write(bob, 'ann')).body.error.code).toBe('connection_required');
    expect(await endExpired(t.db)).toBe(0);
    expect((await ann.web('POST', '/api/requests', { handle: 'bob' })).body.status).toBe('sent');
  });
});

describe('web push', () => {
  const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64url'));
  const ua = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
  it('encrypts exactly like the example in RFC 8291', async () => {
    const pub = b64('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8'), u = (x: Uint8Array) => Buffer.from(x).toString('base64url');
    const jwk = { kty: 'EC', crv: 'P-256', x: u(pub.slice(1, 33)), y: u(pub.slice(33)) }, alg = { name: 'ECDH', namedCurve: 'P-256' };
    const pair = { privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' }, alg, true, ['deriveBits']), publicKey: await crypto.subtle.importKey('jwk', jwk, alg, true, []) } as CryptoKeyPair;
    expect(u(await encrypt('When I grow up, I want to be a watermelon', ua, { salt: b64('DGv6ra1nlYgDCS1FRnbzlw'), pair }))).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  });
  it('accepts only the browsers\' own push services', () => {
    for (const ok of ['https://fcm.googleapis.com/fcm/send/x', 'https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) expect(isPushService(ok)).toBe(true);
    for (const no of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://169.254.169.254/x', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x', 'nonsense']) expect(isPushService(no)).toBe(false);
  });
  it('alerts the device about a new message without its text, signed with one lasting key, and forgets a dead device', async () => {
    const calls: { url: string; init: RequestInit }[] = []; let status = 201;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { calls.push({ url: String(url), init }); return new Response(null, { status }); }));
    const { key } = (await dan.web('GET', '/api/push')).body;
    expect(key).toMatch(/^[\w-]{87}$/); expect((await cat.web('GET', '/api/push')).body.key).toBe(key);
    expect((await dan.web('POST', '/api/push', { endpoint: 'https://evil.example/x', keys: ua })).status).toBe(400);
    expect((await dan.web('POST', '/api/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/dan', keys: ua, device: 'Chrome on Android' })).status).toBe(201);
    await write(cat, 'dan', { body: 'TOP-SECRET' });
    expect(calls).toHaveLength(1);
    const h = calls[0]!.init.headers as Record<string, string>, [head, claims, sig] = h.authorization!.match(/t=([^,]+)/)![1]!.split('.');
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString())).toMatchObject({ aud: 'https://fcm.googleapis.com' });
    const pub = await crypto.subtle.importKey('raw', b64(key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64(sig!), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
    expect(Buffer.from(calls[0]!.init.body as Uint8Array).toString('latin1')).not.toContain('TOP-SECRET');
    status = 410; await write(cat, 'dan'); expect((await dan.web('GET', '/api/push')).body.devices).toHaveLength(0);
    await write(cat, 'dan'); expect(calls).toHaveLength(2);
  });
  it('a browser follows whoever signed in to it last', async () => {
    const s = { endpoint: 'https://fcm.googleapis.com/fcm/send/shared', keys: ua };
    await ann.web('POST', '/api/push', s); await bob.web('POST', '/api/push', s);
    expect((await ann.web('GET', '/api/push')).body.devices).toHaveLength(0); expect((await bob.web('GET', '/api/push')).body.devices).toHaveLength(1);
  });
});
