/**
 * The CableGram mark: a C that becomes a G when the message (orange) arrives as its bar. It also reads as a power button.
 * Another brand name gets its first letter instead (self-hosted, renamed).
 */
export const SIGNAL = '#ff7a4d';

const C = 'M45.75 19.62A18.5 18.5 0 1 0 45.31 44.85', BAR = 'M48 33H36.5';

export const isOurs = (name: string) => name.trim().toLowerCase() === 'cablegram';
const xml = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const svg = (color: string, inner: string, rx = 15) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="${rx}" fill="${xml(color)}"/>${inner}</svg>`;
const letter = (name: string, extra = '') => `<text x="32" y="43" font-family="Arial,Helvetica,sans-serif" font-size="34" font-weight="700" text-anchor="middle" fill="#fff">${xml([...name][0]?.toUpperCase() ?? '')}${extra}</text>`;
const line = (d: string, color: string, extra = '') => `<path d="${d}" fill="none" stroke="${color}" stroke-width="7.4" stroke-linecap="round" stroke-linejoin="round"${extra ? `>${extra}</path>` : '/>'}`;

/** The picture inside the tile, for pages that draw the mark inline. */
export const markInner = line(C, '#fff') + line(BAR, SIGNAL);
export const markSvg = (b: { name: string; color: string }) => svg(b.color, isOurs(b.name) ? markInner : letter(b.name));
/** For home screens: they cut their own corners and may crop up to a fifth, so the tile is full and the mark a little smaller. */
export const iconSvg = (b: { name: string; color: string }) => svg(b.color, isOurs(b.name) ? `<g transform="translate(2.88 2.88) scale(.91)">${markInner}</g>` : letter(b.name), 0);

/** The mark at work: a message runs round the C and becomes the bar of the G. SMIL, so it runs inside an <img>. */
const t = 'dur="1.8s" repeatCount="indefinite"';
const run = `<circle r="3.2" fill="${SIGNAL}"><animateMotion ${t} calcMode="linear" keyPoints="0;1;1" keyTimes="0;.62;1" path="${C}L48 33"/><animate attributeName="r" ${t} values="0;3.2;3.2;0;0" keyTimes="0;.08;.6;.68;1"/></circle>`;
const bar = line(BAR, SIGNAL, `<animate attributeName="opacity" ${t} values="0;0;1;1;0" keyTimes="0;.6;.66;.92;1"/>`);
export const loaderSvg = (b: { name: string; color: string }) =>
  svg(b.color, isOurs(b.name) ? line(C, '#fff') + run + bar : letter(b.name, '<animate attributeName="opacity" dur="1.4s" repeatCount="indefinite" values="1;.35;1"/>'));
