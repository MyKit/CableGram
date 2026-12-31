/**
 * How an email looks. Callers give the parts (title, paragraphs, code, button, details); this file makes both the plain text and
 * the HTML from them, so the two always say the same. Tables and inline styles, because mail apps ignore most of the rest.
 */
export interface MailParts {
  title?: string;
  /** Paragraphs before the code and the button. */
  intro?: string[];
  /** A one-time code, shown large. */
  code?: string;
  codeNote?: string;
  action?: { label: string; url: string; note?: string };
  /** Short facts in two columns, such as who asked and when. */
  facts?: [string, string][];
  steps?: { title: string; items: { label: string; url?: string; text: string }[] };
  /** Paragraphs at the end: what to do if this was not you. */
  outro?: string[];
  /** Shown beside the subject in the inbox. */
  preview?: string;
}
export interface MailLook { name: string; color: string; tagline: string; logo?: string; site?: string; support?: string; company?: string; links?: { label: string; url: string }[] }

export function mailText(m: MailParts): string {
  return [
    m.title, ...(m.intro ?? []), m.code ? `Your code: ${m.code}${m.codeNote ? `\n${m.codeNote}` : ''}` : '',
    m.action ? `${m.action.label}: ${m.action.url}${m.action.note ? `\n${m.action.note}` : ''}` : '',
    (m.facts ?? []).map(([k, v]) => `${k}: ${v}`).join('\n'),
    m.steps ? `${m.steps.title}\n${m.steps.items.map((s) => `- ${s.label}: ${s.text}${s.url ? ` ${s.url}` : ''}`).join('\n')}` : '', ...(m.outro ?? []),
  ].filter(Boolean).join('\n\n');
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const INK = '#0b1f2a', SOFT = '#5d7280', LINE = '#e2eaee', TINT = '#eef4f7';

export function mailHtml(m: MailParts & { text: string }, look: MailLook): string {
  const a = (url: string, label: string, style = '') => `<a href="${esc(url)}" style="color:${look.color};font-weight:600;${style}">${esc(label)}</a>`;
  // "Label: https://..." becomes a link called Label; a bare address is shown as the site's name. Nobody has to read a token.
  const rich = (s: string) => s.split(/((?:[^\n:]{3,60}: ?\n?)?https?:\/\/[^\s<]+)/g).map((x, i) => { if (i % 2 === 0) return esc(x).replace(/\n/g, '<br>'); const n = x.search(/https?:\/\//), url = x.slice(n).replace(/[).,]+$/, ''), label = x.slice(0, n).replace(/:\s*$/, '').trim(); let host = url; try { host = new URL(url).host; } catch { /* shown as written */ } return a(url, label || host) + esc(x.slice(n + url.length)); }).join('');
  const p = (s: string, style = '') => `<p style="margin:0 0 14px;${style}">${rich(s)}</p>`;
  const parts = !!(m.title || m.intro || m.code || m.action);
  const body = parts ? [
    m.title ? `<h1 style="margin:0 0 12px;font-size:23px;line-height:1.3;color:${INK}">${esc(m.title)}</h1>` : '', ...(m.intro ?? []).map((s) => p(s)),
    m.code ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0"><tr><td align="center" style="background:${TINT};border:1px solid ${LINE};border-radius:14px;padding:20px 12px"><div style="font:700 34px/1.2 ui-monospace,Menlo,Consolas,monospace;letter-spacing:9px;padding-left:9px;color:${INK}">${esc(m.code)}</div>${m.codeNote ? `<div style="margin-top:8px;font-size:13px;color:${SOFT}">${esc(m.codeNote)}</div>` : ''}</td></tr></table>` : '',
    m.action ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:20px 0 ${m.action.note ? 8 : 22}px"><tr><td bgcolor="${look.color}" style="border-radius:10px"><a href="${esc(m.action.url)}" style="display:inline-block;padding:12px 24px;color:#ffffff;font-weight:600;text-decoration:none;border-radius:10px">${esc(m.action.label)}</a></td></tr></table>${m.action.note ? p(m.action.note, `font-size:13px;color:${SOFT};margin-bottom:22px`) : ''}` : '',
    m.facts?.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border-top:1px solid ${LINE};font-size:14px">${m.facts.map(([k, v]) => `<tr><td style="padding:9px 12px 9px 0;border-bottom:1px solid ${LINE};color:${SOFT};white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:9px 0;border-bottom:1px solid ${LINE};color:${INK};word-break:break-word">${esc(v)}</td></tr>`).join('')}</table>` : '',
    m.steps ? `<p style="margin:0 0 8px;font-weight:700">${esc(m.steps.title)}</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;font-size:15px">${m.steps.items.map((s, i) => `<tr><td width="34" style="padding:7px 0;vertical-align:top"><div style="width:22px;height:22px;border-radius:11px;background:${TINT};color:${look.color};font:700 12px/22px Arial,sans-serif;text-align:center">${i + 1}</div></td><td style="padding:7px 0">${s.url ? a(s.url, s.label) : `<b>${esc(s.label)}</b>`}<br><span style="color:${SOFT};font-size:14px">${esc(s.text)}</span></td></tr>`).join('')}</table>` : '',
    ...(m.outro ?? []).map((s) => p(s, `font-size:14px;color:${SOFT}`)),
  ].join('') : m.text.trim().split(/\n{2,}/).map((s) => p(s)).join('');
  const preview = m.preview ? `<div style="display:none;max-height:0;overflow:hidden">${esc(m.preview)}${'&#8199;&#65279;'.repeat(40)}</div>` : '';
  const head = `${look.logo ? `<img src="${esc(look.logo)}" width="36" height="36" alt="" style="display:inline-block;vertical-align:middle;border-radius:9px;margin-right:10px">` : ''}<span style="vertical-align:middle;font-size:19px;font-weight:700;color:${INK}">${esc(look.name)}</span>`;
  const foot = [
    look.support ? `Questions? Write to <a href="mailto:${esc(look.support)}" style="color:${SOFT}">${esc(look.support)}</a>.` : '',
    (look.links ?? []).map((l) => `<a href="${esc(l.url)}" style="color:${SOFT}">${esc(l.label)}</a>`).join(' &nbsp;&middot;&nbsp; '),
    esc(look.company ?? ''),
  ].filter(Boolean).join('<br>');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head><body style="margin:0;padding:0;background:#f4f7f8">${preview}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f4f7f8"><tr><td align="center" style="padding:28px 12px;font:16px/1.55 -apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:${INK}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;text-align:left"><tr><td style="padding:0 4px 16px">${look.site ? `<a href="${esc(look.site)}" style="text-decoration:none">${head}</a>` : head}</td></tr>
<tr><td bgcolor="#ffffff" style="background:#ffffff;border-top:4px solid ${look.color};border-radius:14px;padding:30px 28px 18px">${body}</td></tr>
<tr><td align="center" style="padding:18px 12px 0;font-size:13px;line-height:1.7;color:${SOFT}"><b>${esc(look.tagline)}</b><br>${foot}</td></tr></table></td></tr></table></body></html>`;
}
