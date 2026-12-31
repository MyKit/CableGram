/** The look of the few public pages. --brand comes from the settings. */
export const SITE_CSS = `
:root{--ink:#0b1f2a;--ink-2:#2f4652;--muted:#526a78;--bg:#f5f8f9;--surface:#fff;--line:#dbe5e9;--line-2:#bfced5;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--ink:#e8f0f3;--ink-2:#c4d3da;--muted:#93a9b5;--bg:#0a161d;--surface:#10202a;--line:#213844;--line-2:#37525f;color-scheme:dark}a{color:color-mix(in srgb,var(--brand) 45%,#d9f4fb)}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;flex-direction:column;font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:var(--ink);background:var(--bg)}
main{flex:1}.wrap{max-width:860px;margin:0 auto;padding-inline:24px}.muted{color:var(--muted)}.small{font-size:13.5px}
:where(a){color:var(--brand)}:focus-visible{outline:2px solid var(--brand);outline-offset:3px;border-radius:4px}
.nav{border-bottom:1px solid var(--line)}.nav-in{display:flex;align-items:center;height:64px}.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:19px;color:var(--ink);text-decoration:none}
.hero{padding:88px 0 56px}h1{font-size:clamp(32px,5vw,46px);line-height:1.1;letter-spacing:-.03em;margin:0 0 14px}h2{font-size:22px;margin:32px 0 6px}.lead{font-size:19px;color:var(--ink-2);margin:0}
.cta-row{display:flex;gap:12px;margin-top:28px;flex-wrap:wrap}.btn{display:inline-flex;align-items:center;min-height:48px;padding:10px 20px;border-radius:9px;border:1px solid transparent;font-weight:600;text-decoration:none}
.btn.primary{background:var(--brand);color:#fff}.btn.ghost{background:var(--surface);border-color:var(--line-2);color:var(--ink)}
.legal{padding-block:48px}footer{border-top:1px solid var(--line);padding-block:14px}
`;
