const family = "system-ui,sans-serif";
const headingSize = "18px";
const tabHeadingFont = `bold ${headingSize} ${family}`;
const tabBodyFont = `14px ${family}`;
const tabLayout = {
  body: "margin:0;display:grid;place-items:center;height:100vh",
  row: "display:flex;align-items:center;justify-content:center;gap:8px",
  help: "line-height:1.5;word-break:keep-all",
};

function tabMain(content) {
  const logo = '<svg width="64" height="64" viewBox="0 0 256 256" role="img" aria-label="Wink" style="display:block;margin:0 auto 20px"><defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1f2747"/><stop offset="1" stop-color="#0a0e19"/></linearGradient></defs><rect x="12" y="12" width="232" height="232" rx="54" fill="url(#tile)" stroke="#323b5c" stroke-width="3"/><path d="M72 86 L122 128 L72 170" fill="none" stroke="#ff4d9d" stroke-width="28" stroke-linecap="round" stroke-linejoin="round"/><rect x="146" y="156" width="52" height="28" rx="14" fill="#ffd447"/></svg>';
  return `<main style="max-width:440px;padding:32px;text-align:center">${logo}${content}</main>`;
}

// `checked` defaults to on when there is a heading, which is the open-PC tab. Google passes false when sign-in did not finish.
function handOffPage({ lang = "en", heading = "", help = "", checked, next }) {
  const escape = (value) => String(value).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const check = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style="flex:none"><circle cx="12" cy="12" r="11" fill="#16a34a"/><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const mark = (checked ?? Boolean(heading)) ? check : "";
  const helpStyle = `margin:0;color:#a1a1aa;${tabLayout.help}`;
  const message = heading
    ? `<h1 style="margin:0 0 10px;font-size:${headingSize};${tabLayout.row}">${mark}${escape(heading)}</h1><p style="${helpStyle}">${escape(help)}</p>`
    : `<h1 style="font:inherit;${helpStyle}">${escape(help)}</h1>`;
  const refresh = next ? `<meta http-equiv="refresh" content="1;url=${escape(next.url)}">` : "";
  const linkStyle = next ? "<style>a{color:#a1a1aa;text-decoration:underline}</style>" : "";
  const link = next ? `<a href="${escape(next.url)}">${escape(next.label)}</a>` : "";
  return `<!doctype html><html lang="${escape(lang)}"><meta charset="utf-8">${refresh}${linkStyle}<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Wink</title>
<body style="${tabLayout.body};background:#070707;color:#f5f5f5;font:${tabBodyFont}">
${tabMain(message + link)}
</body></html>`;
}

module.exports = { handOffPage, tabMain, tabLayout, tabHeadingFont, tabBodyFont };
