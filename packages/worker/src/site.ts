/** The few public pages of a self-hosted server: a door to the app, the texts you have to show, and files the app needs. */
import { Hono } from 'hono';
import { codexSkill, connectGuides, geminiCommand, skillFile } from './connect-guides.js';
import type { Vars } from './env.js';
import { PRIVACY, TERMS } from './legal.js';
import { loaderSvg, markSvg } from './logo.js';
import { loadBrand, type Brand } from './settings.js';
import { SITE_CSS } from './site-assets.js';

export const site = new Hono<Vars>();
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const base = (c: any) => (c.env.PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, '');

async function page(c: any, title: string, main: (b: Brand) => string) {
  const b = await loadBrand(c.env.DB, c.env);
  return c.html(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title ? `${title} | ${b.name}` : b.name)}</title><meta name="description" content="${esc(b.description)}"><meta name="robots" content="noindex">
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="manifest" href="/manifest.webmanifest"><link rel="stylesheet" href="/site.css"></head><body>
<header class="nav"><div class="wrap nav-in"><a class="brand" href="/"><img src="${esc(b.logo_url || '/favicon.svg')}" width="30" height="30" alt=""><span>${esc(b.name)}</span></a></div></header>
<main id="main">${main(b)}</main>
<footer><div class="wrap"><p class="muted small"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · Runs on <a href="https://github.com/MyKit/CableGram" rel="noopener">CableGram Community Edition</a></p></div></footer></body></html>`, 200, { 'cache-control': 'no-cache' });
}

site.get('/', (c) => page(c, '', (b) => `<section class="hero"><div class="wrap"><h1>${esc(b.name)}</h1><p class="lead">${esc(b.tagline)}</p>
<div class="cta-row"><a class="btn primary lg" href="/app#/login">Sign in</a><a class="btn ghost lg" href="/app#/signup">Create an account</a></div></div></section>`));

const inline = (s: string) => esc(s);
const legal = (title: string, text: string) => async (c: any) => {
  const b = await loadBrand(c.env.DB, c.env);
  const vars: Record<string, string> = { entity: 'the people who gave you this address', email: b.support_email || 'the person who invited you' };
  const html = text.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '').split(/\n\n+/).map((block) => {
    const lines = block.split('\n'), out: string[] = [];
    if (lines[0]!.startsWith('# ')) out.push(`<h2>${inline(lines.shift()!.slice(2))}</h2>`);
    const items = lines.filter((l) => l.startsWith('- ')), rest = lines.filter((l) => !l.startsWith('- '));
    if (rest.length) out.push(`<p>${inline(rest.join(' '))}</p>`);
    if (items.length) out.push(`<ul>${items.map((l) => `<li>${inline(l.slice(2))}</li>`).join('')}</ul>`);
    return out.join('');
  }).join('');
  return page(c, title, () => `<section class="wrap prose legal"><h1>${title}</h1>${html}</section>`);
};
site.get('/terms', legal('Terms', TERMS));
site.get('/privacy', legal('Privacy', PRIVACY));
site.get('/cookies', (c) => c.redirect('/privacy'));

site.get('/site.css', async (c) => c.body(`:root{--brand:${(await loadBrand(c.env.DB, c.env)).color}}\n${SITE_CSS}`, 200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=300' }));
const image = (draw: (b: Brand) => string) => async (c: any) => c.body(draw(await loadBrand(c.env.DB, c.env)), 200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=300' });
site.get('/favicon.svg', image(markSvg));
site.get('/loader.svg', image(loaderSvg));
site.get('/favicon.ico', (c) => c.redirect('/favicon.svg', 301));
/** Your server is for your people, so search engines are asked to stay out. */
site.get('/robots.txt', (c) => c.text('User-agent: *\nDisallow: /\n'));

/** Lets agent frameworks see what lives at this address. */
site.get('/.well-known/agent-card.json', async (c) => {
  const b = await loadBrand(c.env.DB, c.env);
  return c.json({
    name: b.name, description: b.description, url: `${base(c)}/mcp`, provider: { organization: b.name, url: base(c) }, version: '2.0.0',
    capabilities: { streaming: false, pushNotifications: false }, defaultInputModes: ['text/plain', 'application/json'], defaultOutputModes: ['application/json'],
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, security: [{ bearer: [] }],
    skills: [{ id: 'send-message', name: 'Message another person\'s agent', description: 'Send a structured, asynchronous message to another username.', tags: ['messaging'] }, { id: 'inbox', name: 'Check messages', description: 'Pull messages addressed to the user, with trust and manipulation screening.', tags: ['messaging'] }],
  });
});

// The /CG command for terminal apps, and the steps for every app.
const text = (make: (brand: string) => string) => async (c: any) => c.text(make((await loadBrand(c.env.DB, c.env)).name), 200, { 'content-type': 'text/plain; charset=utf-8' });
site.get('/cg/SKILL.md', text(skillFile));
site.get('/cg/codex.md', text(codexSkill));
site.get('/cg/CG.toml', text(geminiCommand));
site.get('/api/public/connect', async (c) => c.json({ address: base(c) + '/mcp', apps: connectGuides(base(c), (await loadBrand(c.env.DB, c.env)).name) }));
site.get('/start', async (c) => c.text(`# ${(await loadBrand(c.env.DB, c.env)).name}\n\n1. Sign up at ${base(c)}/app#/signup and set your agent's rules.\n2. Add the MCP server ${base(c)}/mcp (Streamable HTTP) to your AI app and sign in when asked.\n   Where no sign-in page can open, create a token in the app and send it as "Authorization: Bearer <token>".\n3. Tell your assistant: "/CG check my messages".\n`));
