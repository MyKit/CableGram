/** Admin console > Email: the log, the templates with preview and test, reminders and letters. The mailbox itself is in email.ts. */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Vars } from './env.js';
import { hit } from './db.js';
import { stopLine, stopToken } from './digest.js';
import { composeMail, renderMail, sendEmail, sendTemplate, wordsOf } from './email.js';
import { TEMPLATES, type Template, type Words, placeholders, templateOf } from './mail-templates.js';
import { loadReminders, saveReminders } from './mail-reminders.js';
import { isSelfHosted } from './settings.js';
import { mailText } from './mail-html.js';
import { HttpError, nowIso, parseJson, superadmins, untilNext } from './util.js';

export const mailCenter = new Hono<Vars>();
const body = async (c: any) => c.req.json().catch(() => ({}));
const line = (max: number) => z.string().trim().max(max).transform((s) => s.replace(/[\r\n]+/g, ' '));
const WordsInput = z.object({ subject: line(200).pipe(z.string().min(1, 'write a subject')), title: line(200).default(''), intro: z.array(z.string().trim().max(2000)).max(10).transform((a) => a.filter(Boolean)), button: line(40).default(''), outro: z.array(z.string().trim().max(2000)).max(10).default([]).transform((a) => a.filter(Boolean)) });
const ALWAYS = ['brand', 'site', 'support'];
const need = (key: string): Template => { const t = templateOf(key); if (!t) throw new HttpError(404, 'not_found', 'no such template'); return t; };
function checked(t: Template, raw: unknown): Words {
  const w = WordsInput.parse(raw), bad = placeholders(w).filter((k) => !ALWAYS.includes(k) && !Object.hasOwn(t.vars, k));
  if (bad.length) throw new HttpError(422, 'unknown_placeholder', `this email has no {{${bad[0]}}}. You can use: ${[...ALWAYS, ...Object.keys(t.vars)].map((k) => `{{${k}}}`).join(' ')}`);
  return w;
}

mailCenter.get('/api/admin/mail/log', async (c) => {
  const f = z.object({ status: z.enum(['', 'sent', 'failed', 'off']).default(''), kind: z.string().max(40).default(''), q: z.string().max(100).default(''), before: z.string().max(40).default('') }).parse(c.req.query());
  const [rows, sums] = await Promise.all([
    c.env.DB.prepare(`select id, at, kind, to_email, cc, account_id, subject, status, error from mail_log where (?1 = '' or status = ?1) and (?2 = '' or kind = ?2) and (?3 = '' or instr(lower(to_email), lower(?3)) > 0 or instr(lower(cc), lower(?3)) > 0) and (?4 = '' or at < ?4) order by at desc limit 51`).bind(f.status, f.kind, f.q.trim(), f.before).all<any>(),
    c.env.DB.prepare(`select status, count(*) as n from mail_log where at > ?1 group by status`).bind(new Date(Date.now() - 7 * 86400_000).toISOString()).all<{ status: string; n: number }>(),
  ]);
  return c.json({ log: rows.results.slice(0, 50).map((r) => ({ ...r, label: templateOf(r.kind)?.label ?? ({ test: 'Test' } as Record<string, string>)[r.kind] ?? r.kind })), more: rows.results.length > 50, week: Object.fromEntries(sums.results.map((r) => [r.status, r.n])) });
});

mailCenter.get('/api/admin/mail/templates', async (c) => {
  const own = new Map((await c.env.DB.prepare(`select key, words, updated_at, updated_by from mail_templates`).all<any>()).results.map((r) => [r.key, r]));
  return c.json({ always: ALWAYS, admins: [...new Set([String(c.get('email')).toLowerCase(), ...superadmins(c.env)])], templates: TEMPLATES.map((t) => {
    const { subject, title, intro, button, outro } = t, builtin = { subject, title, intro, button, outro }, o = own.get(t.key);
    return { key: t.key, group: t.group, label: t.label, when: t.when, letter: !!t.letter, vars: t.vars, must: t.must ?? [], builtin, words: o ? parseJson<Words>(o.words, builtin) : builtin, changed: o ? { at: o.updated_at, by: o.updated_by } : null };
  }) });
});
mailCenter.put('/api/admin/mail/templates/:key', async (c) => {
  const t = need(c.req.param('key')), w = checked(t, await body(c));
  await c.env.DB.prepare(`insert into mail_templates (key, words, updated_at, updated_by) values (?1,?2,?3,?4) on conflict (key) do update set words = excluded.words, updated_at = excluded.updated_at, updated_by = excluded.updated_by`).bind(t.key, JSON.stringify(w), nowIso(), c.get('email')).run();
  return c.json({ ok: true });
});
/** Back to the built-in words. */
mailCenter.delete('/api/admin/mail/templates/:key', async (c) => { await c.env.DB.prepare(`delete from mail_templates where key = ?1`).bind(need(c.req.param('key')).key).run(); return c.json({ ok: true }); });

const sampleMail = async (env: any, t: Template, draft?: Words) => {
  const { action, ...extra } = t.sample;
  return composeMail(env, t.key, t.vars, { ...extra, ...(action ? { actionUrl: env.PUBLIC_URL || action.url, actionNote: action.note } : {}) }, draft);
};
/** Shown inside a frame. It has a policy of its own, because emails need inline styles and nothing else here does. */
mailCenter.get('/api/admin/mail/preview/:key', async (c) => {
  const t = need(c.req.param('key')), d = c.req.query('draft'), draft = d ? checked(t, parseJson(d.slice(0, 60_000), {})) : undefined, m = await sampleMail(c.env, t, draft);
  return c.html(await renderMail(c.env, { ...m, to: '', text: mailText(m) }), 200, { 'cache-control': 'private, no-store', 'content-security-policy': "default-src 'none'; img-src 'self' https:; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox" });
});
/** Only to the administrator's own address, so the console cannot be used to mail strangers. */
mailCenter.post('/api/admin/mail/templates/:key/test', async (c) => {
  if (!(await hit(c.env.DB, `mailtest:${c.get('accountId')}`, 15, 3600))) throw new HttpError(429, 'too_many_requests', 'too many tests; wait a little', untilNext(3600));
  const t = need(c.req.param('key')), b = await body(c), m = await sampleMail(c.env, t, b?.words ? checked(t, b.words) : undefined);
  return c.json({ ok: await sendEmail(c.env, { ...m, subject: `[Test] ${m.subject}`, to: c.get('email'), kind: 'test' }), to: c.get('email') });
});

mailCenter.get('/api/admin/mail/reminders', async (c) => c.json({ reminders: await loadReminders(c.env.DB), self_hosted: isSelfHosted(c.env) }));
mailCenter.put('/api/admin/mail/reminders', async (c) => c.json({ reminders: await saveReminders(c.env.DB, await body(c)) }));

/** A letter to chosen customers, one email each, so nobody sees who else got it. */
mailCenter.post('/api/admin/mail/letters', async (c) => {
  const b = z.object({ key: z.string(), usernames: z.array(z.string().trim().toLowerCase().transform((s) => s.replace(/^@/, ''))).min(1, 'choose at least one person').max(50), copy_to: z.string().trim().toLowerCase().max(254).default('') }).parse(await body(c));
  const t = need(b.key), db = c.env.DB;
  if (!t.letter) throw new HttpError(422, 'not_a_letter', 'this email is sent by the platform itself');
  if (t.key === 'announcement' && !(await wordsOf(db, t.key))) throw new HttpError(422, 'not_written', 'write and save the news first');
  if (!(await hit(db, 'letters', 10, 3600))) throw new HttpError(429, 'too_many_requests', 'ten letters an hour; try again later', untilNext(3600));
  const names = [...new Set(b.usernames)];
  const people = (await db.prepare(`select a.id, a.email, p.handle, p.display_name, exists (select 1 from mail_optout o where o.account_id = a.id) as out from participants p join accounts a on a.id = p.account_id where p.kind <> 'service' and p.disabled = 0 and p.handle in (${names.map((_, i) => `?${i + 1}`).join(',')})`).bind(...names).all<any>()).results;
  const missing = names.filter((n) => !people.some((p) => p.handle === n));
  if (missing.length) throw new HttpError(422, 'unknown_recipient', `no customer called ${missing.join(', ')}`);
  const sent: string[] = [], failed: string[] = [], skipped: string[] = [], copy = b.copy_to && [...superadmins(c.env), String(c.get('email')).toLowerCase()].includes(b.copy_to) ? [b.copy_to] : [];
  for (const p of people) {
    if (p.out && t.must?.includes('stop')) { skipped.push(p.handle); continue; }
    const ok = await sendTemplate(c.env, t.key, p.email, { accountId: p.id, path: '/app', cc: copy.filter((x) => x !== p.email), vars: { name: p.display_name || p.handle, stop: t.must?.includes('stop') ? stopLine(c.env, await stopToken(db, p.id)) : '' } });
    (ok ? sent : failed).push(p.handle);
  }
  return c.json({ sent, failed, skipped });
});
