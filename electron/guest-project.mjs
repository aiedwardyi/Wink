import path from "node:path";

const PREVIEW = /^(?:(?:(?:npm|pnpm|yarn|bun) (?:run )?(?:dev|preview)|(?:npx )?(?:vite(?: preview)?|next dev|astro dev))(?: (?:--|--strictPort|--host(?:[= ](?:0\.0\.0\.0|localhost|127\.0\.0\.1|192\.168\.\d+\.\d+))?|--port[= ]\d{1,5}))*|python3? -m http\.server(?: \d{1,5})?)$/;

export function previewPane(pane, cwd, windows) {
  if (!pane.botPane || pane.remote || pane.retired || pane.exitCode !== null || pane.personTyped || pane.commandUserInput || pane.pty.released?.()) return false;
  if (!pane.shellExecuting || pane.turn !== 2 || !PREVIEW.test(pane.command?.trim() ?? "")) return false;
  if (windows && !pane.runningCommand) return false;
  const paths = windows ? path.win32 : path.posix;
  return paths.isAbsolute(cwd) && !paths.relative(cwd, pane.cwd);
}

export function previewRequests(href) {
  const page = new URL(href);
  if (page.protocol !== "http:" || page.username || page.password || !/^(?:127\.0\.0\.1|localhost|192\.168\.\d+\.\d+)$/.test(page.hostname)) throw new Error("Not a local preview");
  page.hash = "";
  let opened = false;
  return ({ method, resourceType, url }) => {
    const site = new URL(url);
    site.hash = "";
    if (site.origin !== page.origin || site.username || site.password || method !== "GET") return false;
    let path;
    try { path = decodeURIComponent(site.pathname); } catch { return false; }
    const asset = path.replace(/^\/node_modules\/\.vite\/deps\//, "/deps/");
    if (/[\\%]|(?:^|\/)(?:@fs|@id|__vite\w*|api|\.{1,2}[^/]*)(?:\/|$)/i.test(asset)) return false;
    if (resourceType !== "script" && /^\/@(?:vite|react-refresh)\b/.test(path)) return false;
    if (resourceType === "mainFrame" && !opened && site.href === page.href) {
      opened = true;
      return true;
    }
    return opened && ["stylesheet", "font", "image", "script"].includes(resourceType);
  };
}
