import { useEffect, useState } from "react";
import { useBackLayer } from "./use-back-layer";
import { onChatLanguageChange, workHeading } from "./chat-language";
import { progressFolds } from "./chat-progress";
import { messageList, screenTimeline } from "./screen-timeline";
import { chatLook } from "./t3-look";
import { chatSendFeedback } from "./chat-send-feedback";
import { forwardChatShortcuts } from "./chat-shortcuts";
import { shouldFocusComposerOnTranscriptClick } from "./focus-composer";
import { request } from "./api-request";
import { forgetPictures, pictures, type Pictures } from "./waiting-pictures";
import { restorePageDrafts } from "./drafts";
import { fileOpen, openFile, type FileHands } from "./open-file";
import { decodeHref, localFilePath } from "../../shared/markdown-file-target";
import { chatPageCss } from "../../shared/chat-page-css";
import styles from "../components/T3Screen.css?inline";

const pageStyles = chatPageCss(styles);

export function useChatMediaBack(doc: Document | undefined) {
  const [close, setClose] = useState<HTMLButtonElement | null>(null);
  useBackLayer(!!doc && !!close, () => close?.click());
  useEffect(() => {
    if (!doc) return;
    // Picture and video previews share a portal and a localized close button.
    const button = () => doc.querySelector<HTMLButtonElement>('[role="dialog"][class*="--media-width:"] > button');
    const observer = new MutationObserver(() => setClose(button()));
    observer.observe(doc.body, { childList: true });
    setClose(button());
    return () => {
      observer.disconnect();
      button()?.click();
      setClose(null);
    };
  }, [doc]);
}

type PageFile = { id: string; file: File | null };
type PageDraft = { prompt: string; images: PageFile[]; files: PageFile[] };
type PageImage = { type: "image"; id: string; file: File; name: string; mimeType: string; sizeBytes: number; previewUrl: string };
type Composer = {
  getComposerDraft(key: string): PageDraft | undefined;
  setPrompt(key: string, prompt: string): void;
  addImages(key: string, images: PageImage[], options: { allowDuplicates: boolean }): void;
  clearComposerContent(key: string): void;
};

declare global {
  interface Document {
    winkComposer?: { getState(): Composer; subscribe(save: () => void): () => void };
  }
}

export function pageComposer(doc: Document) {
  const [, environment, thread] = doc.location.pathname.split("/");
  if (!doc.winkComposer || !environment || !thread) return;
  const key = environment + ":" + decodeURIComponent(thread);
  const store = doc.winkComposer.getState();
  const draft = store.getComposerDraft(key);
  return { key, store, draft };
}

const draftPick = (key: string) => "draft:" + key;

export async function savePageFiles(key: string, draft: PageDraft, sendId: string) {
  const picks = [...draft.images, ...draft.files];
  const saved = picks.some(pick => !pick.file) ? await pictures(draftPick(key)) : [];
  const files = picks.map(pick => {
    const file = pick.file ?? saved.find(item => item.id === pick.id)?.file;
    if (!file) throw new Error();
    return { file, inline: true };
  });
  await pictures(sendId, files);
  return files.map(({ file }) => file.name);
}

export function keepPageFiles(doc: Document, failed: () => void) {
  const page = pageComposer(doc);
  if (!page || !doc.winkComposer) return;
  const { key, store } = page;
  const id = draftPick(key);
  let closed = false;
  let previous = page.draft;
  let saved: Pictures = [];
  function save() {
    const draft = store.getComposerDraft(key);
    // The page can publish an empty list while the first read is still in flight.
    if (!draft?.images.length && !draft?.files.length && !previous?.images.length && !previous?.files.length) return;
    if (draft?.images === previous?.images && draft?.files === previous?.files) return;
    previous = draft;
    saved = [...(draft?.images ?? []), ...(draft?.files ?? [])].flatMap(pick => {
      const file = pick.file ?? saved.find(item => item.id === pick.id)?.file;
      return file ? [{ id: pick.id, file, inline: draft?.images.includes(pick) ?? false }] : [];
    });
    if (saved.length) void pictures(id, saved).catch(failed);
    else forgetPictures(id);
  }
  const unsubscribe = doc.winkComposer.subscribe(save);
  void pictures(id).then(files => {
    if (closed || previous !== page.draft) return;
    saved = files;
    const images = files.flatMap(({ id, file, inline }) =>
      !id || !inline || previous?.images.some(image => image.id === id) ? [] : [{
        type: "image" as const, id, file, name: file.name, mimeType: file.type,
        sizeBytes: file.size, previewUrl: URL.createObjectURL(file),
      }]);
    if (images.length) {
      const prompt = store.getComposerDraft(key)?.prompt ?? "";
      // Picking before typing can leave only the caption in the page autosave.
      const missing = images.filter(image => !prompt.includes("/image/image_" + image.id + ")"));
      if (missing.length) {
        const tags = missing.map(({ name, id }) => "![" + name.replace(/[\\[\]]/g, "\\$&") + "](t3-context://v1/image/image_" + id + ")");
        store.setPrompt(key, [...tags, prompt].join(" "));
      }
      store.addImages(key, images, { allowDuplicates: true });
    }
  }).catch(failed);
  return () => { closed = true; unsubscribe(); };
}

// Changing Work Steps resizes several virtual rows in separate layout passes.
// Hold the first visible message (or the bottom) until the list catches up.
export function setWorkSteps(doc: Document, show: boolean) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-hide-work-steps") === !show) return;
  const list = messageList(doc);
  const bottom = list && list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
  let anchor: HTMLElement | undefined;
  let before = Infinity;
  if (list && !bottom) {
    // Recycled containers can be out of order in the DOM.
    const top = list.getBoundingClientRect().top;
    for (const row of list.querySelectorAll<HTMLElement>("[data-message-role]")) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top && rect.top < before) {
        anchor = row;
        before = rect.top;
      }
    }
  }
  root.toggleAttribute("data-hide-work-steps", !show);
  if (!list || (!bottom && !anchor)) return;

  let frame = 0;
  let stable = 0;
  let attempts = 0;
  const controller = new AbortController();
  const cancel = () => {
    cancelAnimationFrame(frame);
    controller.abort();
  };
  for (const event of ["wheel", "pointerdown", "keydown"]) {
    doc.addEventListener(event, cancel, { capture: true, signal: controller.signal });
  }
  const adjust = () => {
    if (anchor && !anchor.isConnected) return cancel();
    const delta = anchor
      ? anchor.getBoundingClientRect().top - before
      : list.scrollHeight - list.clientHeight - list.scrollTop;
    if (Math.abs(delta) > 0.5) {
      list.scrollTop += delta;
      stable = 0;
    } else stable++;
    if (stable >= 4 || ++attempts >= 20) cancel();
    else frame = requestAnimationFrame(adjust);
  };
  frame = requestAnimationFrame(adjust);
  return cancel;
}

/** With `recheck`, the answer waits until the bot's engine was checked again. */
export async function chatScreen(id: string, chatId: string, signal: AbortSignal, recheck = false) {
  const response: { url: string; threadId: string } | { unavailable: true } =
    await request("/api/t3/screen?botId=" + encodeURIComponent(id) + "&chatId=" + encodeURIComponent(chatId) + (recheck ? "&recheck=1" : ""), { signal });
  if ("unavailable" in response) return null;
  const { url, threadId } = response;
  if (!threadId || url !== "/api/t3/screen/" + encodeURIComponent(id) + "/" + encodeURIComponent(threadId) + "/") {
    throw new Error("Chat unavailable");
  }
  await collectDrafts(id, chatId, { threadId, url }, signal);
  return { url, threadId };
}

export function collectDrafts(id: string, chatId: string, { threadId, url }: { threadId: string; url: string }, signal: AbortSignal) {
  return restorePageDrafts(id, chatId, threadId, async rows => {
    const result = await request(url + "receipts", { method: "POST", body: JSON.stringify(rows), signal });
    if (!signal.aborted) return result.receipts;
  });
}

/** The frame stays on its chat, so Wink opens a link: a site in the browser, a file the way every other surface does. */
function openLink(link: HTMLAnchorElement, threadId: string, play?: FileHands["view"]) {
  // The page puts drive letters and absolute paths directly in the attribute.
  const raw = link.getAttribute("href")!;
  const openPath = (path: string) => {
    const file = { threadId, path: path.replace(/:\d+$/, "") };
    if (play && fileOpen(file.path) === "video") return openFile(file, { view: play });
    openFile(file);
  };
  if (raw.startsWith("\\\\")) return openPath(decodeHref(raw));
  if (!raw.startsWith("//") && !/^file:/i.test(raw)) {
    const path = localFilePath(raw);
    if (path) return openPath(path);
  }
  const url = URL.parse(link.href);
  if (!url || url.origin === location.origin) return;
  if (url.protocol === "file:") {
    const path = decodeHref(url.pathname);
    return openPath(url.host ? "//" + url.host + path : path.replace(/^\/(?=[a-z]:)/i, ""));
  }
  if (["http:", "https:", "mailto:"].includes(url.protocol)) window.open(url.href, "_blank", "noopener,noreferrer");
}

function focusOnBackground(doc: Document, signal: AbortSignal) {
  const view = doc.defaultView;
  const frame = view?.frameElement;
  const main = frame?.closest("main");
  if (!view || !(frame instanceof HTMLIFrameElement) || !main) return;

  let down: { x: number; y: number } | undefined;
  const remember = (event: MouseEvent) => {
    if (event.target !== frame) down = { x: event.clientX, y: event.clientY };
  };
  const click = (event: MouseEvent) => {
    const start = down;
    down = undefined;
    if (event.defaultPrevented || event.detail > 1 || doc.documentElement.inert || frame.inert) return;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4) return;
    const target = event.target;
    const inside = event.currentTarget === doc;
    const selection = (inside ? doc : document).getSelection();
    if (!shouldFocusComposerOnTranscriptClick(inside ? null : target, event, selection?.isCollapsed)) return;
    if (inside) {
      // The window's Element check cannot see controls from another document.
      if (!(target instanceof view.Element) || !target.closest("[data-chat-canvas]")) return;
      if (target.closest(`a, button, input, textarea, select, summary, details, label, img, video, picture, pre, code,
        [contenteditable], [role="button"], [role="menu"], [role="dialog"], [role="listbox"], [role="option"],
        [tabindex]:not([tabindex="-1"], .messages-timeline-scroll), [data-user-message-bubble],
        [data-assistant-citation-source], [data-chat-composer-main-surface], [data-testid="timeline-minimap"]`)) return;
    } else if (!(target instanceof Element) || target !== main && !target.closest("[data-chat-start]")) return;

    doc.querySelector<HTMLButtonElement>("button[data-chat-composer-transition-prompt]")?.click();
    const editor = doc.querySelector<HTMLElement>('[data-testid="composer-editor"][contenteditable="true"]');
    if (!editor) return;
    editor.focus({ preventScroll: true });
    if (doc.activeElement !== editor) return;
    // The editor keeps a trailing break in an empty paragraph.
    let end: Node = editor;
    while (end.lastChild && end.lastChild.nodeName !== "BR" && !(end.lastChild instanceof view.Element && end.lastChild.getAttribute("contenteditable") === "false")) {
      end = end.lastChild;
    }
    const offset = end.nodeType === Node.TEXT_NODE ? end.textContent!.length : end.childNodes.length - Number(end.lastChild?.nodeName === "BR");
    doc.getSelection()?.collapse(end, offset);
  };
  doc.addEventListener("mousedown", remember, { capture: true, signal });
  doc.addEventListener("click", click, { signal });
  main.addEventListener("mousedown", remember, { capture: true, signal });
  main.addEventListener("click", click, { signal });
}

// The chat flushes its draft on unload. Its virtual list remembers positions
// only in memory, and measuring different rows changes the absolute scrollTop.
function rememberPosition(doc: Document, screen: string, signal: AbortSignal) {
  const key = "wink:position:" + screen;
  // Only the message has a role. A separate footer can repeat its ID.
  const rowSelector = "[data-message-role][data-message-id]";
  const view = doc.defaultView!;
  function save() {
    const list = messageList(doc);
    if (!list?.clientHeight) return;
    try {
      if (list.scrollHeight - list.clientHeight - list.scrollTop <= 1) return sessionStorage.removeItem(key);
      const top = list.getBoundingClientRect().top;
      let anchor: { id: string; offset: number } | undefined;
      for (const row of list.querySelectorAll<HTMLElement>(rowSelector)) {
        const rect = row.getBoundingClientRect();
        const offset = rect.top - top;
        if (rect.bottom > top && (!anchor || offset < anchor.offset)) anchor = { id: row.dataset.messageId!, offset };
      }
      if (anchor) sessionStorage.setItem(key, JSON.stringify(anchor));
    } catch { /* Storage may be disabled. */ }
  }
  // An error screen can replace the transcript before its Reload button is pressed.
  doc.addEventListener("scrollend", event => {
    if (event.target === messageList(doc)) save();
  }, { capture: true, signal });
  view.addEventListener("pagehide", save, { signal });
  doc.addEventListener("visibilitychange", () => { if (doc.hidden) save(); }, { signal });

  let anchor: { id: string; offset: number };
  try {
    const saved = sessionStorage.getItem(key);
    if (!saved) return;
    anchor = JSON.parse(saved);
    if (!anchor?.id?.trim() || !Number.isFinite(anchor.offset)) return;
  } catch { return; }

  let observer = new MutationObserver(check);
  const watch = () => observer.observe(doc.documentElement, {
    subtree: true, childList: true, attributeFilter: ["inert", "data-message-id", "data-message-role"],
  });
  let timeline: ReturnType<typeof screenTimeline> | undefined;
  let frame = 0;
  function stop() {
    observer.disconnect();
    cancelAnimationFrame(frame);
    timeline?.cancel();
  }
  function check() {
    const list = messageList(doc);
    if (doc.documentElement.inert || !list?.querySelector(rowSelector)) return;
    observer.disconnect();
    // Let the page finish positioning its initial rows before navigating.
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => seek(list));
    });
  }
  function seek(list: HTMLElement) {
    if (doc.documentElement.inert || !list.isConnected) return watch();
    const selector = `[data-message-role][data-message-id="${CSS.escape(anchor.id)}"]`;
    const thread = decodeURIComponent(doc.location.pathname.split("/").at(-1)!);
    timeline = screenTimeline(list, thread);
    if (!list.querySelector(selector)) timeline.jump(timeline.messageId(anchor.id));
    // The list holds its own target while it measures the newly mounted rows.
    // Prepending history can still shift the list after the first correction.
    let previous: number | undefined;
    let height = 0;
    let stable = 0;
    function align() {
      const row = list.querySelector(selector);
      if (!row) return;
      observer.disconnect();
      timeline?.cancel();
      const offset = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
      if (offset !== previous || height !== list.scrollHeight) stable = 0;
      previous = offset;
      height = list.scrollHeight;
      if (++stable === 3) {
        const delta = offset - anchor.offset;
        if (Math.abs(delta) <= 1) return;
        const top = list.scrollTop;
        list.scrollTop += delta;
        if (list.scrollTop === top) return;
        stable = 0;
      }
      frame = requestAnimationFrame(align);
    }
    observer = new MutationObserver(align);
    observer.observe(list, { subtree: true, childList: true, attributeFilter: ["data-message-id", "data-message-role"] });
    align();
  }
  signal.addEventListener("abort", stop, { once: true });
  for (const event of ["pointerdown", "wheel", "touchstart", "keydown", "wink:jump"]) doc.addEventListener(event, stop, { capture: true, signal });
  watch();
  check();
}

// Native controls still own editing, quoting and copying. Keep their containers
// out of the focus order, including the second strip beside grouped messages.
const nativeActions = [
  "[data-message-role] > div > div.tabular-nums",
  "[data-user-message-bubble] > div.tabular-nums",
  '[data-timeline-row-kind="assistant-meta"] div.tabular-nums',
].join(", ");
const author = 'h3.sr-only, [data-user-message-attribution="t3code"], [role="tooltip"]';
const brand = "T3 Code";
const originals = new WeakMap<Node, { source: string; shown: string }>();

function dressMessages(doc: Document, name: string, signal: AbortSignal) {
  const view = doc.defaultView;
  if (!view) return;
  if (name) {
    const title = () => {
      if (doc.head.querySelector("title")?.textContent !== name) doc.title = name;
    };
    title();
    const changes = new MutationObserver(title);
    changes.observe(doc.head, { childList: true, subtree: true, characterData: true });
    signal.addEventListener("abort", () => changes.disconnect(), { once: true });
  }
  const fold = '[data-timeline-row-kind="turn-fold"]';
  const work = '[data-v2-item-type="notification"], [data-v2-item-type="error"]';
  const selector = [fold, work, nativeActions, author, '[title]', '[aria-label]', 'a[href*="t3.codes" i]'].join(", ");
  const progress = progressFolds(doc, signal);
  doc.addEventListener("wink:rows", () => doc.querySelectorAll(fold).forEach(progress), { signal });
  // Keep the source on the node's lifetime so renaming a bot updates cached rows too.
  function label(node: Node, text: string) {
    const previous = originals.get(node);
    const source = previous?.shown === text ? previous.source : text;
    if (!source.includes(brand)) return;
    const shown = source.replaceAll(brand, () => name);
    if (shown === text) return;
    originals.set(node, { source, shown });
    return shown;
  }
  function heading(el: Element) {
    const kind = el.getAttribute("data-v2-item-type")!;
    const node = el.querySelector(kind === "notification" ? "p > span" : "span.text-destructive")?.firstChild;
    if (!node || node.nodeType !== Node.TEXT_NODE) return;
    const text = node.nodeValue ?? "";
    const previous = originals.get(node);
    const source = previous?.shown === text ? previous.source : text;
    const shown = workHeading(kind, source);
    if (!shown || text === shown) return;
    originals.set(node, { source, shown });
    node.nodeValue = shown;
  }
  onChatLanguageChange(() => doc.querySelectorAll(work).forEach(heading), signal);
  const prepare = (el: Element) => {
    if (el.matches(fold)) return progress(el);
    if (el instanceof view.HTMLElement && el.matches(nativeActions)) {
      el.inert = true;
      el.hidden = true;
      el.setAttribute("aria-hidden", "true");
      return;
    }
    if (el.closest("[data-assistant-citation-source], [data-user-message-body], pre")) return;
    if (el.matches(work)) return heading(el);
    if (el.tagName === "A") {
      const href = el.getAttribute("href");
      if (href && /(^|\.)t3\.codes$/i.test(URL.parse(href, doc.location.href)?.hostname ?? "")) el.removeAttribute("href");
    }
    if (el.matches('svg[aria-label="T3"]')) el.removeAttribute("aria-label");
    if (!name) return;
    for (const attr of ["title", "aria-label"]) {
      const node = el.getAttributeNode(attr);
      const shown = node && label(node, node.value);
      if (shown) el.setAttribute(attr, shown);
    }
    if (!el.matches(author)) return;
    const words = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (words.nextNode()) {
      const node = words.currentNode;
      const shown = label(node, node.nodeValue ?? "");
      if (shown) node.nodeValue = shown;
    }
  };
  for (const el of doc.querySelectorAll(selector)) prepare(el);
  const observer = new MutationObserver(changes => {
    for (const change of changes) {
      if (change.target instanceof view.Element &&
          (change.type === "attributes" || change.target.matches(author))) prepare(change.target);
      for (const node of change.addedNodes) {
        if (!(node instanceof view.Element)) continue;
        if (node.matches(selector)) prepare(node);
        if (node.childElementCount) for (const el of node.querySelectorAll(selector)) prepare(el);
      }
    }
  });
  observer.observe(doc.body, { childList: true, subtree: true, attributeFilter: ["title", "aria-label", "href", "data-timeline-row-id"] });
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
}

export function stayInThread(doc: Document, threadId: string, name?: string, play?: FileHands["view"]) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const url = doc.location.href;
  const screen = doc.documentElement.dataset.winkScreen;
  const reload = screen && new URL(screen, url).href;
  const view: (Window & { navigation?: EventTarget }) | null = doc.defaultView;
  if (screen && view) rememberPosition(doc, screen, controller.signal);
  view?.navigation?.addEventListener("navigate", (event: Event & { destination?: { url: string }; downloadRequest?: string | null }) => {
    if (event.downloadRequest == null && event.destination?.url !== url && event.destination?.url !== reload) event.preventDefault();
  }, options);
  dressMessages(doc, name ?? view?.frameElement?.getAttribute("title") ?? "", controller.signal);
  forwardChatShortcuts(doc, options);
  focusOnBackground(doc, controller.signal);
  chatSendFeedback(doc, controller.signal);
  // A press in the page never reaches this window, so its open menus would stay over the chat.
  function press(event: MouseEvent) {
    const { button, buttons, ctrlKey, altKey, metaKey, shiftKey } = event;
    const init = { button, buttons, ctrlKey, altKey, metaKey, shiftKey, bubbles: true };
    view?.frameElement?.dispatchEvent(event.type === "pointerdown"
      ? new PointerEvent(event.type, { ...init, pointerType: (event as PointerEvent).pointerType })
      : new MouseEvent(event.type, init));
  }
  doc.addEventListener("pointerdown", press, options);
  doc.addEventListener("mousedown", press, options);
  function blockLink(event: MouseEvent) {
    const win = doc.defaultView;
    const link = win && event.composedPath().find((node): node is HTMLAnchorElement => node instanceof win.Element && node.matches("a[href]"));
    if (!link || link.hasAttribute("download")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // A right click also arrives as auxclick, and opens the menu instead.
    if (event.button < 2) openLink(link, threadId, play);
  }
  doc.addEventListener("click", blockLink, options);
  doc.addEventListener("auxclick", blockLink, options);
  return () => controller.abort();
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
  chatLook(doc, source);
  root.dataset.skin = document.documentElement.dataset.skin ?? "";
  root.toggleAttribute("data-chat-backdrop", backdrop);
  root.classList.toggle("dark", source.colorScheme === "dark");
  root.style.colorScheme = source.colorScheme;
  for (const [token, color] of Object.entries(palette)) {
    root.style.setProperty("--" + token, source.getPropertyValue("--color-" + color));
  }
  // The embedded page resets both fonts on the document element at startup.
  const font = getComputedStyle(document.body).fontFamily;
  doc.body.style.setProperty("--font-sans", font);
  doc.body.style.setProperty("--font-mono", source.getPropertyValue("--font-mono"));
  root.style.setProperty("--wink-call-font", font);
}

/** Only the chat entry point stamps the bot and thread. An app shell can have the same path and root. */
export function mountScreen(frame: HTMLIFrameElement, url: string, threadId: string) {
  const doc = frame.contentDocument;
  const root = doc?.getElementById("root");
  const [, environment, thread, extra] = doc?.location.pathname.split("/") ?? [];
  if (!doc || !root || doc.documentElement.dataset.winkScreen !== url ||
      !environment || extra !== undefined || thread !== encodeURIComponent(threadId)) {
    const attempts = Number(frame.dataset.recoveries ?? 0);
    if (attempts >= 2) return null;
    frame.dataset.recoveries = String(attempts + 1);
    frame.src = url;
    return undefined;
  }
  delete frame.dataset.recoveries;
  root.dataset.winkInner = "";
  const sheet = doc.createElement("style");
  sheet.textContent = pageStyles;
  doc.head.append(sheet);
  return doc;
}
