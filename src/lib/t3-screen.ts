import { request } from "./api-request";
import { openFile } from "./open-file";
import { watchThread, type ThreadClient, type ThreadPicker } from "../../lab/t3/chat/shell-thread";
import styles from "../components/T3Screen.css?inline";

export async function chatScreen(id: string, signal: AbortSignal) {
  const response: { url: string; threadId: string } | { unavailable: true } =
    await request("/api/t3/screen?botId=" + encodeURIComponent(id), { signal });
  if ("unavailable" in response) return null;
  const { url, threadId } = response;
  if (!threadId || url !== "/api/t3/screen/" + encodeURIComponent(id) + "/" + encodeURIComponent(threadId) + "/") {
    throw new Error("Chat unavailable");
  }
  return { url, threadId };
}

/** The frame stays on its chat, so Wink opens a link: a site in the browser, a file the way every other surface does. */
function openLink(href: string, threadId: string) {
  const url = URL.parse(href);
  if (!url || url.origin === location.origin) return;
  if (url.protocol === "file:") {
    const path = decodeURIComponent(url.pathname);
    return openFile({ threadId, path: url.host ? "//" + url.host + path : path.replace(/^\/(?=[a-z]:)/i, "") });
  }
  if (["http:", "https:", "mailto:"].includes(url.protocol)) window.open(url.href, "_blank", "noopener,noreferrer");
}

export function stayInThread(doc: Document, threadId: string) {
  const url = doc.location.href;
  const view: (Window & { navigation?: EventTarget }) | null = doc.defaultView;
  view?.navigation?.addEventListener("navigate", (event: Event & { destination?: { url: string } }) => {
    if (event.destination?.url !== url) event.preventDefault();
  });
  function blockLink(event: MouseEvent) {
    const win = doc.defaultView;
    const link = win && event.composedPath().find((node): node is HTMLAnchorElement => node instanceof win.Element && node.matches("a[href]"));
    if (!link) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // A right click also arrives as auxclick, and opens the menu instead.
    if (event.button < 2) openLink(link.href, threadId);
  }
  doc.addEventListener("click", blockLink, true);
  doc.addEventListener("auxclick", blockLink, true);
}

const palette = {
  background: "app", foreground: "ink", primary: "accent", "primary-foreground": "accent-ink",
  card: "card", "card-foreground": "ink", popover: "raised", "popover-foreground": "ink",
  muted: "panel", "muted-foreground": "ink-secondary", secondary: "control", "secondary-foreground": "ink",
  accent: "raised-hover", "accent-foreground": "ink", border: "hairline", input: "hairline", ring: "focus",
  error: "danger", "error-foreground": "danger", success: "success", warning: "warning",
};

export function themeScreen(doc: Document, backdrop = false) {
  const source = getComputedStyle(document.documentElement);
  const root = doc.documentElement;
  root.dataset.skin = document.documentElement.dataset.skin ?? "";
  root.toggleAttribute("data-chat-backdrop", backdrop);
  root.classList.toggle("dark", source.colorScheme === "dark");
  root.style.colorScheme = source.colorScheme;
  for (const [token, color] of Object.entries(palette)) {
    root.style.setProperty("--" + token, source.getPropertyValue("--color-" + color));
  }
  root.style.setProperty("--font-sans", getComputedStyle(document.body).fontFamily);
  root.style.setProperty("--font-mono", source.getPropertyValue("--font-mono"));
}

export function mountScreen(doc: Document, winkThreadId: string, threadId: string, publish: (picker?: ThreadPicker) => void,
  setAuto: (auto: boolean) => void) {
  const root = doc.getElementById("root");
  const entry = doc.querySelector<HTMLScriptElement>('script[type="module"][src]');
  const [, environment, thread, extra] = doc.location.pathname.split("/");
  if (!root || !entry || !environment || extra !== undefined || decodeURIComponent(thread) !== threadId) {
    throw new Error("Chat unavailable");
  }
  stayInThread(doc, winkThreadId);
  root.dataset.winkInner = "";
  const sheet = doc.createElement("style");
  sheet.textContent = styles;
  doc.head.append(sheet);
  document.fonts.forEach(font => doc.fonts.add(font));
  // Import in the thread's window so we subscribe to its existing registry and draft store.
  const script: HTMLScriptElement & { load?: ThreadClient["load"] } = doc.createElement("script");
  script.textContent = "document.currentScript.load = path => import(path)";
  doc.head.append(script);
  script.remove();
  const importModule = script.load;
  if (!importModule) throw new Error("Chat unavailable");
  const load = (file: string) => importModule(new URL(file + ".js", entry.src).href);
  const target = { environmentId: decodeURIComponent(environment), threadId };
  return watchThread(target, doc.location.href, publish, { document: doc, load, setAuto });
}
