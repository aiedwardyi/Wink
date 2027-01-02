// CHAT-JUMP: something moves a window off the chat it has open and no log
// says what. Each switch away from an open chat posts one [chat-switch] line
// to the server log: the action that did it, the code that dispatched it, and
// the input event (if any) it ran under. Drop this once the trigger is known.
import type { Action } from "@/state/store-types";
import { backDepth } from "./back-navigation";
import { isBottomFollowScroll } from "./bottom-follow";
import { releaseTarget } from "./list-press";
import { isPhone } from "./phone-swipe";

export const CHAT_SWITCH_PATH = "/api/diag/chat-switch";

type Caller = { event?: string; trusted?: boolean; active?: boolean; caller: string[] };

const callers = new WeakMap<Action, Caller>();
const reported = new WeakSet<Action>();
let lastSwitch = 0;
let switches = 0;

type Hand = { handAt: number; queueMs: number; foregroundMs: number; down?: string; up?: string };
let hand: Hand | undefined;
let pendingTyping: ((at: number) => void) | undefined;
const movement: { at: number; px: number }[] = [];

function movedPx(now: number) {
  while (movement.length && movement[0]!.at < now - 1000) movement.shift();
  return movement.reduce((max, move) => Math.max(max, move.px), 0);
}

export function watchRowMotion(aside: HTMLElement | null) {
  const list = aside?.querySelector<HTMLElement>("[data-sidebar-list]");
  if (!list || typeof ResizeObserver === "undefined") return;
  let previous = new Map<string, number>();
  const measure = () => {
    const positions = new Map<string, number>();
    let distance = 0;
    for (const row of list.querySelectorAll<HTMLElement>("[data-sidebar-row-id]")) {
      const id = row.dataset.sidebarRowId!;
      const y = row.getBoundingClientRect().top + list.scrollTop;
      distance = Math.max(distance, Math.abs(y - (previous.get(id) ?? y)));
      positions.set(id, y);
    }
    previous = positions;
    if (!distance) return;
    const at = performance.now();
    movedPx(at);
    movement.push({ at, px: Math.ceil(distance) });
  };
  const resize = new ResizeObserver(measure);
  const observe = () => {
    resize.disconnect();
    resize.observe(list);
    for (const row of list.querySelectorAll("[data-sidebar-row], [data-sidebar-section-header]")) resize.observe(row);
  };
  const rows = new MutationObserver((records) => {
    if (records.some(({ target }) => target instanceof Element && target.matches("[data-sidebar-section-id], [data-sidebar-priority-tier], [data-sidebar-list] > div"))) observe();
  });
  observe();
  rows.observe(list, { childList: true, subtree: true });
  return () => {
    rows.disconnect();
    resize.disconnect();
  };
}

export function watchChatInput() {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let focused = document.hasFocus() ? 0 : undefined;
  window.addEventListener("focus", (event) => { focused = event.timeStamp; }, { signal: controller.signal });
  window.addEventListener("blur", () => { focused = undefined; hand = undefined; }, { signal: controller.signal });
  const rowId = (node: EventTarget | null) => node instanceof Element ? node.closest<HTMLElement>("[data-sidebar-row-id]")?.dataset.sidebarRowId : undefined;
  document.addEventListener("pointerdown", (event) => {
    hand = {
      handAt: Math.round(performance.timeOrigin + event.timeStamp),
      queueMs: Math.max(0, Math.round(performance.now() - event.timeStamp)),
      foregroundMs: focused === undefined ? -1 : Math.round(event.timeStamp - focused),
      down: rowId(event.target),
    };
  }, options);
  document.addEventListener("pointerup", (event) => {
    if (hand) hand.up = rowId(releaseTarget(event));
  }, options);
  document.addEventListener("pointercancel", () => { hand = undefined; }, options);
  document.addEventListener("keydown", () => { hand = undefined; }, options);
  document.addEventListener("input", (event) => {
    if (!pendingTyping || !(event.target instanceof HTMLTextAreaElement) || !event.target.matches("[data-orbit-composer]")) return;
    pendingTyping(event.timeStamp);
    pendingTyping = undefined;
  }, options);
  return () => {
    controller.abort();
    pendingTyping = undefined;
    hand = undefined;
  };
}

/** At dispatch time, while the caller and its event are still on the stack. */
export function noteDispatch(action: Action) {
  if (action.type !== "select") return;
  const event = typeof window === "undefined" ? undefined : window.event;
  callers.set(action, {
    event: event?.type,
    trusted: event?.isTrusted,
    active: typeof navigator === "undefined" ? undefined : navigator.userActivation?.isActive,
    caller: (new Error().stack ?? "").split("\n").slice(2, 8).map((line) => line.trim().slice(0, 200)),
  });
}

/** Called by the reducer when `action` moved the open chat; StrictMode's second run is dropped. */
export function reportChatSwitch(action: Action, from: string, to: string | undefined, send = postChatSwitch) {
  if (reported.has(action)) return;
  reported.add(action);
  lastSwitch = performance.now();
  switches++;
  const input = callers.get(action);
  const line = {
    from,
    // a delete that leaves no chat open still logs; the server requires "to"
    to: to ?? "",
    action: action.type,
    ...input,
    ...(input?.event === "click" && hand),
    movedPx: movedPx(lastSwitch),
    focused: document.hasFocus(),
    visibility: document.visibilityState,
    desktop: Boolean(window.ogb),
    userAgent: navigator.userAgent.slice(0, 512),
  };
  send(line);
  const switchedAt = lastSwitch;
  pendingTyping = input?.trusted && /^(click|key|touch|pointer|mouse)/.test(input.event ?? "") ? undefined : (at) => {
    const typedAfterMs = Math.round(at - switchedAt);
    if (typedAfterMs >= 0 && typedAfterMs <= 60_000) send({ ...line, typedAfterMs });
  };
}

// PHONE-FREEZE: taps in the chat column stop doing anything until the app is left and reopened. Three taps in
// a row with no click, focus or scroll after them post one [dead-taps] line; a live tap re-arms it.
const DEAD_TAPS = 3;
const TAP_SLOP = 10;
// under the message menu's hold, so a long press that opens it never counts
const TAP_MAX_MS = 450;
const TAP_SETTLE_MS = 600;
// a tap that stops a glide gets no click
const GLIDE_STOP_MS = 150;

// BACK-UNFREEZE: taps that open or close nothing, until Back brings the app back. Three such taps in 10 s, then Back or leaving the app, post one line.
const BACK_TAPS = 3;
const BACK_WINDOW_MS = 10_000;
const BACK_TAPS_KEPT = 8;
const LAYERS = '[role="dialog"], [role="menu"], dialog[open], [data-side-panel], [data-media-viewer], [data-usage-quick], [data-phone-drawer-scrim], [data-closing], [data-sheet-moving], [inert]';

type Shot = { back: number; view: string; layers: string[]; active: string };
type Touched = { at: number; x: number; y: number; target: EventTarget | null; clicked: boolean };
let backStack: (back?: string[]) => void = () => {};

/** A layer opened or closed. `back` names the layers a Back press is about to close, while they still show. */
export function noteBackStack(back?: string[]) {
  backStack(back);
}

type Tap = { x: number; y: number; target: EventTarget | null; events: Event[]; live: boolean; switches: number; timer: ReturnType<typeof setTimeout> };

/** Phone only and log only: watches touches that start over `zone`'s box and changes nothing they do. */
export function watchDeadTaps(zone: () => Element | null, send = postChatSwitch, phone = isPhone, view: () => string = () => ""): () => void {
  let start: { x: number; y: number; at: number; event: Event; switches: number } | null = null;
  let tap: Tap | null = null;
  let dead = 0;
  let sent = false;
  let armed = switches;
  let scrolled = -Infinity;
  let recent: Touched[] = [];
  let after: ReturnType<typeof setTimeout> | undefined;
  // a layer over the chat, the bare column or stage box, or an inert page still gets the click
  const onPage = (node: EventTarget | null) => {
    const page = node instanceof Element ? node.closest("[data-phone-chat-page]") : null;
    return Boolean(page && !page.closest("[inert]") && zone()?.contains(page));
  };
  const settle = () => {
    const done = tap;
    tap = null;
    // a chat switch re-arms, so menu and drawer taps never spend the line before a freeze
    if (armed !== switches) {
      armed = switches;
      dead = 0;
      sent = false;
    }
    if (!done) return;
    clearTimeout(done.timer);
    if (done.switches !== switches) return;
    if (done.live) {
      dead = 0;
      sent = false;
      return;
    }
    if (++dead < DEAD_TAPS || sent) return;
    sent = true;
    send(deadTapLine(done, dead, zone()));
  };
  const onStart = (event: TouchEvent) => {
    settle();
    // synthetic touch events can come without touch lists
    const touch = event.touches?.[0];
    const box = zone()?.getBoundingClientRect();
    const over = touch && box && touch.clientX >= box.left && touch.clientX <= box.right && touch.clientY >= box.top && touch.clientY <= box.bottom;
    start = event.touches?.length === 1 && touch && over && phone()
      ? { x: touch.clientX, y: touch.clientY, at: event.timeStamp, event, switches }
      : null;
  };
  const onEnd = (event: TouchEvent) => {
    const began = start;
    start = null;
    const touch = event.changedTouches?.[0];
    if (!began || !touch || scrolled > began.at - GLIDE_STOP_MS || event.timeStamp - began.at > TAP_MAX_MS || Math.hypot(touch.clientX - began.x, touch.clientY - began.y) > TAP_SLOP) return;
    tap = { x: touch.clientX, y: touch.clientY, target: began.event.target, events: [began.event, event], live: false, switches: began.switches, timer: setTimeout(settle, TAP_SETTLE_MS) };
    recent = [...recent, { at: performance.now(), x: touch.clientX, y: touch.clientY, target: began.event.target, clicked: false }].slice(-BACK_TAPS_KEPT);
  };
  const onLive = (event: Event) => {
    if (event.type === "click" && recent.length) recent[recent.length - 1].clicked = true;
    if (tap && onPage(event.target)) tap.live = true;
  };
  const onScroll = (event: Event) => {
    if (isBottomFollowScroll(event)) return;
    scrolled = event.timeStamp;
    onLive(event);
  };
  const onCancel = () => {
    start = null;
  };
  // taps are only stored; the page is read here, once, and only when Back or leaving the app follows them
  const read = (cause: "back" | "hidden", closing: string[]) => {
    const at = performance.now();
    const taps = recent.filter((each) => at - each.at <= BACK_WINDOW_MS);
    recent = [];
    if (taps.length < BACK_TAPS || !phone()) return;
    const hits = taps.map((each) => document.elementFromPoint(each.x, each.y));
    // the viewer zooms and hides its bar on taps that open and close nothing
    if (hits.some((hit) => hit?.closest("[data-media-viewer]:not([data-closing])"))) return;
    const line = backUnfreezeLine(taps, hits, at, cause, closing, shot(view));
    clearTimeout(after);
    after = setTimeout(() => send({ ...line, after: shot(view) }), TAP_SETTLE_MS);
  };
  const onStack = (back?: string[]) => {
    if (back) read("back", back);
    else recent = [];
  };
  // a Back that leaves the app fires no popstate
  const onHidden = () => {
    if (document.visibilityState === "hidden") read("hidden", []);
  };
  backStack = onStack;
  document.addEventListener("visibilitychange", onHidden);
  document.addEventListener("touchstart", onStart, { capture: true, passive: true });
  document.addEventListener("touchend", onEnd, { capture: true, passive: true });
  document.addEventListener("touchcancel", onCancel, { capture: true, passive: true });
  for (const name of ["click", "focusin"]) document.addEventListener(name, onLive, { capture: true, passive: true });
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  return () => {
    if (tap) clearTimeout(tap.timer);
    clearTimeout(after);
    if (backStack === onStack) backStack = () => {};
    document.removeEventListener("touchstart", onStart, true);
    document.removeEventListener("touchend", onEnd, true);
    document.removeEventListener("touchcancel", onCancel, true);
    for (const name of ["click", "focusin"]) document.removeEventListener(name, onLive, true);
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("visibilitychange", onHidden);
  };
}

function describeNode(node: Element | null | undefined): string {
  if (!node) return "";
  const data = Object.keys(node instanceof HTMLElement ? node.dataset : {}).slice(0, 3).map((key) => `[${key}]`).join("");
  return `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""}${data}`.slice(0, 120);
}

function describeFlagged(node: Element): string {
  const style = getComputedStyle(node);
  const flags = [node.hasAttribute("data-closing") && "closing", node.hasAttribute("inert") && "inert", style.pointerEvents === "none" && "no-pointer", style.zIndex !== "auto" && `z${style.zIndex}`].filter(Boolean).join(",");
  return `${describeNode(node)}${flags ? ` {${flags}}` : ""}`.slice(0, 120);
}

function describePath(node: Element | null): string[] {
  const path: string[] = [];
  for (let at = node; at && path.length < 10; at = at.parentElement) path.push(describeFlagged(at));
  return path;
}

function shot(view: () => string): Shot {
  return {
    back: Math.min(backDepth(window.history.state), 1000),
    view: view().slice(0, 120),
    layers: [...document.querySelectorAll(LAYERS)].slice(0, 8).map(describeFlagged),
    active: describeNode(document.activeElement),
  };
}

function backUnfreezeLine(taps: Touched[], hits: (Element | null)[], at: number, cause: "back" | "hidden", closing: string[], before: Shot) {
  const viewport = window.visualViewport;
  return {
    kind: "back-unfreeze",
    cause,
    closing: closing.slice(0, 8).map((key) => key.slice(0, 120)),
    taps: taps.map((each, index) => ({
      ago: Math.round(at - each.at),
      clicked: each.clicked,
      target: describeNode(each.target instanceof Element ? each.target : null),
      hit: describeNode(hits[index]),
      path: describePath(hits[index]).slice(0, 6),
    })),
    before,
    viewport: `${Math.round(viewport?.width ?? 0)}x${Math.round(viewport?.height ?? 0)}+${Math.round(viewport?.offsetTop ?? 0)} ${window.innerWidth}x${window.innerHeight}`,
    build: document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]')?.getAttribute("src")?.slice(0, 80) ?? "",
    sinceSwitch: lastSwitch ? Math.round(performance.now() - lastSwitch) : -1,
    focused: document.hasFocus(),
    visibility: document.visibilityState,
    userAgent: navigator.userAgent.slice(0, 512),
  };
}

/** Why a chat page under the finger could take no hits: its box, hit-test styles and transform. Only tags, ids and data names. */
function describeBox(node: Element): string {
  const style = getComputedStyle(node);
  const box = node.getBoundingClientRect();
  const transform = node instanceof HTMLElement ? node.style.transform || "none" : "none";
  return `${describeNode(node)} ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)} pe:${style.pointerEvents} vis:${style.visibility} display:${style.display} op:${style.opacity} cv:${style.getPropertyValue("content-visibility") || "-"} tf:${transform}${node.closest("[inert]") ? " inert" : ""}`.slice(0, 200);
}

function describeMotion(node: Element | null | undefined): string {
  if (!(node instanceof HTMLElement)) return "";
  const animations = node.getAnimations?.() ?? [];
  return `${node.style.transform || "none"} ${animations.map((animation) => `${animation.playState}@${Math.round(Number(animation.currentTime ?? -1))}`).join(" ")}`.trim().slice(0, 200);
}

function deadTapLine(tap: Tap, taps: number, root: Element | null) {
  const hit = document.elementFromPoint(tap.x, tap.y);
  const pages = [...root?.querySelectorAll("[data-phone-chat-page]") ?? []].slice(0, 4);
  const viewport = window.visualViewport;
  return {
    kind: "dead-taps",
    taps,
    hit: describeNode(hit),
    path: describePath(hit),
    target: describeNode(tap.target instanceof Element ? tap.target : null),
    targetPath: describePath(tap.target instanceof Element ? tap.target : null),
    onTarget: Boolean(hit && tap.target instanceof Node && (hit === tap.target || hit.contains(tap.target) || tap.target.contains(hit))),
    prevented: tap.events.filter((event) => event.defaultPrevented).map((event) => event.type),
    active: describeNode(document.activeElement),
    stage: describeMotion(pages[0]?.parentElement),
    stageBox: pages[0]?.parentElement ? describeBox(pages[0].parentElement) : "",
    pages: pages.map(describeBox),
    stack: (document.elementsFromPoint?.(tap.x, tap.y) ?? []).slice(0, 6).map(describeNode),
    rider: describeMotion(document.querySelector("[data-phone-menu]")),
    idle: document.documentElement.getAttribute("data-orbit-idle") ?? "",
    held: [...document.querySelectorAll("[data-closing], [data-sheet-moving], [inert]")].slice(0, 10).map(describeNode),
    back: Math.min(backDepth(history.state), 1000),
    viewport: `${Math.round(viewport?.width ?? 0)}x${Math.round(viewport?.height ?? 0)}+${Math.round(viewport?.offsetTop ?? 0)} ${window.innerWidth}x${window.innerHeight}`,
    build: document.querySelector<HTMLScriptElement>('script[src*="/assets/index-"]')?.getAttribute("src")?.slice(0, 80) ?? "",
    sinceSwitch: lastSwitch ? Math.round(performance.now() - lastSwitch) : -1,
    focused: document.hasFocus(),
    visibility: document.visibilityState,
    userAgent: navigator.userAgent.slice(0, 512),
  };
}

function postChatSwitch(line: Record<string, unknown>) {
  setTimeout(() => {
    void fetch(CHAT_SWITCH_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(line), keepalive: true }).catch(() => {});
  }, 0);
}
