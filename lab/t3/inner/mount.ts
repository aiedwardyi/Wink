import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrowserContext, Page } from "playwright";

type Standalone = { origin: string; cwd: string; browserToken: string };
type Guarded = Readonly<{ origin: string; environmentId: string; url: string }>;
type ThreadOptions = { page: Page; host: Standalone | Guarded; threadId: string };
const guards = new WeakMap<BrowserContext, Guarded>();

export function threadUrl(origin: string, environmentId: string, threadId: string) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port
    || typeof environmentId !== "string" || !/^[a-zA-Z0-9_:-]+$/.test(environmentId)
    // A delegated task embeds the command ID with its colons already escaped.
    || typeof threadId !== "string" || !/^(?:[a-zA-Z0-9_:-]|%3A)+$/.test(threadId)) {
    throw new Error("Expected an isolated loopback thread");
  }
  return origin + "/" + encodeURIComponent(environmentId) + "/" + encodeURIComponent(threadId);
}

export function bindThread(context: BrowserContext, origin: string, environmentId: string, threadId: string) {
  if (guards.has(context)) throw new Error("Trial context already bound");
  const host = Object.freeze({ origin, environmentId, url: threadUrl(origin, environmentId, threadId) });
  guards.set(context, host);
  return host;
}

export function checkSession(session: { authenticated: boolean; scopes?: string[]; permissions?: string[] }) {
  const scopes = session.permissions ?? session.scopes ?? [];
  if (session.authenticated !== true || !Array.isArray(scopes) || scopes.length !== 2 ||
    !scopes.includes("orchestration:read") || !scopes.includes("orchestration:operate")) {
    throw new Error("Expected a dedicated chat session with read and operate scopes");
  }
}

export function chatRoutes(origin: string, environmentId: string) {
  const documents = new Set<string>();
  const paths = new Set([
    "/.well-known/t3/environment", "/api/auth/session", "/apple-touch-icon.png", "/manifest.webmanifest",
  ]);
  const metadata = new Set([
    "clientSurface", "clientAppVersion", "clientDeviceType", "clientOs", "clientWebDeployment",
    "clientBrowser", "connectionMethod", "clientDevice", "orchestrationProtocol",
    "clientCapabilities", "frameParts", "ackWindow",
  ]);
  const channel = origin.replace("http:", "ws:") + "/ws";
  return {
    add(threadId: string) {
      const url = threadUrl(origin, environmentId, threadId);
      documents.add(url);
      paths.add("/api/orchestration/threads/" + encodeURIComponent(threadId) + "/history");
      return url;
    },
    http(method: string, url: URL) {
      return method === "GET" && url.origin === origin && !url.username && !url.password &&
        (documents.has(url.href) || paths.has(url.pathname) ||
          url.pathname.startsWith("/assets/") || url.pathname.startsWith("/favicon"));
    },
    socket: (url: URL) => url.origin + url.pathname === channel && !url.username && !url.password &&
      [...url.searchParams.keys()].every(key => metadata.has(key)),
  };
}

// T3 sometimes groups a finished thread under a collapsed shelf. Revisit the
// actual history entry when available. There is no synthetic router state.
async function revisit(page: Page, url: string) {
  return page.evaluate(async (target) => {
    type History = {
      entries(): { url: string; sameDocument: boolean; key: string }[];
      traverseTo(key: string): { finished: Promise<unknown> };
    };
    const navigation = (window as Window & { navigation?: History }).navigation;
    const entry = navigation?.entries().findLast((item) =>
      item.sameDocument && decodeURIComponent(item.url) === decodeURIComponent(target));
    if (!navigation || !entry) return false;
    await navigation.traverseTo(entry.key).finished;
    return true;
  }, url);
}

export async function mountInner({ page, host, threadId }: ThreadOptions) {
  const context = page.context();
  const bound = guards.get(context);
  if (!bound && !("url" in host)) return standalone(page, host, threadId);
  if (!bound || host !== bound || threadUrl(host.origin, host.environmentId, threadId) !== host.url) {
    throw new Error("Expected the assigned shared thread");
  }
  if (page.url() !== "about:blank" || context.pages().length !== 1 || (await context.cookies()).length) {
    throw new Error("Expected a fresh trial page");
  }
  const { url } = host;
  const root = page.locator("#root[data-wink-inner]");
  async function showThread(id: string) {
    if (id !== threadId || page.url() !== url) throw new Error("Expected the assigned shared thread");
    await root.locator("[data-chat-column]").waitFor();
  }
  try {
    const style = await readFile(new URL("./wink.css", import.meta.url), "utf8");
    // Native reloads replace the document. Apply the style only on this top-level route.
    await page.addInitScript(({ url, style }) => {
      if (window !== top || location.href !== url) return;
      // Client-side thread and settings links can bypass the document request guard.
      const { navigation } = window as Window & { navigation?: EventTarget };
      navigation?.addEventListener("navigate", event => {
        const { destination } = event as Event & { destination: { url: string } };
        if (destination.url !== url) event.preventDefault();
      });
      document.addEventListener("DOMContentLoaded", () => {
        const sheet = document.createElement("style");
        sheet.textContent = style;
        document.head.append(sheet);
        document.getElementById("root")?.setAttribute("data-wink-inner", "");
      }, { once: true });
    }, { url, style });
    const response = await page.goto(url, { waitUntil: "domcontentloaded" });
    if (!response?.ok()) throw new Error("T3 thread route failed");
    await showThread(threadId);
  } catch (error) {
    await context.close();
    throw error;
  }
  return { root, showThread, dispose: () => context.close() };
}

async function standalone(page: Page, host: Standalone, threadId: string) {
  const { origin, browserToken } = host;
  threadUrl(origin, "local", threadId);
  const context = page.context();
  if (page.url() !== "about:blank" || context.pages().length !== 1 || !browserToken || (await context.cookies()).length) {
    throw new Error("A fresh trial page and a dedicated browser session are required");
  }
  const stateDir = join(dirname(host.cwd), "t3", "userdata");
  const state = JSON.parse(await readFile(join(stateDir, "server-runtime.json"), "utf8"));
  if (state.origin !== origin || state.serverVersion !== "0.1.16") throw new Error("Unexpected host");
  async function get(path: string) {
    const res = await fetch(origin + path, {
      headers: { authorization: "Bearer " + browserToken },
      redirect: "error", signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error("Trial bootstrap failed at " + path + " HTTP " + res.status);
    return res.json();
  }
  checkSession(await get("/api/auth/session"));
  const { environmentId } = await get("/.well-known/t3/environment");
  const routes = chatRoutes(origin, environmentId);
  await context.clearPermissions();
  await context.route("**/*", (route) => {
    const request = route.request();
    return routes.http(request.method(), new URL(request.url())) ? route.continue() : route.abort();
  });
  await context.routeWebSocket((url) => !routes.socket(url), (ws) => ws.close());
  const style = await readFile(new URL("./wink.css", import.meta.url), "utf8");
  // T3 namespaces loopback cookies by port and the disposable state directory.
  const key = createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  await context.addCookies([{
    url: origin, name: "t3_session_" + new URL(origin).port + "_" + key,
    value: browserToken, httpOnly: true, sameSite: "Strict",
  }]);
  const root = page.locator("#root");
  async function showThread(id: string) {
    const url = routes.add(id);
    const row = root.locator('[data-sidebar-row="' + environmentId + ':' + id + '"]');
    const current = (target: URL) => target.origin === origin &&
      decodeURIComponent(target.pathname) === "/" + environmentId + "/" + id;
    if (await row.count() === 1) {
      // T3's own thread handler remains mounted under the hidden navigation.
      await row.evaluate((element: HTMLElement) => element.click());
    } else if (page.url() === "about:blank" || !await revisit(page, url)) {
      const response = await page.goto(url, { waitUntil: "domcontentloaded" });
      if (!response?.ok()) throw new Error("T3 thread route failed");
      await root.evaluate((element) => element.setAttribute("data-wink-inner", ""));
      await page.addStyleTag({ content: style });
    }
    await page.waitForURL(current, { timeout: 15000 });
    await page.locator("[data-chat-column]").waitFor({ timeout: 15000 });
  }
  try {
    await showThread(threadId);
  } catch (error) {
    await context.close();
    throw error;
  }
  return { root, showThread, dispose: () => context.close() };
}
