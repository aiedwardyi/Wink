import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type WheelEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { Activity, Download, ExternalLink, Folder, Maximize2, Minimize2, RefreshCw, Users, X } from "lucide-react";
import { fileText } from "../../shared/file-text";
import type { VerifyCardData } from "../../shared/live-verify";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { useFileState } from "@/lib/file-state";
import { useAskAgain } from "@/lib/use-when-back";
import { putLine, putPlace, readPlace, type TextPlace } from "@/lib/text-place";
import { mediaFile, type MediaSource } from "@/lib/show-media";
import { focusComposerIfAllowed } from "@/lib/focus-composer";
import { pageTheme } from "@/lib/page-theme";
import { openLosesSignIn, openOutside, saveFile } from "@/lib/open-file";
import { usePaneWidth } from "@/lib/pane-width";
import { closeAllTabs, closeOtherTabs, closeTab, elsewhereOf, elsewhereSrc, linkedFileSrc, linkedFolder, PANE_TOOLS, rowOf, showItem, showName, showGroupTab, tabKey, takeFolder, takeLine, takeTurn, usePanePulse, usePaneTabs, useGroupTab, useWorkerFocus, watchFile, watchFolder, type FolderListing, type KeptTab, type PaneEntry, type ShowItem } from "@/lib/show-pane";
import { neighborId } from "@/lib/phone-swipe";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useSkin } from "@/lib/skins";
import { LazyFallback, lazyView } from "@/lib/stale-build";
import { useStartFlow } from "@/lib/start-flow";
import { useTabSwipe } from "@/lib/use-tab-swipe";
import { canWatch, closePane, closeVerifyWatch, openPaneTool, verifyCardAction } from "@/lib/verify-watch";
import { GroupActivity } from "./GroupActivity";
import { PaneEdge } from "./PaneEdge";
import { FILE_ICON, PaneTabs, PaneToolList, PaneToolMenu, railKeyDown, TOOL_ICON, TOOL_LABEL, type TabView, type ToolRow } from "./PaneTabs";
import { edgeFade } from "./Segmented";
import { MediaFiles, ShowMedia } from "./ShowMedia";
import { TimelinePane } from "./TimelinePane";
import { VerifyDocWatchFrame } from "./VerifyDocWatch";
import { VerifyWatchFrame } from "./VerifyWatch";
import { activeMemberWorkers } from "./MemberWorkers";
import { ShowPaneButton } from "./ShowPaneButton";
import { listedFor, PeoplePage, useSharedWorkers, WorkerPage } from "./WorkerRows";
import "./VerifyWatch.css";
import "./ShowPane.css";
import "./PaneTray.css";
import "./MemberCard.css";

const ShowPdf = lazyView(() => import("./ShowPdf"));
const StartBar = lazyView(() => import("./StartBar"));
const CodePane = lazyView(() => import("./CodePane").then((m) => ({ default: m.CodePane })));
const FoldersSlot = lazyView(() => import("./FoldersPane").then((m) => ({ default: m.FoldersPane })));
export const warmPaneTools = () => Promise.all([CodePane.preload(), FoldersSlot.preload()]);
// Past this a text file is a log to open in an editor, not something to read in the pane.
const TEXT_MAX = 1_000_000;
/** A page's address is good for an hour, and its pane may stay open for days. */
const PAGE_RENEW_MS = 20 * 60_000;
const TAB_FADE = 24;

interface ShowPaneProps {
  details?: { open: boolean; toggle: (open: boolean) => void; content: ReactNode };
  item?: ShowItem;
  watch?: { card: VerifyCardData; threadId: string; live: boolean };
  /** the Media tab is open */
  media?: boolean;
  /** the Check tab is open */
  check?: boolean;
  map?: boolean;
  /** the Workers tab is open */
  workers?: boolean;
  timeline?: boolean;
  /** the Folders tab is open */
  folders?: boolean;
  /** the Terminal tab is open */
  terminal?: boolean;
  /** App's one terminal view: the Terminal tab hosts its box, and `park` takes it back */
  shell?: { box: HTMLElement; park: () => void };
  /** the pane is open with no tab: it shows the tool list */
  tools?: boolean;
  profileName?: string;
  botId?: string;
  botName?: string;
  /** the folder the task works in: Code and Folders start new in another one */
  folder?: string | null;
  /** the chat's last check, which the Check tab opens */
  card?: VerifyCardData;
  source?: MediaSource;
  hidden: boolean;
  closing?: boolean;
}

/** The right slot's one pane: the chat's workers, a bot's file, the checker and the chat's media, a tab each. A phone gets it as a full-screen sheet. */
/** Takes the repeats of an Escape still held as the message box gets the focus, where each would count as a new one. */
function endHeldEscape() {
  const take = (event: KeyboardEvent) => {
    if (event.type === "keydown" && event.key === "Escape" && event.repeat) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    window.removeEventListener("keydown", take, true);
    window.removeEventListener("keyup", take, true);
  };
  window.addEventListener("keydown", take, true);
  window.addEventListener("keyup", take, true);
}

export const ShowPane = memo(function ShowPane({ details, item, watch, media = false, check = false, map = false, workers = false, timeline = false, folders = false, terminal = false, shell, tools = false, profileName, botId, botName, folder, card, source, hidden, closing = false }: ShowPaneProps) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const [maximized, setMaximized] = useState(false);
  const expanded = maximized && !phone;
  const pulses = usePanePulse();
  const [pulsed, setPulsed] = useState(pulses);
  const crew = useSharedWorkers(source?.threadId);
  const hasWorkers = Boolean(crew && (crew.onOpenTerminal || crew.jobs || listedFor(crew).length > 0));
  const tab = tools ? "tools" : terminal ? "terminal" : workers && source ? "workers" : map ? "map" : folders ? "folders" : timeline ? "timeline" : media && source ? "media" : watch && (check || !item) ? "check" : item ? "show" : "tools";
  const checkable = Boolean(watch) || canWatch(card, phone);
  const threadId = source?.threadId ?? item?.threadId ?? watch?.threadId;
  const startFlow = useStartFlow(source?.threadId ?? "");
  const opened = usePaneTabs(threadId);
  const activeEntry: PaneEntry | null = tab === "show" ? item! : tab === "tools" ? null : tab;
  const active = activeEntry && tabKey(activeEntry);
  const rail = !phone && Boolean(threadId);
  const people = Boolean(threadId && crew?.readRoster);
  const groupTab = useGroupTab(threadId);
  const onActivity = groupTab === "activity" && (!crew || Boolean(crew.jobs));
  const onMembers = people && (groupTab === "people" || (tab === "workers" && !onActivity));
  const onDetails = phone && Boolean(details?.open);
  const [detailsThread, setDetailsThread] = useState<string>();
  if (onDetails && threadId !== detailsThread) setDetailsThread(threadId);
  const withDetails = phone && details && threadId && detailsThread === threadId;
  const covered = onDetails || onMembers || onActivity;
  const selected = onDetails ? "details" : onActivity ? "activity" : onMembers ? "people" : active;
  const activityTab = threadId && crew?.jobs && (
    <div data-pane-activity className={rail ? "pane-rail-item" : "show-pane-tab"} data-selected={onActivity || undefined}>
      <button type="button" role="tab" aria-selected={onActivity} title={t("show.activity")} onClick={() => showGroupTab(threadId, "activity")}>
        <Activity size={rail ? 17 : 13} aria-hidden /><span className={rail ? "sr-only" : undefined}>{t("show.activity")}</span>
      </button>
    </div>
  );
  const peopleTab = people && threadId && (
    <div data-pane-people className={rail ? "pane-rail-item" : "show-pane-tab"} data-selected={onMembers || undefined}>
      <button type="button" role="tab" aria-selected={onMembers} title={t("show.members")} onClick={() => showGroupTab(threadId, "people")}>
        <Users size={rail ? 17 : 13} aria-hidden /><span className={rail ? "sr-only" : undefined}>{t("show.members")}</span>
      </button>
    </div>
  );
  // Today's rules for when a tool is there: Workers with helpers (1:1/DM only; groups use Members), Check with a check, Map and Timeline in a bot chat.
  const there = (entry: PaneEntry) => entry === "workers" ? !people && Boolean(source && (hasWorkers || tab === "workers")) : entry === "media" ? Boolean(source) : entry === "check" ? checkable : entry === "map" || entry === "timeline" || entry === "folders" ? Boolean(source && botId) : entry === "terminal" ? Boolean(source && botId && !phone) : true;
  const shown = opened.filter(there);
  if (activeEntry && !(people && activeEntry === "workers") && !shown.some((entry) => tabKey(entry) === active)) shown.push(activeEntry);
  const parts = (entry: ShowItem) => entry.path.replace(/[\\/]+$/, "").split(/[\\/]/);
  const files = shown.flatMap((entry) => typeof entry === "string" ? [] : [parts(entry)]);
  // Two files with one name get the fewest parent folders that tell them apart.
  const fileLabel = (entry: ShowItem) => {
    const mine = parts(entry);
    const same = files.filter((other) => other !== mine && other.at(-1) === mine.at(-1) && other.join("/") !== mine.join("/"));
    if (!same.length) return showName(entry.path.replace(/[\\/]+$/, ""));
    let depth = 2;
    while (depth < mine.length && same.some((other) => other.slice(-depth).join("/") === mine.slice(-depth).join("/"))) depth++;
    return mine.slice(-depth).join("/");
  };
  const views: TabView[] = shown.map((entry) => typeof entry === "string"
    ? { key: entry, entry, name: t(TOOL_LABEL[entry]), icon: TOOL_ICON[entry] }
    : { key: tabKey(entry), entry, name: fileLabel(entry), icon: FILE_ICON[entry.kind] });
  // A tool this chat kind never has is left out; one it can have but has nothing for yet is dim, so the list keeps one shape.
  const rows: ToolRow[] = PANE_TOOLS.flatMap((tool): ToolRow[] =>
    tool === "workers" ? (!people && source && (!source.roomId || crew?.jobs) ? [{ tool, off: hasWorkers ? undefined : t("show.toolOff.workers") }] : [])
    : tool === "check" ? [{ tool, off: checkable ? undefined : t("show.toolOff.check") }]
    : tool === "media" ? (source ? [{ tool }] : [])
    : tool === "terminal" ? (source && botId && (!phone || crew?.onOpenTerminal) ? [{ tool }] : [])
    : source && botId ? [{ tool }] : []);
  const selectDetails = () => {
    if (onDetails) return;
    closePane();
    details?.toggle(true);
  };
  const dismiss = useCallback(() => {
    closePane();
    if (onDetails) details?.toggle(false);
  }, [onDetails, details]);
  const open = (entry: PaneEntry) => {
    if (!threadId) return;
    if (onDetails) details?.toggle(false);
    if (phone && entry === "terminal") {
      crew?.onOpenTerminal?.();
      closePane();
    } else if (typeof entry === "string") openPaneTool(entry, threadId, card, phone);
    else showItem(entry, false);
  };
  const close = (view: TabView, index: number) => {
    if (!threadId) return;
    const next = (views[index + 1] ?? views[index - 1])?.entry ?? null;
    closeTab(threadId, view.key, next === "check" ? null : next);
    if (view.key === "check") closeVerifyWatch();
    // The checker opens from its card, which the store does not hold.
    if (next === "check" && view.key === active) openPaneTool("check", threadId, card, phone);
  };
  const closeOthers = (view: TabView) => {
    if (!threadId) return;
    closeOtherTabs(threadId, view.key);
    if (view.key !== "check" && watch?.threadId === threadId) closeVerifyWatch();
    else if (view.key === "check" && (active !== "check" || covered)) openPaneTool("check", threadId, card, phone);
  };
  const closeAll = () => {
    if (!threadId) return;
    if (onMembers) showGroupTab(threadId, "people");
    closeAllTabs(threadId);
    if (watch?.threadId === threadId) closeVerifyWatch();
  };
  // Each tab opened while the pane is up stays mounted behind the open one, so going back to it never reloads.
  const [kept, setKept] = useState<{ threadId?: string; entries: readonly PaneEntry[] }>({ entries: [] });
  let keep = kept.threadId === threadId ? kept.entries.flatMap((entry) =>
    activeEntry && tabKey(entry) === active ? activeEntry : opened.find((tab) => tabKey(tab) === tabKey(entry)) ?? []) : [];
  if (activeEntry && (!phone || !covered) && !keep.some((entry) => tabKey(entry) === active)) keep = [...keep, activeEntry];
  if (kept.threadId !== threadId || keep.map(tabKey).join("\n") !== kept.entries.map(tabKey).join("\n")) setKept({ threadId, entries: keep });
  const keys = views.map(view => view.key);
  if (withDetails) keys.unshift("details");
  if (activityTab) keys.push("activity");
  if (peopleTab) keys.push("people");
  const swipe = phone && !hidden && !closing && (!selected || keys.includes(selected)) ? selected ?? "tools" : null;
  const before = swipe && neighborId(keys, swipe, -1);
  const after = swipe && neighborId(keys, swipe, 1);
  const beside = (key: string) => key === before || key === after;
  const hides = (key: string): KeptTab | undefined => key === selected ? undefined : key === before ? -1 : key === after ? 1 : true;
  const checkPage = watch ?? (beside("check") && card && threadId ? { card, threadId, live: verifyCardAction(card, !card.doc) === "live" } : undefined);
  const members = onMembers || beside("people");
  const hasTimeline = keep.includes("timeline");
  for (const view of views) {
    if (beside(view.key) && !keep.some(entry => tabKey(entry) === view.key)) keep = [...keep, view.entry];
  }
  const [said, setSaid] = useState("");
  // Folders puts its Recycle Bin button in the head, beside Maximize.
  const [binSlot, setBinSlot] = useState<HTMLSpanElement | null>(null);
  // Code puts its switch in the head, beside its name.
  const [viewSlot, setViewSlot] = useState<HTMLSpanElement | null>(null);
  const onFolders = tab === "folders" && !covered;
  const [paneWidth, setPaneWidth] = usePaneWidth();
  const order = keys.join("\n");
  const ref = useRef<HTMLElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const aim = useRef<number | null>(null);
  const dock = useRef<number | undefined>(undefined);
  // The sidebar unfolds as this closes; its open width keeps the content from reflowing mid-exit.
  if (!closing) dock.current = undefined;
  else dock.current ??= ref.current?.getBoundingClientRect().width;

  // Once the row scrolls, the first tab no longer stands on the page's corner, so the corner turns round again.
  const fadeRow = useCallback((row: HTMLDivElement) => {
    row.style.maskImage = edgeFade(row, TAB_FADE) ?? "";
    row.toggleAttribute("data-scrolled", row.scrollLeft > 1);
  }, []);
  // Keep the open tab in view on phones, clear of the soft edge where more tabs wait.
  const placePhoneTab = useCallback(() => {
    const row = strip.current;
    if (!row) return;
    const on = row.querySelector<HTMLElement>('[aria-selected="true"]');
    if (on && row.scrollWidth > row.clientWidth) {
      const box = row.getBoundingClientRect();
      const pick = (on.parentElement ?? on).getBoundingClientRect();
      if (pick.left < box.left + TAB_FADE || pick.right > box.right - TAB_FADE) row.scrollBy({ left: pick.width > box.width ? pick.left - box.left : (pick.left + pick.right - box.left - box.right) / 2, behavior: "instant" });
    }
    fadeRow(row);
  }, [fadeRow]);
  useLayoutEffect(() => {
    if (phone) placePhoneTab();
  }, [phone, selected, order, placePhoneTab]);
  useLayoutEffect(() => {
    const row = strip.current;
    if (!phone || !row) return;
    const settle = () => { aim.current = null; };
    row.addEventListener("scrollend", settle);
    const observer = window.ResizeObserver ? new ResizeObserver(placePhoneTab) : undefined;
    observer?.observe(row);
    for (const button of row.querySelectorAll("button")) observer?.observe(button);
    return () => { observer?.disconnect(); row.removeEventListener("scrollend", settle); };
  }, [phone, order, placePhoneTab]);

  // A crowded rail scrolls, so the open tab (or People) stays in view like on the phone strip.
  const placeRailTab = useCallback(() => {
    const railList = column.current;
    const on = railList?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!railList || !on || railList.scrollHeight <= railList.clientHeight) return;
    const box = railList.getBoundingClientRect();
    const pick = (on.closest("[data-pane-tab], [data-pane-activity], [data-pane-people]") ?? on).getBoundingClientRect();
    if (pick.top < box.top || pick.bottom > box.bottom) railList.scrollBy({ top: pick.height > box.height ? pick.top - box.top : (pick.top + pick.bottom - box.top - box.bottom) / 2, behavior: "instant" });
  }, []);
  useLayoutEffect(() => {
    if (rail) placeRailTab();
  }, [rail, order, active, groupTab, placeRailTab]);
  useLayoutEffect(() => {
    const railList = column.current;
    if (!rail || !railList) return;
    const observer = window.ResizeObserver ? new ResizeObserver(placeRailTab) : undefined;
    observer?.observe(railList);
    return () => observer?.disconnect();
  }, [rail, placeRailTab]);

  const slide = (row: HTMLDivElement, by: number) => {
    const from = aim.current ?? row.scrollLeft;
    const to = Math.max(0, Math.min(row.scrollWidth - row.clientWidth, from + by));
    if (to === from) return;
    aim.current = to;
    row.scrollTo({ left: to, behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };
  // A mouse wheel only turns up and down, so over the row it moves the row sideways; a trackpad's own sideways swipe is left alone.
  const wheel = (event: WheelEvent<HTMLDivElement>) => {
    const row = strip.current;
    if (row && !event.deltaX) slide(row, event.deltaY);
  };

  useTabSwipe(ref, swipe && JSON.stringify([threadId, before, swipe, after]), step => {
    const pane = ref.current;
    const key = step === 1 ? after : before;
    if (!key && step === -1) return onDetails || !pane ? undefined : { page: pane, open: () => {
      // the swipe already took it off the screen, so its own exit does not play
      pane.style.animation = "none";
      pane.style.transform = "translateX(100%)";
      dismiss();
    } };
    const page = pane?.querySelector<HTMLElement>(":scope > .verify-watch-frame:not([data-kept])");
    if (!page || !threadId) return;
    if (!key) return { page };
    const next = ref.current?.querySelector<HTMLElement>(`:scope > [data-kept="${step}"]`);
    const entry = views.find(view => view.key === key)?.entry;
    return { page, next, open: () => {
      if (key === "details") selectDetails();
      else if (key === "people" || key === "activity") showGroupTab(threadId, key);
      else if (entry) open(entry);
    } };
  });
  // opened again before a swiped-out pane is gone
  useLayoutEffect(() => {
    if (closing) return;
    for (const key of ["animation", "transform"]) ref.current?.style.removeProperty(key);
  }, [closing]);

  useEffect(() => {
    if (closing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[aria-modal="true"], dialog[open]')) return;
      if (expanded) { event.preventDefault(); setMaximized(false); }
      else {
        event.preventDefault();
        dismiss();
        if (event.target instanceof HTMLIFrameElement) {
          endHeldEscape();
          focusComposerIfAllowed(document, {});
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closing, expanded, dismiss]);

  const menuRows = rows.map((row) => views.some((view) => view.key === row.tool) ? { ...row, open: true } : row);
  const title = onActivity ? { name: t("show.activity"), icon: Activity } : onMembers ? { name: t("show.members"), icon: Users } : views.find((view) => view.key === active);
  const roster = useMemo(
    () => members ? crew?.readRoster?.() : undefined,
    // Worker updates can replace the source without changing the roster.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [members, threadId, crew?.rosterVersion],
  );
  const memberWorkers = useMemo(
    () => members ? activeMemberWorkers(crew) : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [members, crew?.runs, crew?.livePanes, crew?.paneLabels, crew?.waitForLive, crew?.helpers, crew?.onOpenTerminalPane],
  );
  const workerFocus = useWorkerFocus(threadId);
  const pane = (
    <aside ref={ref} style={{ "--pane-width": paneWidth ? `${paneWidth}px` : undefined, "--dock": dock.current ? `${dock.current}px` : undefined } as CSSProperties} className={cn("verify-watch show-pane max-md:animate-panel-in md:animate-panel-slide md:*:animate-fade-in", pulses !== pulsed && "arrival-glow")} onAnimationEnd={(event) => { if (event.animationName === "arrival-glow-once") setPulsed(pulses); }} data-verify-watch data-side-panel="" data-tab={onDetails ? "details" : onActivity ? "activity" : onMembers ? "people" : tab} data-rail={rail || undefined} data-people={onMembers || undefined} data-own-drop={(onFolders && !phone) || undefined} data-wide="" data-closing={closing || undefined} inert={closing || undefined}>
      {!phone && !expanded && !closing && <PaneEdge pane={ref} width={paneWidth} onWidth={setPaneWidth} />}
      <div className="show-pane-head orbit-page-header">
        {rail && title && <span className="pane-rail-title"><title.icon size={16} aria-hidden /><span className="truncate">{title.name}</span></span>}
        {rail && tab === "map" && !covered && <span ref={setViewSlot} className="contents" />}
        {!rail && threadId && (withDetails || views.length > 0 || activityTab || peopleTab) && <div className="show-pane-row" onWheel={wheel}>
          <div ref={strip} role="tablist" data-no-swipe className="show-pane-tabs" onScroll={(event) => fadeRow(event.currentTarget)} onKeyDown={(event) => railKeyDown(event, true)}>
            {withDetails && <div className="show-pane-tab" data-selected={onDetails || undefined}>
              <button type="button" role="tab" aria-selected={onDetails} onClick={selectDetails}><span>{t("bot.details")}</span></button>
            </div>}
            <PaneTabs row={strip} threadId={threadId} tabs={views} active={covered ? null : active} onOpen={open} onClose={close} onCloseOthers={closeOthers} onCloseAll={closeAll} onSay={setSaid} />
            {activityTab}
            {peopleTab}
          </div>
        </div>}
        {!rail && threadId && menuRows.length > 0 && <PaneToolMenu rows={menuRows} onPick={open} />}
        <span className="sr-only" aria-live="polite">{said}</span>
        <span className="verify-watch-grow" />
        <span className="show-pane-holder">
          {onFolders && <span ref={setBinSlot} className="contents" />}
          {!phone && <button type="button" className="verify-watch-icon" onClick={() => setMaximized(!maximized)} aria-label={t(expanded ? "show.restore" : "show.maximize")} title={t(expanded ? "show.restore" : "show.maximize")}>{expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button>}
          {!phone && (source?.threadId || item?.threadId || watch?.threadId) ? <ShowPaneButton threadId={(source?.threadId || item?.threadId || watch?.threadId)!} workers={crew} inPane /> : <button type="button" className="verify-watch-icon" onClick={dismiss} aria-label={t("show.close")} title={t("show.close")}><X size={18} /></button>}
        </span>
      </div>
      {withDetails && <div className="verify-watch-frame show-details" data-kept={hides("details")} inert={!onDetails}>{details.content}</div>}
      {keep.map((entry) => typeof entry === "string" ? null : entry.kind === "folder"
        ? <ShowFolder key={`${entry.threadId}:${tabKey(entry)}`} item={entry} maximized={expanded} kept={hides(tabKey(entry))} />
        : <ShowFrame key={`${entry.threadId}:${tabKey(entry)}`} item={entry} maximized={expanded} kept={hides(tabKey(entry))} />)}
      {checkPage && (checkPage.card.doc
        ? <VerifyDocWatchFrame key={`${checkPage.card.runId}:${checkPage.live}`} {...checkPage} hidden={hidden || Boolean(hides("check"))} closing={closing} hosted={{ maximized: expanded }} kept={hides("check")} onClose={closeVerifyWatch} />
        : <VerifyWatchFrame key={`${checkPage.card.runId}:${checkPage.live}`} {...checkPage} hidden={hidden || Boolean(hides("check"))} closing={closing} hosted={{ maximized: expanded }} kept={hides("check")} onClose={closeVerifyWatch} />)}
      {tab === "tools" && !covered && <PaneToolList rows={rows} onPick={open} />}
      {keep.includes("media") && source && <ShowMedia key={`${source.threadId}:${source.roomId}`} source={source} maximized={expanded} kept={hides("media")} />}
      {!people && keep.includes("workers") && <WorkerPage source={crew} maximized={expanded} kept={hides("workers")} onClose={phone ? closePane : stay} />}
      {keep.includes("map") && botId && <CodePane key={`${botId}:${folder ?? ""}`} botId={botId} botName={botName} threadId={threadId} project={folder} maximized={expanded} active={hides("map") !== true && !hidden && !closing} kept={hides("map")} viewSlot={viewSlot} />}
      {keep.includes("folders") && botId && <FoldersSlot key={`folders:${botId}:${folder ?? ""}`} botId={botId} botName={botName ?? ""} project={folder} maximized={expanded} active={hides("folders") !== true && !hidden && !closing} kept={hides("folders")} binSlot={onFolders ? binSlot : null} />}
      {keep.includes("timeline") && botId && source && <TimelinePane key={botId} botId={botId} threadId={source.threadId} project={folder} maximized={expanded} closing={closing} profileName={profileName} kept={hides("timeline")} preloading={!hasTimeline} />}
      {keep.includes("terminal") && shell && !phone && <TerminalSlot shell={shell} maximized={expanded} kept={covered || tab !== "terminal" || undefined} />}
      {(onActivity || beside("activity")) && crew?.jobs && !hidden && !closing && <GroupActivity kept={hides("activity")} key={threadId} source={crew.jobs} maximized={expanded} onClose={phone ? closePane : stay} />}
      {members && roster && <PeoplePage kept={hides("people")} roster={roster} workers={memberWorkers} focusWorker={onMembers && memberWorkers ? workerFocus : undefined} target={onMembers ? crew?.peopleTarget : undefined} onMention={crew?.onMention} onClose={phone ? closePane : stay} maximized={expanded} />}
      {rail && threadId && (
        <div ref={column} role="tablist" aria-orientation="vertical" className="pane-rail" onKeyDown={railKeyDown}>
          <PaneTabs rail row={column} threadId={threadId} tabs={views} active={covered ? null : active} onOpen={open} onClose={close} onCloseOthers={closeOthers} onCloseAll={closeAll} onSay={setSaid} />
          {menuRows.length > 0 && <span className="pane-rail-add"><PaneToolMenu rows={menuRows} onPick={open} /></span>}
          {(peopleTab || activityTab) && (views.length > 0 || menuRows.length > 0) && <i aria-hidden className="pane-rail-rule" />}
          {activityTab}
          {peopleTab}
        </div>
      )}
      {phone && !closing && startFlow && source && <StartBar threadId={source.threadId} flow={startFlow} botId={startFlow.bot ?? botId ?? ""} rows={source.messages} />}
    </aside>
  );
  // The chat's dock is a size container, which would trap a fixed sheet under the app's own buttons. One portal box moves between the dock and the body, so crossing the phone width keeps the pane mounted.
  const [box] = useState(() => Object.assign(document.createElement("div"), { style: "display: contents" }));
  const place = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return;
    (phone ? document.body : slot).append(box);
    return () => box.remove();
  }, [phone, box]);
  return <><div ref={place} className="contents" />{createPortal(pane, box)}</>;
});

// On desktop a worker row opens its pane in the Terminal tab, so the pane stays.
const stay = () => {};

/** The Terminal tab: App keeps the terminal mounted and its box moves in here, so the shell never reloads. */
function TerminalSlot({ shell, maximized, kept }: { shell: { box: HTMLElement; park: () => void }; maximized: boolean; kept?: boolean }) {
  const host = useCallback((slot: HTMLDivElement | null) => {
    if (!slot) return;
    slot.append(shell.box);
    return () => { if (shell.box.parentElement === slot) shell.park(); };
  }, [shell]);
  return <div ref={host} data-pane-terminal className="verify-watch-frame show-terminal" data-maximized={maximized || undefined} data-kept={kept} />;
}

/** Which state of its file the server has now, undefined when it did not answer. */
const fileMark = (src: string) => fetch(src, { headers: { Range: "bytes=0-0" } }).then((res) => res.headers.get("x-file-mark"), () => undefined);

function ShowFrame({ item, maximized, kept }: { item: ShowItem; maximized: boolean; kept?: KeptTab }) {
  const { t } = useI18n();
  const src = item.src ?? linkedFileSrc(item.threadId, item.path);
  const opens = !openLosesSignIn(src, item.src ? undefined : item.path);
  const name = showName(item.path);
  const Icon = FILE_ICON[item.kind];
  const view = useId();
  const live = !elsewhereOf(src) && /^\/api\/(threads\/[^/]+\/linked-file|bots\/[^/]+\/map\/raw)\?/.test(src) && !/[?&]sha=/.test(src);
  const drawing = live && item.kind === "image" && /\.svg$/i.test(item.path);
  const [loads, setLoads] = useState(0);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pageSrc, setPageSrc] = useState<string>();
  const [kit, setKit] = useState(false);
  /** What Wink's own script in the page says with a tapped link or an Escape; the page's scripts cannot know it. */
  const word = useRef<string | null>(null);
  const [text, setText] = useState<string>();
  const actionRef = useRef(0);
  /** Which state of its file the pane shows. */
  const mark = useRef<string | null | undefined>(undefined);
  const pressed = useRef<string>(undefined);
  /** How far down somebody scrolled the page, for the newer version that comes by itself. */
  const place = useRef(0);
  const [from, setFrom] = useState(0);
  const [gone, setGone] = useState(false);
  const page = useRef<HTMLPreElement>(null);
  const reader = useRef<TextPlace>(undefined);
  /** The state its PC told last, until the pane shows it. */
  const news = useRef<string | null>(undefined);
  const reading = useRef(false);
  /** The next read comes by itself, so one that gets no answer leaves what is there. */
  const alone = useRef(false);
  const skin = useSkin();
  const catchUp = useCallback(() => {
    if (reading.current || news.current === undefined) return;
    const stale = news.current !== mark.current;
    news.current = undefined;
    if (!stale) return;
    alone.current = true;
    setLoads(n => n + 1);
  }, []);

  useEffect(() => {
    actionRef.current += 1;
    setActionError(null);
    return () => { actionRef.current += 1; };
  }, [src]);

  const reload = useCallback((alone?: unknown) => { if (alone !== true) place.current = 0; setFrom(place.current); actionRef.current += 1; setActionError(null); setReady(false); setFailed(false); setPageSrc(undefined); setLoads(n => n + 1); }, []);

  // A click on its link shows the file as it is now, and an unchanged page or PDF keeps its place. A commit's text and a group's shared page never change.
  useEffect(() => {
    if (failed && item.kind !== "text") return watchFile(item, reload);
    if (/[?&]sha=|\/files\/[^/]+\/page$/.test(src)) return;
    if (drawing) return watchFile(item, reload);
    if (item.kind === "text") return watchFile(item, () => setLoads(n => n + 1));
    if (item.kind !== "page" && item.kind !== "pdf") return;
    return watchFile(item, (alone) => void fileMark(src).then((now) => { if (now !== undefined && now !== mark.current && !(alone && pressed.current === word.current)) reload(alone); }));
  }, [item, src, reload, failed, drawing]);

  // What failed while the PC was away is asked again once it is back.
  const asking = useAskAgain(() => { if (failed) reload(true); });
  const lost = useRef<() => void>(undefined);
  useEffect(() => { lost.current = asking(); }, [src, loads, asking]);
  useEffect(() => { if (failed) lost.current?.(); }, [failed, src, loads]);

  useEffect(() => {
    if (item.kind !== "pdf") return;
    let alive = true;
    void fileMark(src).then((now) => { if (alive) mark.current = now; });
    return () => { alive = false; };
  }, [item.kind, src, loads]);

  useEffect(() => {
    if (item.kind !== "text") return;
    let alive = true;
    const quiet = alone.current;
    alone.current = false;
    reading.current = true;
    const hold = () => { if (page.current) reader.current = readPlace(page.current, reader.current); };
    fetch(src)
      .then(async (res) => {
        const lost = res.headers.has("x-file-gone");
        if (alive && (res.ok || lost)) mark.current = res.headers.get("x-file-mark");
        if (lost || !res.ok || Number(res.headers.get("content-length")) > TEXT_MAX) {
          void res.body?.cancel();
          if (!alive || (quiet && res.status >= 500)) return;
          hold();
          setGone(lost);
          setFailed(!lost);
          return;
        }
        const body = fileText(new Uint8Array(await res.arrayBuffer()));
        if (!alive) return;
        hold();
        if (body.length > TEXT_MAX) return setFailed(true);
        flushSync(() => {
          setText(body);
          setGone(false);
          setFailed(false);
          setReady(true);
        });
        const line = takeLine(item);
        if (page.current && line) putLine(page.current, line);
        else if (page.current && reader.current) reader.current = putPlace(page.current, reader.current);
      })
      .catch(() => { if (alive && !quiet) setFailed(true); })
      .finally(() => {
        if (!alive) return;
        reading.current = false;
        catchUp();
      });
    return () => { alive = false; };
  }, [item.kind, src, loads]);

  // Only a file of this PC can change while it is open, and only the tab in front asks: a browser holds few open lines to one address.
  const changes = item.kind === "text" && !kept && live;
  useFileState(changes ? src : null, (now) => {
    news.current = now;
    catchUp();
  });

  // Resolve the page's grant in the app; the opaque frame cannot authenticate itself. A page kit takes the skin's colors from the URL, so a new skin reloads it.
  useEffect(() => {
    if (item.kind !== "page") return;
    let alive = true;
    let renew: number | undefined;
    fetch(src, { headers: { Range: "bytes=0-0" } })
      .then((res) => {
        if (!alive) return;
        const theme = pageTheme(getComputedStyle(document.documentElement));
        if (!res.ok && res.status !== 416) setFailed(true);
        else {
          setKit(res.headers.has("x-page-kit"));
          mark.current = res.headers.get("x-file-mark");
          word.current = res.headers.get("x-page-word");
          const key = res.headers.get("x-page-grant");
          if (key) renew = window.setInterval(() => void fetch(src, { headers: { "x-page-grant": key } }).catch(() => {}), PAGE_RENEW_MS);
          setPageSrc(theme ? `${res.url}?${theme}` : res.url);
        }
      }, () => { if (alive) setFailed(true); });
    return () => { alive = false; window.clearInterval(renew); };
  }, [item.kind, src, loads, skin]);

  // Its frame cannot leave Wink, so a tapped link opens from here, and its Escape counts as one pressed on the frame; a page sending either itself does nothing. The address dies with the pane.
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (!pageSrc) return;
    const address = (name: string, value: string) => {
      const url = new URL(pageSrc, location.href);
      url.search = new URLSearchParams({ [name]: value }).toString();
      return url.href;
    };
    const onPage = ({ source, data }: MessageEvent) => {
      if (!word.current || data?.word !== word.current || source !== frame.current?.contentWindow) return;
      if ("winkPressed" in data) pressed.current = data.winkPressed ? data.word : undefined;
      if (data.winkPressed) takeTurn();
      if (typeof data.winkAt === "number") place.current = data.winkAt;
      // A browser counts no Escape as a tap, so only a link asks for one.
      if (data.winkEscape) frame.current?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      else if (data.winkLink && navigator.userActivation?.isActive !== false) window.open(address("wink-to", String(data.winkLink)), "_blank", "noopener,noreferrer");
    };
    const end = () => void fetch(address("wink-end", "1"), { keepalive: true }).catch(() => {});
    const onLeave = (event: PageTransitionEvent) => { if (!event.persisted) end(); };
    window.addEventListener("message", onPage);
    window.addEventListener("pagehide", onLeave);
    return () => {
      window.removeEventListener("message", onPage);
      window.removeEventListener("pagehide", onLeave);
      end();
    };
  }, [pageSrc]);

  // Only a kit page differs from its file, so only it needs the fresh grant.
  const kitSrc = kit ? pageSrc : undefined;
  const runAction = (run: (onError: (message: string) => void) => void) => {
    const token = ++actionRef.current;
    setActionError(null);
    run((message) => {
      if (actionRef.current === token) setActionError(message);
    });
  };
  const open = () => runAction((onError) => openOutside(src, item.src ? undefined : item.path, kitSrc, onError));
  const save = () => runAction((onError) => saveFile(src, name, item.src ? undefined : item.path, kitSrc, onError));

  return (
    <div className="verify-watch-frame show-frame" data-kind={item.kind} data-maximized={maximized || undefined} data-kept={kept} inert={kept ? true : undefined}>
      <div className="verify-watch-bar show-frame-bar">
        <Icon size={14} aria-hidden="true" className="show-frame-icon" />
        <span className="show-frame-name" title={item.path}>{name}</span>
        {item.kind === "page" && <button type="button" className="verify-watch-icon" onClick={reload} aria-label={t("show.reload")} title={t("show.reload")}><RefreshCw size={14} /></button>}
        <button type="button" className="verify-watch-icon" onClick={save} aria-label={t(item.kind === "page" ? "show.saveHtml" : "show.save")} title={t(item.kind === "page" ? "show.saveHtml" : "show.save")}><Download size={14} /></button>
        {opens && <button type="button" className="verify-watch-icon" onClick={open} aria-label={t("show.open")} title={t("show.open")}><ExternalLink size={14} /></button>}
      </div>
      {actionError && <p role="alert" data-show-action-error className="shrink-0 border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-[12px] text-danger">{actionError}</p>}
      <div className="show-stage" data-ready={ready || undefined}>
        {gone
          ? <div className="verify-watch-banner" role="status">{t("chat.fileLink.missing")}</div>
          : failed || (item.kind === "text" && text === "")
          ? <div className="verify-watch-banner" role="status">{failed ? t("show.failed") : t("teamRoom.emptyFile", { name })} {opens && <button type="button" data-show-fallback className="ml-1 underline" onClick={open}>{t("show.open")}</button>}</div>
          : item.kind === "image"
            ? <img src={drawing ? `${src}&view=${view}-${loads}` : src} alt={name} onLoad={() => setReady(true)} onError={() => setFailed(true)} />
            : item.kind === "pdf"
              ? <LazyFallback.Provider value={null}><ShowPdf key={loads} src={src} onReady={() => setReady(true)} onFail={() => setFailed(true)} /></LazyFallback.Provider>
              : item.kind === "text"
                ? text !== undefined && <pre ref={page}>{text}</pre>
                : pageSrc && <iframe ref={frame} key={loads} name={String(from)} src={pageSrc} sandbox="allow-scripts" title={name} onLoad={() => setReady(true)} />}
      </div>
    </div>
  );
}

/** A linked folder through the Media list: pictures step with the arrows, a page or PDF shows here, the rest download. */
const ShowFolder = memo(function ShowFolder({ item, maximized, kept }: { item: ShowItem; maximized: boolean; kept?: KeptTab }) {
  const { t } = useI18n();
  const [listing, setListing] = useState<FolderListing | null>(() => takeFolder(item));
  const [failed, setFailed] = useState(false);
  const name = showName(item.path.replace(/[\\/]+$/, ""));

  useEffect(() => watchFolder(item, (got) => {
    setFailed(false);
    setListing(got);
  }), [item]);

  // Reopened from the Show tab, the folder lists again.
  useEffect(() => {
    if (listing) return;
    let alive = true;
    void linkedFolder(item.threadId, item.path, elsewhereOf(item.src), rowOf(item.src)).then((got) => {
      if (!alive) return;
      if (got) setListing(got);
      else setFailed(true);
    });
    return () => { alive = false; };
  }, [item.threadId, item.path, item.src, listing]);

  const files = useMemo(() => listing?.files.map((file) => {
    const media = mediaFile(item.threadId, { kind: "l", name: file.name, ref: file.path, size: file.size }, file.modified);
    const from = elsewhereOf(item.src);
    if (!from) return media;
    const there = item.src!.slice(0, item.src!.indexOf("/api/"));
    // A phone can load none of them here, so each is a row that opens on that PC.
    if (there) return { key: media.key, name: media.name, at: media.at, size: file.size, tap: { threadId: item.threadId, path: file.path, src: there + linkedFileSrc(item.threadId, file.path) } };
    const src = elsewhereSrc(item.threadId, file.path, from, rowOf(item.src));
    return { ...media, src, path: undefined, tap: { threadId: item.threadId, path: file.path, src } };
  }) ?? null, [item.threadId, item.src, listing]);

  return (
    <div className="verify-watch-frame show-frame show-media" data-kind="folder" data-maximized={maximized || undefined} data-kept={kept} inert={kept ? true : undefined} aria-busy={!files && !failed || undefined}>
      <div className="verify-watch-bar show-frame-bar">
        <Folder size={14} aria-hidden="true" className="show-frame-icon" />
        <span className="show-frame-name" title={item.path}>{name}</span>
      </div>
      {failed
        ? <div className="verify-watch-banner" role="status">{t("show.folderFailed")}</div>
        : <MediaFiles files={files} pickFor={`${item.threadId}\n${item.src ?? item.path}`} empty="chat.folder.empty">
          {listing && listing.more > 0 && <p data-folder-more className="show-media-empty">{t(listing.more === 1 ? "chat.folder.moreOne" : "chat.folder.more", { count: listing.more })}</p>}
        </MediaFiles>}
    </div>
  );
});
