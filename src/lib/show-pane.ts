import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { z } from "zod";
import type { Message } from "@/state/store";
import { prefersReducedMotion } from "./arrival-glow";
import { elsewhereOf, linkedFileSrc, localLinks, showKind, type ShowKind } from "./chat-media";
import { isPhone } from "./phone-swipe";
import { SHORTCUTS } from "./shortcuts";
import { trackScreen } from "./usage-stats";
import { isVoiceLine } from "../../shared/live-call";
import { appMakerPick, isAppMakerSend, isUniversePage, madePages } from "../../shared/app-maker";

export { elsewhereOf, elsewhereSrc, linkedFileSrc, localLinks, rowOf, showKind, showName, type ShowKind } from "./chat-media";

export type PaneKind = ShowKind | "text" | "folder";

export interface ShowItem {
  threadId: string;
  path: string;
  kind: PaneKind;
  /** a room file's own URL, or a bot's file read from another PC; one on this PC goes through linked-file */
  src?: string;
}

const folderSchema = z.object({
  files: z.array(z.object({ name: z.string().min(1), path: z.string().min(1), size: z.number(), modified: z.number() })),
  more: z.number(),
});

const silentSchema = z.object({ silent: z.literal(true) });

export type FolderListing = z.infer<typeof folderSchema>;

const listed = new Map<string, FolderListing>();
const folderViews = new Map<string, (listing: FolderListing) => void>();

/** A linked folder's files from this PC's server: null when it won't list them, undefined when nothing answered; `deviceId` asks that PC instead. */
export async function linkedFolder(threadId: string, path: string, deviceId?: string | null, row?: string): Promise<FolderListing | null | undefined> {
  const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/linked-folder?path=${encodeURIComponent(path)}${row ? `&row=${encodeURIComponent(row)}` : ""}${deviceId ? `&elsewhere=${encodeURIComponent(deviceId)}` : ""}`).catch(() => null);
  const body: unknown = await res?.json().catch(() => null);
  if (!res || silentSchema.safeParse(body).success) return undefined;
  return (res.ok && folderSchema.safeParse(body).data) || null;
}

/** Shows a folder its link just listed, so the pane draws that listing without asking again. */
export function showFolder(threadId: string, path: string, listing: FolderListing, src?: string) {
  const item: ShowItem = src ? { threadId, path, kind: "folder", src } : { threadId, path, kind: "folder" };
  const key = viewKey(item);
  const view = folderViews.get(key);
  if (view) view(listing);
  else listed.set(key, listing);
  showItem(item);
}

/** An open folder takes each listing its link hands over, since showItem keeps the same item as it is. */
export function watchFolder(item: ShowItem, take: (listing: FolderListing) => void): () => void {
  const key = viewKey(item);
  folderViews.set(key, take);
  return () => {
    if (folderViews.get(key) === take) folderViews.delete(key);
  };
}

export function takeFolder(item: ShowItem): FolderListing | null {
  const key = viewKey(item);
  const listing = listed.get(key) ?? null;
  listed.delete(key);
  return listing;
}

let showing: ShowItem | null = null;
let media: string | null = null;
let checking: string | null = null;
let mapping: string | null = null;
let working: string | null = null;
let timeline: string | null = null;
let tools: string | null = null;
let terminal: string | null = null;
let folders: string | null = null;
// Activity is a session pick only. Older builds discard all saved tabs on an unknown name.
const activityPicks = new Set<string>();
type MemberAction = "guestLink" | "addBot";
let groupTab: { threadId: string; tab: "people" | "activity"; action?: MemberAction } | null = null;
let workerFocus: { threadId: string; workerId?: string; seq: number } | null = null;
let workerFocusSeq = 0;
const last = new Map<string, ShowItem>();
const listeners = new Set<() => void>();
let turn = 0;
const emit = () => { turn++; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

let front = "";
/** App names the chat on screen and what lies over it. The pane is left out: it can open or shut by itself, and `turn` tells when the person did it. */
export const setFront = (layers: string[]) => { front = layers.filter((layer) => layer !== "pane").join(); };

/** Takes the turn for a tap whose answer comes later. The check it returns stays true while the person is still there: nothing tapped, opened or shut since, no other chat, nothing laid over this one. */
export function takeTurn(): () => boolean {
  const mine = ++turn;
  const at = front;
  return () => turn === mine && front === at;
}

export const PANE_TAB_KEY = "omb-pane-tab";
const fileTab = z.object({ threadId: z.string(), path: z.string(), kind: z.enum(["image", "pdf", "page", "text", "folder"]), src: z.string().optional() });
const paneTab = z.union([z.enum(["media", "map", "workers", "timeline"]), fileTab]);
type PaneTab = z.infer<typeof paneTab>;
const openedTab = z.union([z.enum(["workers", "media", "check", "map", "timeline"]), fileTab]);
const ownTab = z.enum(["terminal", "folders"]);
type OwnTab = z.infer<typeof ownTab>;
const isOwn = (tab: PaneEntry): tab is OwnTab => tab === "terminal" || tab === "folders";
export type PaneEntry = z.infer<typeof openedTab> | OwnTab;
export type KeptTab = boolean | -1 | 1;
export type PaneTool = Exclude<PaneEntry, ShowItem>;
export const PANE_TOOLS: readonly PaneTool[] = ["workers", "media", "check", "map", "folders", "timeline", "terminal"];
// Alt plus the letter opens or shuts the tool. Alt+M, R, T, I and U are taken app-wide and V by Muse's voice input; Terminal keeps Ctrl+`.
export const PANE_KEY: Record<Exclude<PaneTool, "terminal">, string> = { workers: SHORTCUTS.workers[1], media: SHORTCUTS.media[1], check: SHORTCUTS.check[1], map: SHORTCUTS.map[1], folders: SHORTCUTS.folders[1], timeline: SHORTCUTS.timeline[1] };
export const PANE_TABS_KEY = "omb-pane-tabs";
// An older build drops every chat's saved tabs on a name it does not know, so Terminal and Folders keep their places and their pick apart.
const OWN_TABS_KEY = "omb-pane-own-tabs";
const ownTabs = z.object({ at: z.array(z.tuple([ownTab, z.number()])).default([]), on: ownTab.optional() });
/** The path a link asked for, where the file it opened goes by another one: its line number is no part of the name. */
function askedPath({ path, src }: ShowItem): string | null {
  const asked = src && /\/linked-file\?/.test(src) ? new URLSearchParams(src.split("?")[1]).get("path") : null;
  return asked === path ? null : asked;
}
export const tabKey = (tab: PaneEntry) => typeof tab === "string" ? tab
  : `file:${askedPath(tab) === null ? tab.src ?? tab.path : elsewhereOf(tab.src) ? tab.src!.replace(/([?&]path=)[^&]*/, (_, name: string) => name + encodeURIComponent(tab.path)) : tab.path}`;
const opened = new Map<string, PaneEntry[]>();
const NO_TABS: PaneEntry[] = [];

// A file on another PC opens by a tap alone: its tab is not saved, and no pane comes back on it.
const farTab = (tab: PaneEntry) => typeof tab !== "string" && elsewhereOf(tab.src) !== null;

function saved<T>(key: string, kind: z.ZodType<T>): Record<string, T> {
  try {
    return z.record(z.string(), kind).catch({}).parse(JSON.parse(globalThis.localStorage?.getItem(key) ?? "{}"));
  } catch {
    return {};
  }
}

function save<T>(key: string, kind: z.ZodType<T>, threadId: string, value: T) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify({ ...saved(key, kind), [threadId]: value }));
  } catch {
    // Storage blocked: it lasts until the app closes.
  }
}

/** A chat's open tabs in the order the user left them. */
export function paneTabs(threadId: string): PaneEntry[] {
  let tabs = opened.get(threadId);
  if (!tabs) {
    const selected = saved(PANE_TAB_KEY, paneTab)[threadId];
    const unique = new Map<string, PaneEntry>();
    for (const tab of saved(PANE_TABS_KEY, z.array(openedTab))[threadId] ?? (selected ? [selected] : NO_TABS)) {
      const key = tabKey(tab);
      const prior = unique.get(key);
      if (typeof prior === "object" && typeof selected === "object" && prior.path === selected.path && prior.src === selected.src) continue;
      unique.set(key, tab);
    }
    tabs = [...unique.values()];
    for (const [tab, at] of saved(OWN_TABS_KEY, ownTabs)[threadId]?.at ?? []) tabs = tabs.toSpliced(at, 0, tab);
    opened.set(threadId, tabs);
  }
  return tabs;
}

function keepTabs(threadId: string, tabs: PaneEntry[]) {
  const keys = new Set(tabs.map(tabKey));
  for (const tab of opened.get(threadId) ?? []) if (typeof tab !== "string" && !keys.has(tabKey(tab))) lines.delete(viewKey(tab));
  opened.set(threadId, tabs);
  const kept = tabs.filter((tab) => !farTab(tab));
  save(PANE_TABS_KEY, z.array(openedTab), threadId, kept.filter((tab) => !isOwn(tab)));
  save(OWN_TABS_KEY, ownTabs, threadId, { ...saved(OWN_TABS_KEY, ownTabs)[threadId], at: kept.flatMap((tab, at): [OwnTab, number][] => isOwn(tab) ? [[tab, at]] : []) });
}

function addTab(threadId: string, tab: PaneEntry): boolean {
  const tabs = paneTabs(threadId);
  const at = tabs.findIndex((entry) => tabKey(entry) === tabKey(tab));
  const was = tabs[at];
  if (was && (typeof was === "string" || typeof tab === "string" || was.src === tab.src)) return false;
  const entry = typeof tab === "string" ? tab : { threadId: tab.threadId, path: tab.path, kind: tab.kind, src: tab.src };
  keepTabs(threadId, at < 0 ? [...tabs, entry] : tabs.with(at, entry));
  return true;
}

export function usePaneTabs(threadId?: string): readonly PaneEntry[] {
  return useSyncExternalStore(subscribe, () => threadId ? paneTabs(threadId) : NO_TABS, () => NO_TABS);
}

/** Moves a tab in front of `before`, or to the end. */
export function moveTab(threadId: string, key: string, before: string | null) {
  const tabs = paneTabs(threadId);
  const moving = tabs.find((entry) => tabKey(entry) === key);
  if (!moving || key === before) return;
  const rest = tabs.filter((entry) => entry !== moving);
  const at = before === null ? -1 : rest.findIndex((entry) => tabKey(entry) === before);
  keepTabs(threadId, at < 0 ? [...rest, moving] : [...rest.slice(0, at), moving, ...rest.slice(at)]);
  emit();
}

/** The key of the tab this chat's pane is on; null on the tool list or with no pane. */
export const onTab = (threadId: string): string | null =>
  terminal === threadId ? "terminal" : working === threadId ? "workers" : mapping === threadId ? "map" : folders === threadId ? "folders" : timeline === threadId ? "timeline" : media === threadId ? "media" : checking === threadId ? "check" : tools === threadId ? null : showing?.threadId === threadId ? tabKey(showing) : null;

/** Closes one tab; the open one hands over to `next`, else to the tool list, in one update so the pane never shuts between them. */
export function closeTab(threadId: string, key: string, next: PaneEntry | null) {
  const tabs = paneTabs(threadId);
  if (!tabs.some((entry) => tabKey(entry) === key)) return;
  const was = onTab(threadId);
  keepTabs(threadId, tabs.filter((entry) => tabKey(entry) !== key));
  if (showing?.threadId === threadId && tabKey(showing) === key) showing = null;
  if (checking === threadId && key === "check") checking = null;
  if (was === key && next && next !== "check") {
    pick(threadId, next);
    openEntry(threadId, next);
  } else if (was === key) openEntry(threadId, "tools");
  emit();
}

/** Closes every tab in this chat except `key`, keeping `key` open and selected. */
export function closeOtherTabs(threadId: string, key: string) {
  const tabs = paneTabs(threadId);
  const keep = tabs.find((entry) => tabKey(entry) === key);
  if (!keep) return;
  const was = onTab(threadId);
  const open = paneOpen(threadId) || checking === threadId;
  const covered = groupTab?.threadId === threadId || activityPicks.has(threadId);
  keepTabs(threadId, [keep]);
  if (showing?.threadId === threadId && tabKey(showing) !== key) showing = null;
  if (checking === threadId && key !== "check") checking = null;
  if (keep !== "check") pick(threadId, keep);
  if (open && (was !== key || covered)) openEntry(threadId, keep === "check" ? "tools" : keep);
  emit();
}

/** Closes every tab in this chat, handing an open pane to the tool list. */
export function closeAllTabs(threadId: string) {
  const tabs = paneTabs(threadId);
  const was = onTab(threadId);
  if (!tabs.length && !was) return;
  keepTabs(threadId, []);
  if (showing?.threadId === threadId) showing = null;
  if (checking === threadId) checking = null;
  if (was) {
    if (groupTab?.threadId === threadId || activityPicks.has(threadId)) {
      tools = threadId;
      media = mapping = working = timeline = terminal = folders = null;
    } else openEntry(threadId, "tools");
  }
  emit();
}
const picked = new Map<string, PaneTab | OwnTab>();
const lastPick = (threadId: string) => picked.get(threadId) ?? saved(OWN_TABS_KEY, ownTabs)[threadId]?.on ?? saved(PANE_TAB_KEY, paneTab)[threadId];

function pick(threadId: string, tab: PaneTab | OwnTab) {
  picked.set(threadId, tab);
  if (farTab(tab)) return;
  save(OWN_TABS_KEY, ownTabs, threadId, { ...saved(OWN_TABS_KEY, ownTabs)[threadId], on: isOwn(tab) ? tab : undefined });
  if (!isOwn(tab)) save(PANE_TAB_KEY, paneTab, threadId, tab);
}

// The pane is in one chat: a tab fronted in another chat lets go of the file this one showed.
function leaveFile(threadId: string) {
  if (showing?.threadId !== threadId) showing = null;
}

let pulses = 0;

const PANE_SCREENS = { file: "pane-files", map: "pane-code", media: "pane-media", check: "pane-check", timeline: "pane-timeline" } as const;
/** A tab came to the front, by click, key, link or restore; Workers and Terminal count in their own views. */
const fronted = (tab: keyof typeof PANE_SCREENS) => trackScreen(PANE_SCREENS[tab]);

// Group tabs cover the open tool until another tab opens.
function clearGroupTab(threadId: string): boolean {
  activityPicks.delete(threadId);
  if (groupTab?.threadId !== threadId) return false;
  groupTab = null;
  return true;
}

export function showGroupTab(threadId: string, tab: "people" | "activity") {
  if (groupTab?.threadId === threadId && groupTab.tab === tab) return;
  if (tab === "activity") activityPicks.add(threadId);
  else activityPicks.delete(threadId);
  workerFocus = null;
  groupTab = { threadId, tab };
  emit();
}

/** Opens this group's side pane straight on the Members tab. */
export function openGroupPeople(threadId: string, action?: MemberAction) {
  if (!paneOpen(threadId)) openWorkers(threadId);
  showGroupTab(threadId, "people");
  if (action) {
    groupTab = { threadId, tab: "people", action };
    emit();
  }
}

/** Opens Members at this group's guest link. */
export function openGuestLink(threadId: string) {
  openGroupPeople(threadId, "guestLink");
}

/** Also take the request that opened the tab before its controls mounted. */
export function useMemberAction(threadId: string, action: MemberAction, show: () => void) {
  useEffect(() => {
    const take = () => {
      if (groupTab?.threadId !== threadId || groupTab.action !== action) return;
      groupTab.action = undefined;
      show();
    };
    take();
    return subscribe(take);
  }, [threadId, action]);
}

export const groupTabThread = () => groupTab?.threadId;
export const groupTabKind = (threadId: string) => (groupTab?.threadId === threadId ? groupTab.tab : undefined);

export function useGroupTab(threadId?: string) {
  return useSyncExternalStore(
    subscribe,
    () => !threadId ? undefined
      : activityPicks.has(threadId) ? "activity"
      : groupTab?.threadId === threadId ? groupTab.tab
      : working === threadId ? "people"
      : undefined,
    () => undefined,
  );
}

export function useWorkerFocus(threadId?: string) {
  return useSyncExternalStore(subscribe, () => (threadId && workerFocus?.threadId === threadId ? workerFocus : undefined), () => undefined);
}

/** False when this exact file was already on the Show tab, so nothing changed. */
function openItem(next: ShowItem): boolean {
  last.set(next.threadId, next);
  const added = addTab(next.threadId, next);
  const lifted = clearGroupTab(next.threadId);
  if (!media && !checking && !mapping && !working && !timeline && !tools && !terminal && !folders && showing?.threadId === next.threadId && showing.path === next.path && tabKey(showing) === tabKey(next)) {
    if (showing.src !== next.src) showing = next;
    if (added || lifted) emit();
    return false;
  }
  showing = next;
  media = null;
  checking = null;
  mapping = null;
  working = null;
  timeline = null;
  tools = null;
  terminal = null;
  folders = null;
  fronted("file");
  emit();
  return true;
}

const fileViews = new Map<string, (alone?: boolean) => void>();
const viewKey = (item: ShowItem) => `${item.threadId}\n${tabKey(item)}`;

/** A mounted preview can be reopened from Code or chat even while another tab is in front. */
export function watchFile(item: ShowItem, refresh: (alone?: boolean) => void) {
  const key = viewKey(item);
  fileViews.set(key, refresh);
  return () => {
    if (fileViews.get(key) === refresh) fileViews.delete(key);
  };
}

const lines = new Map<string, number>();

/** The line the last click on a link of this file named, once. */
export function takeLine(item: ShowItem): number | undefined {
  const line = lines.get(viewKey(item));
  lines.delete(viewKey(item));
  return line;
}

/** A file click refreshes its preview, at its link's line, and pulses it if already showing. Tab selection does neither. */
export function showItem(next: ShowItem, explicit = true) {
  pick(next.threadId, next);
  if (explicit) lines.delete(viewKey(next));
  const line = explicit && next.kind === "text" && /:(\d+)(?::\d+)?$/.exec(askedPath(next) ?? "");
  if (line && !next.path.endsWith(line[0])) lines.set(viewKey(next), Number(line[1]));
  if (explicit) fileViews.get(viewKey(next))?.();
  if (openItem(next)) return;
  if (explicit && !prefersReducedMotion()) pulses++;
  emit();
}

export function usePanePulse(): number {
  return useSyncExternalStore(subscribe, () => pulses, () => 0);
}

function openMedia(threadId: string) {
  addTab(threadId, "media");
  const lifted = clearGroupTab(threadId);
  if (media === threadId) { if (lifted) emit(); return; }
  fronted("media");
  media = threadId;
  leaveFile(threadId);
  checking = null;
  mapping = null;
  working = null;
  timeline = null;
  tools = null;
  terminal = null;
  folders = null;
  emit();
}

export function showMedia(threadId: string) {
  pick(threadId, "media");
  openMedia(threadId);
}

/** Fronts the Check tab; the checker itself lives in verify-watch. */
export function showCheck(threadId: string) {
  addTab(threadId, "check");
  const lifted = clearGroupTab(threadId);
  if (checking === threadId) { if (lifted) emit(); return; }
  fronted("check");
  checking = threadId;
  leaveFile(threadId);
  media = null;
  mapping = null;
  working = null;
  timeline = null;
  tools = null;
  terminal = null;
  folders = null;
  emit();
}

export const checkThread = () => checking;

type PaneAt = { showing: ShowItem | null; media: string | null; checking: string | null; mapping: string | null; working: string | null; timeline: string | null; tools: string | null; terminal: string | null; folders: string | null; groupTab: { threadId: string; tab: "people" | "activity" } | null };
let parked: PaneAt | null = null;

/** Shuts the pane but keeps the tab it was on, for unparkShow. */
export function parkShow() {
  const was = { showing, media, checking, mapping, working, timeline, tools, terminal, folders, groupTab };
  closeShow();
  parked = was;
}

/** Brings back the parked pane when it was this chat's; forgets it either way. */
export function unparkShow(threadId?: string): boolean {
  const was = parked;
  parked = null;
  if (!was || !threadId || ![was.showing?.threadId, was.media, was.checking, was.mapping, was.working, was.timeline, was.tools, was.terminal, was.folders].includes(threadId)) return false;
  ({ showing, media, checking, mapping, working, timeline, tools, terminal, folders, groupTab } = was);
  emit();
  return true;
}

export type PaneHop = { threadId: string; at: PaneAt; terminalTab: boolean; pick?: PaneTab | OwnTab };

/** Where this chat's pane stood before the terminal took it, for endPaneHop; null while it was shut. */
export function paneHop(threadId: string): PaneHop | null {
  if (!paneOpen(threadId) && checking !== threadId) return null;
  return { threadId, at: { showing, media, checking, mapping, working, timeline, tools, terminal, folders, groupTab }, terminalTab: paneTabs(threadId).includes("terminal"), pick: lastPick(threadId) };
}

/** Puts the pane back where paneHop found it, without the Terminal tab the hop added; a tab closed meanwhile falls to another tab, else the tool list. */
export function endPaneHop(hop: PaneHop) {
  if (hop.pick) pick(hop.threadId, hop.pick);
  if (!hop.terminalTab) keepTabs(hop.threadId, paneTabs(hop.threadId).filter((tab) => tab !== "terminal"));
  const { at, threadId } = hop;
  const was = at.showing?.threadId === threadId ? tabKey(at.showing) : at.media === threadId ? "media" : at.checking === threadId ? "check" : at.mapping === threadId ? "map" : at.working === threadId ? "workers" : at.timeline === threadId ? "timeline" : at.folders === threadId ? "folders" : null;
  const tabs = paneTabs(threadId);
  if (was && !tabs.some((tab) => tabKey(tab) === was)) {
    openEntry(threadId, tabs.find((tab) => tab !== "terminal") ?? "tools");
    return;
  }
  ({ showing, media, checking, mapping, working, timeline, tools, terminal, folders } = at);
  emit();
}

export function closeShow() {
  parked = null;
  // App shuts the pane at each chat switch, also one that is shut already.
  turn++;
  if (!showing && !media && !checking && !mapping && !working && !timeline && !tools && !terminal && !folders && !groupTab) return;
  showing = null;
  media = null;
  checking = null;
  mapping = null;
  working = null;
  timeline = null;
  tools = null;
  terminal = null;
  folders = null;
  groupTab = null;
  workerFocus = null;
  emit();
}

export const lastShown = (threadId: string) => last.get(threadId);

const paneOpen = (threadId: string) => showing?.threadId === threadId || media === threadId || mapping === threadId || working === threadId || timeline === threadId || tools === threadId || terminal === threadId || folders === threadId;

/** Whether this chat's pane is open on any tab, by the same check togglePane uses. */
export function usePaneOpen(threadId: string): boolean {
  return useSyncExternalStore(subscribe, () => paneOpen(threadId), () => false);
}

type PaneWorkers = "listed" | "tab" | "activity";

export function togglePane(threadId: string, map?: "idle" | "live", workers?: PaneWorkers) {
  if (paneOpen(threadId)) return closeShow();
  if (workers === "activity" && !picked.has(threadId)) activityPicks.add(threadId);
  openEntry(threadId, nextTab(threadId, map, workers));
}

/** Opens this chat's pane where the header button would, and leaves an open one as it is. */
export function showPane(threadId: string) {
  if (!paneOpen(threadId)) openEntry(threadId, nextTab(threadId));
}

/** Where an open pane lands when it follows a chat switch: the new chat's own tab, else its tool list. `check`: the chat has a check its Check tab can open. */
const followTab = (threadId: string, map: boolean, check: boolean) => nextTab(threadId, map ? "idle" : undefined, "tab", check, false);

/** On desktop an open pane goes along to a chat it does not show yet: the tab it lands on there, so that chat draws it in the same render and it never shuts in between. */
export function hopTab(threadId: string, open: readonly (string | null | undefined)[], checking: string | null, map: boolean, check: boolean) {
  return open.some(Boolean) && ![...open, checking].includes(threadId) ? followTab(threadId, map, check) : undefined;
}

export function followPane(threadId: string, map: boolean, check: boolean) {
  const tab = followTab(threadId, map, check);
  openEntry(threadId, tab);
  return tab;
}

function openEntry(threadId: string, tab: PaneEntry | "tools") {
  if (tab === "tools") openTools(threadId);
  else if (tab === "workers") openWorkers(threadId, activityPicks.has(threadId));
  else if (tab === "map") openMap(threadId);
  else if (tab === "timeline") openTimeline(threadId);
  else if (tab === "folders") openFolders(threadId);
  else if (tab === "media") openMedia(threadId);
  else if (tab === "check") showCheck(threadId);
  else if (tab === "terminal") showTerminal(threadId);
  else openItem(tab);
}

/** Whether the header button would open this chat's pane on Media, or on the tool list a click from it. */
export function paneLeadsToMedia(threadId: string, map?: "idle" | "live", workers?: PaneWorkers) {
  const tab = nextTab(threadId, map, workers);
  return tab === "media" || tab === "tools";
}

function nextTab(threadId: string, map?: "idle" | "live", workers?: PaneWorkers, check = false, shell = true): PaneEntry | "tools" {
  if (workers === "listed" || activityPicks.has(threadId)) return "workers";
  const tabs = paneTabs(threadId);
  const tab = lastPick(threadId);
  // Terminal starts a shell and takes the cursor: only a chat left on it opens there, and never by a chat switch.
  const usable = (entry: PaneEntry) => typeof entry !== "string" ? !farTab(entry) : entry === "media" || (entry === "terminal" ? shell && tab === entry && !isPhone() : entry === "workers" ? Boolean(workers) : entry === "check" ? check : Boolean(map));
  return (tab && tabs.find((entry) => tabKey(entry) === tabKey(tab) && usable(entry))) ?? tabs.find(usable) ?? "tools";
}

function openTools(threadId: string) {
  const lifted = clearGroupTab(threadId);
  if (tools === threadId) { if (lifted) emit(); return; }
  tools = threadId;
  leaveFile(threadId);
  media = null;
  checking = null;
  mapping = null;
  working = null;
  timeline = null;
  terminal = null;
  folders = null;
  emit();
}

/** The thread whose pane has no tab open and shows the tool list. */
export function useToolsThread(): string | null {
  return useSyncExternalStore(subscribe, () => tools, () => null);
}

export function useShowItem(): ShowItem | null {
  return useSyncExternalStore(subscribe, () => showing, () => null);
}

/** The thread whose pane is on the Media tab. */
export function useMediaThread(): string | null {
  return useSyncExternalStore(subscribe, () => media, () => null);
}

/** The thread whose pane is on the Check tab. */
export function useCheckThread(): string | null {
  return useSyncExternalStore(subscribe, () => checking, () => null);
}

function openMap(threadId: string) {
  addTab(threadId, "map");
  const lifted = clearGroupTab(threadId);
  if (mapping === threadId) { if (lifted) emit(); return; }
  fronted("map");
  mapping = threadId;
  leaveFile(threadId);
  checking = null;
  media = null;
  working = null;
  timeline = null;
  tools = null;
  terminal = null;
  folders = null;
  emit();
}

export function showMap(threadId: string) {
  pick(threadId, "map");
  openMap(threadId);
}

export function useMapThread(): string | null {
  return useSyncExternalStore(subscribe, () => mapping, () => null);
}

function openWorkers(threadId: string, activity = false, workerId?: string) {
  addTab(threadId, "workers");
  const lifted = !activity && clearGroupTab(threadId);
  if (activity) groupTab = { threadId, tab: "activity" };
  else workerFocus = { threadId, workerId, seq: ++workerFocusSeq };
  if (working === threadId) { if (lifted || !activity) emit(); return; }
  working = threadId;
  leaveFile(threadId);
  checking = null;
  media = null;
  mapping = null;
  timeline = null;
  tools = null;
  terminal = null;
  folders = null;
  emit();
}

export function showWorkers(threadId: string, workerId?: string) {
  pick(threadId, "workers");
  openWorkers(threadId, false, workerId);
}

/** The thread whose pane is on the Workers tab. */
export function useWorkersThread(): string | null {
  return useSyncExternalStore(subscribe, () => working, () => null);
}

function openTimeline(threadId: string) {
  addTab(threadId, "timeline");
  const lifted = clearGroupTab(threadId);
  if (timeline === threadId) { if (lifted) emit(); return; }
  fronted("timeline");
  timeline = threadId;
  leaveFile(threadId);
  checking = null;
  media = null;
  mapping = null;
  working = null;
  tools = null;
  terminal = null;
  folders = null;
  emit();
}

export function showTimeline(threadId: string) {
  pick(threadId, "timeline");
  openTimeline(threadId);
}

/** The thread whose pane is on the Timeline tab. */
export function useTimelineThread(): string | null {
  return useSyncExternalStore(subscribe, () => timeline, () => null);
}

function openFolders(threadId: string) {
  addTab(threadId, "folders");
  const lifted = clearGroupTab(threadId);
  if (folders === threadId) { if (lifted) emit(); return; }
  folders = threadId;
  leaveFile(threadId);
  checking = null;
  media = null;
  mapping = null;
  working = null;
  timeline = null;
  tools = null;
  terminal = null;
  emit();
}

export function showFolders(threadId: string) {
  pick(threadId, "folders");
  openFolders(threadId);
}

/** The thread whose pane is on the Folders tab. */
export function useFoldersThread(): string | null {
  return useSyncExternalStore(subscribe, () => folders, () => null);
}

/** Fronts the Terminal tab; the shell itself lives in App, so it runs on with the tab closed. */
export function showTerminal(threadId: string) {
  pick(threadId, "terminal");
  addTab(threadId, "terminal");
  const lifted = clearGroupTab(threadId);
  if (terminal === threadId) { if (lifted) emit(); return; }
  terminal = threadId;
  leaveFile(threadId);
  checking = null;
  media = null;
  mapping = null;
  working = null;
  timeline = null;
  tools = null;
  folders = null;
  emit();
}

/** The thread whose pane is on the Terminal tab. */
export function useTerminalThread(): string | null {
  return useSyncExternalStore(subscribe, () => terminal, () => null);
}

export const showableLinks = (text: string) => localLinks(text).filter((path) => showKind(path));

/** Replies and current speakers whose pictures are already in the chat. */
export function picturedReplies(messages: readonly Message[]) {
  const pictured = new Set<string>();
  let shown = new Set<string>();
  let replies: Message[] = [];
  const close = () => {
    for (const reply of replies) if (shown.has(reply.from?.botId ?? "")) pictured.add(reply.id);
    shown = new Set();
    replies = [];
  };
  for (const message of messages) {
    if (message.role === "user") close();
    else if (message.kind === "screen" && (message.image || message.roomFiles?.length)) shown.add(message.from?.botId ?? "");
    else if (message.kind === "text") replies.push(message);
  }
  const tailPictures = shown;
  close();
  return { pictured, tailPictures };
}

export interface AutoShow {
  threadId?: string;
  /** message ids already weighed; null until the chat's first messages arrive */
  seen: ReadonlySet<string> | null;
  /** the turn the user closed the pane in */
  closedTurn?: string;
  /** the newest message when a linked page did not open */
  missedAt?: string;
}

export interface AutoShowStep {
  state: AutoShow;
  item: ShowItem | null;
}

const turnOf = (messages: readonly Message[]) => messages.findLast(message => message.role === "user" && !isVoiceLine(message))?.id ?? "";

const appPages = (messages: readonly Message[], folder?: string | null, idea = appMakerPick(messages)) => idea ? madePages(messages.slice(messages.indexOf(idea)), folder) : [];

/** Only the newest PDF or App maker's first page opens on arrival. */
export function autoShowStep(state: AutoShow, threadId: string, messages: readonly Message[], closed: boolean, folder?: string | null): AutoShowStep {
  if (state.threadId !== threadId) state = { threadId, seen: null };
  if (closed) state = { ...state, closedTurn: turnOf(messages), missedAt: undefined };
  if (!state.seen) return { state: messages.length ? { ...state, seen: new Set(messages.map(message => message.id)) } : state, item: null };
  const seen = new Set(state.seen);
  const missed = messages.findIndex((m) => m.id === state.missedAt);
  const first = appPages(messages, folder).find(({ id }) => messages.findIndex((m) => m.id === id) > missed);
  let path: string | undefined;
  // Older pages load above the seen ones, so only the tail past the last seen message is new.
  for (let i = messages.length - 1; i >= 0 && !state.seen.has(messages[i]!.id); i--) {
    const message = messages[i]!;
    seen.add(message.id);
    if (path || message.role !== "bot" || message.kind !== "text" || !message.text) continue;
    if (message.id === first?.id) path = first.path;
    path ??= showableLinks(message.text).findLast((link) => showKind(link) === "pdf");
  }
  const next = { ...state, seen };
  return { state: next, item: path && state.closedTurn !== turnOf(messages) ? { threadId, path, kind: showKind(path)! } : null };
}

/** `free`: nothing else holds the right slot, so opening on its own never closes what the user is looking at. */
export function useAutoShow(threadId: string | undefined, messages: readonly Message[], free: boolean, { folder, narrow, busy }: { folder?: string | null; narrow?: boolean; busy?: boolean } = {}) {
  const shown = useShowItem();
  const automatic = useRef<number>(undefined);
  const available = () => Boolean(threadId && (showing?.threadId === threadId && automatic.current === turn || !paneOpen(threadId) && checking !== threadId));
  const ready = useSyncExternalStore(subscribe, available, () => false);
  const state = useRef<AutoShow>({ seen: null });
  const was = useRef(shown);
  const probe = useRef<AbortController>(undefined);
  /** The first app while its bot still works on it, with the page as it was when it opened. */
  const app = useRef<{ item: ShowItem; text?: string }>(undefined);
  const idea = useMemo(() => appMakerPick(messages), [messages]);
  /** The ideas whose page was in front once. */
  const seenApps = useRef(new Set<string>());
  // A probe still out when the user picks another tab or file, or a newer file arrives, is stale.
  useEffect(() => () => probe.current?.abort(), [threadId, shown, free, ready, narrow, idea?.id]);
  useEffect(() => {
    const closed = Boolean(was.current && !shown && was.current.threadId === threadId);
    was.current = shown;
    if (!threadId) return;
    if (idea && shown?.kind === "page" && shown.threadId === threadId) seenApps.current.add(idea.id);
    const back = state.current.threadId !== threadId || !state.current.seen;
    const step = autoShowStep(state.current, threadId, messages, closed, folder);
    state.current = step.state;
    // The page linked last is the finished one: it takes the place of an earlier one that opened by itself and nobody used.
    const front = shown?.kind === "page" && shown.threadId === threadId && automatic.current === turn ? shown : undefined;
    const last = front && appPages(messages, folder).at(-1)?.path;
    const item: ShowItem | null = last && last !== front.path ? { threadId, path: last, kind: "page" } : step.item;
    // Until it opens, also while another chat was in front: the next line that names the page tries again.
    if (item?.kind === "page" || (back && busy && idea && !seenApps.current.has(idea.id))) state.current = { ...step.state, missedAt: messages.at(-1)?.id };
    // A file this PC can't serve would open a dead pane; its link still opens it in the browser.
    if (item && free && ready && (item.kind === "page" ? !shown || shown === front : !narrow)) {
      probe.current?.abort();
      const { signal } = probe.current = new AbortController();
      const page = item.kind === "page";
      const opening: typeof app.current = page && busy ? { item } : undefined;
      if (opening) app.current = opening;
      fetch(linkedFileSrc(item.threadId, item.path), { headers: page ? undefined : { Range: "bytes=0-0" }, signal })
        .then(async (res) => {
          if (page && (!res.ok || res.headers.has("x-sends-next") || Number.parseInt(res.headers.get("x-file-mark") ?? "") < (idea!.card?.answeredAt ?? idea!.at))) return;
          if (opening) opening.text = await res.text();
          if (signal.aborted || !available() || !(res.ok || res.status === 416)) return;
          // Nobody tapped, so a tap still waiting for its answer keeps its turn.
          const kept = turn;
          openItem(item);
          state.current = { ...state.current, missedAt: undefined };
          turn = kept;
          automatic.current = kept;
        }).catch(() => {});
    }
  }, [threadId, messages, shown, free, ready, folder, narrow]);
  // Its mark is a write's time, so a page written again unchanged is told by its text.
  useEffect(() => {
    if (busy || !threadId) return;
    if (!app.current || app.current.item.threadId !== threadId) {
      if (shown && isUniversePage(shown.path) && shown.threadId === threadId) fileViews.get(viewKey(shown))?.();
      // The person is at the phone: what it orders later shows on this page too.
      if (shown?.kind === "page" && shown.threadId === threadId && messages.some((row) => isAppMakerSend(row) && /^app-maker-(?:phone|scan)-/.test(row.sendId!))) fileViews.get(viewKey(shown))?.(true);
      return;
    }
    const { item, text } = app.current;
    app.current = undefined;
    fetch(linkedFileSrc(item.threadId, item.path)).then(async (res) => {
      if (res.ok && await res.text() !== text) fileViews.get(viewKey(item))?.(true);
    }).catch(() => {});
  }, [threadId, busy]);
}
