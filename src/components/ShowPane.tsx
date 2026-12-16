import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type WheelEvent } from "react";
import { createPortal } from "react-dom";
import { Download, ExternalLink, Folder, Maximize2, Minimize2, RefreshCw, Users, X } from "lucide-react";
import type { VerifyCardData } from "../../shared/live-verify";
import { cn } from "@/lib/cn";
import { newChat } from "@/lib/chat-mode";
import { useI18n } from "@/lib/i18n";
import { mediaFile, type MediaSource } from "@/lib/show-media";
import { pageTheme } from "@/lib/page-theme";
import { loadTheirs, useDirtyFiles } from "@/lib/file-drafts";
import { openLosesSignIn, openOutside, saveFile } from "@/lib/open-file";
import { usePaneWidth } from "@/lib/pane-width";
import { closeTab, linkedFileSrc, linkedFolder, mapFileAt, PANE_TOOLS, showItem, showName, showPeople, tabKey, takeFolder, usePanePulse, usePaneTabs, usePeopleThread, watchFolder, watchText, type FolderListing, type PaneEntry, type ShowItem } from "@/lib/show-pane";
import { hapticTick } from "@/lib/phone-swipe";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useSkin } from "@/lib/skins";
import { lazyView } from "@/lib/stale-build";
import { useSettingsSwipe } from "@/lib/use-settings-swipe";
import { canWatch, closePane, closeVerifyWatch, openPaneTool } from "@/lib/verify-watch";
import { ConfirmDialog } from "./ConfirmDialog";
import { LazyView } from "./LazyView";
import { PaneEdge } from "./PaneEdge";
import { FILE_ICON, PaneTabs, PaneToolList, PaneToolMenu, railKeyDown, TOOL_ICON, TOOL_LABEL, type TabView, type ToolRow } from "./PaneTabs";
import { MediaFiles, ShowMedia } from "./ShowMedia";
import { TimelinePane } from "./TimelinePane";
import { VerifyDocWatchFrame } from "./VerifyDocWatch";
import { VerifyWatchFrame } from "./VerifyWatch";
import { ShowPaneButton } from "./ShowPaneButton";
import { listedFor, PeoplePage, useSharedWorkers, WorkerPage } from "./WorkerRows";
import "./VerifyWatch.css";
import "./ShowPane.css";
import "./PaneTray.css";
import type { FoldersPane as FoldersView } from "./FoldersPane";

const ShowPdf = lazy(() => import("./ShowPdf"));
const CodeFile = lazyView(() => import("./CodeFile"));
const CodePane = newChat ? lazy(() => import("./ChatRightPanel")) : lazy(() => import("./CodePane").then(module => ({ default: module.CodePane })));
// Loaded by hand, not with lazy(): React holds a Suspense reveal until 300 ms after its fallback, most of the tab's first open.
let foldersView: typeof FoldersView | undefined;
function FoldersSlot(props: ComponentProps<typeof FoldersView>) {
  const [View, setView] = useState(() => foldersView);
  useEffect(() => {
    if (View) return;
    void import("./FoldersPane").then((module) => {
      foldersView = module.FoldersPane;
      setView(() => module.FoldersPane);
    });
  }, [View]);
  return View ? <View {...props} /> : null;
}
// Past this a text file is a log to open in an editor, not something to read in the pane.
const TEXT_MAX = 1_000_000;

interface ShowPaneProps {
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
  busy?: boolean;
  /** the chat's last check, which the Check tab opens */
  card?: VerifyCardData;
  source?: MediaSource;
  hidden: boolean;
  closing?: boolean;
}

/** The right slot's one pane: the chat's workers, a bot's file, the checker and the chat's media, a tab each. A phone gets it as a full-screen sheet. */
export function ShowPane({ item, watch, media = false, check = false, map = false, workers = false, timeline = false, folders = false, terminal = false, shell, tools = false, profileName, botId, botName, busy = false, card, source, hidden, closing = false }: ShowPaneProps) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const [maximized, setMaximized] = useState(false);
  const expanded = maximized && !phone;
  const pulses = usePanePulse();
  const [pulsed, setPulsed] = useState(pulses);
  const crew = useSharedWorkers(source?.threadId);
  const hasWorkers = Boolean(crew && (crew.onOpenTerminal || crew.jobs || listedFor(crew).length > 0));
  // A group joined on another PC has only its Workers here; its files and media stay on the host.
  const joined = Boolean(source?.joined);
  const tab = tools ? "tools" : terminal ? "terminal" : workers && source ? "workers" : map ? "map" : folders ? "folders" : timeline ? "timeline" : media && source ? "media" : watch && (check || !item) ? "check" : item ? "show" : "tools";
  const checkable = Boolean(watch) || canWatch(card, phone);
  const threadId = source?.threadId ?? item?.threadId ?? watch?.threadId;
  const opened = usePaneTabs(threadId);
  const activeEntry: PaneEntry | null = tab === "show" ? item! : tab === "tools" ? null : tab;
  const active = activeEntry && tabKey(activeEntry);
  // The desktop pane's tabs run down a rail; a group's chat adds People.
  const rail = !phone && Boolean(threadId);
  const people = rail && Boolean(crew?.readRoster);
  // People covers the open tab until another tab opens; the store lifts it on any open.
  const peopleHere = usePeopleThread();
  const onPeople = people && peopleHere === threadId;
  // Today's rules for when a tool is there: Workers with helpers, Check with a check, Map and Timeline in a bot chat.
  const there = (entry: PaneEntry) => joined ? entry === "workers" : entry === "workers" ? Boolean(source && (hasWorkers || tab === "workers")) : entry === "media" ? Boolean(source) : entry === "check" ? checkable : entry === "map" || entry === "timeline" || entry === "folders" ? Boolean(source && botId) : entry === "terminal" ? Boolean(source && botId && !phone) : true;
  const shown = opened.filter(there);
  if (activeEntry && !shown.some((entry) => tabKey(entry) === active)) shown.push(activeEntry);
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
  const dirty = useDirtyFiles(shown.flatMap((entry) => typeof entry === "string" ? [] : mapFileAt(entry)?.src ?? []));
  const views: TabView[] = shown.map((entry) => typeof entry === "string"
    ? { key: entry, entry, name: t(TOOL_LABEL[entry]), icon: TOOL_ICON[entry] }
    : { key: tabKey(entry), entry, name: fileLabel(entry), icon: FILE_ICON[entry.kind], unsaved: entry.src && dirty.has(entry.src) ? entry.src : undefined });
  const [leaving, setLeaving] = useState<string | null>(null);
  const unsaved = views.find((view) => view.key === leaving && view.unsaved);
  // answered, or saved meanwhile: the next edit there must not ask again
  if (leaving !== null && !unsaved) setLeaving(null);
  // A tool this chat kind never has is left out; one it can have but has nothing for yet is dim, so the list keeps one shape.
  const rows: ToolRow[] = PANE_TOOLS.flatMap((tool): ToolRow[] =>
    tool === "workers" ? (source && (!source.roomId || crew?.jobs) ? [{ tool, off: hasWorkers ? undefined : t("show.toolOff.workers") }] : [])
    : joined ? []
    : tool === "check" ? [{ tool, off: checkable ? undefined : t("show.toolOff.check") }]
    : tool === "media" ? (source ? [{ tool }] : [])
    : tool === "terminal" ? (source && botId && (!phone || crew?.onOpenTerminal) ? [{ tool }] : [])
    : source && botId ? [{ tool }] : []);
  const open = (entry: PaneEntry) => {
    if (!threadId) return;
    if (phone && entry === "terminal") {
      crew?.onOpenTerminal?.();
      closePane();
    } else if (typeof entry === "string") openPaneTool(entry, threadId, card, phone);
    else showItem(entry, false);
  };
  const askClose = (view: TabView) => view.unsaved ? setLeaving(view.key) : close(view);
  const close = (view: TabView) => {
    if (!threadId) return;
    const index = views.findIndex((other) => other.key === view.key);
    const next = (views[index + 1] ?? views[index - 1])?.entry ?? null;
    closeTab(threadId, view.key, next === "check" ? null : next);
    if (view.key === "check") closeVerifyWatch();
    // The checker opens from its card, which the store does not hold.
    if (next === "check" && view.key === active) openPaneTool("check", threadId, card, phone);
  };
  // Each tab opened while the pane is up stays mounted behind the open one, so going back to it never reloads.
  const [kept, setKept] = useState<{ threadId?: string; entries: readonly PaneEntry[] }>({ entries: [] });
  let keep = kept.threadId === threadId ? kept.entries.filter((entry) => tabKey(entry) === active || opened.some((tab) => tabKey(tab) === tabKey(entry))) : [];
  if (activeEntry && !keep.some((entry) => tabKey(entry) === active)) keep = [...keep, activeEntry];
  if (kept.threadId !== threadId || keep.map(tabKey).join("\n") !== kept.entries.map(tabKey).join("\n")) setKept({ threadId, entries: keep });
  const hides = (entry: PaneEntry) => onPeople || tabKey(entry) !== active || undefined;
  const hasTimeline = keep.includes("timeline");
  const preloadTimeline = phone && !hidden && !closing && shown.includes("timeline");
  const [said, setSaid] = useState("");
  // Folders puts its Recycle Bin button in the head, beside Maximize.
  const [binSlot, setBinSlot] = useState<HTMLSpanElement | null>(null);
  const onFolders = tab === "folders" && !onPeople;
  const [paneWidth, setPaneWidth] = usePaneWidth();
  const order = views.map((view) => view.key).join("\n");
  const ref = useRef<HTMLElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const aim = useRef<number | null>(null);
  const dock = useRef<number | undefined>(undefined);
  // The sidebar unfolds as this closes; its open width keeps the content from reflowing mid-exit.
  if (!closing) dock.current = undefined;
  else dock.current ??= ref.current?.getBoundingClientRect().width;

  // Keep the open tab in view on phones, with its starting edge shown if it is too wide.
  const placePhoneTab = useCallback(() => {
    const row = strip.current;
    const on = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !on || row.scrollWidth <= row.clientWidth) return;
    const box = row.getBoundingClientRect();
    const pick = (on.parentElement ?? on).getBoundingClientRect();
    if (pick.left < box.left || pick.right > box.right) row.scrollBy({ left: pick.width > box.width ? pick.left - box.left : (pick.left + pick.right - box.left - box.right) / 2, behavior: "instant" });
  }, []);
  useLayoutEffect(() => {
    if (phone) placePhoneTab();
  }, [phone, active, order, placePhoneTab]);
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
    const pick = (on.closest("[data-pane-tab], [data-pane-people]") ?? on).getBoundingClientRect();
    if (pick.top < box.top || pick.bottom > box.bottom) railList.scrollBy({ top: pick.height > box.height ? pick.top - box.top : (pick.top + pick.bottom - box.top - box.bottom) / 2, behavior: "instant" });
  }, []);
  useLayoutEffect(() => {
    if (rail) placeRailTab();
  }, [rail, order, active, onPeople, placeRailTab]);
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

  // A phone sheet goes off to the right like Bot Details; the tab row, the Timeline canvas and the Media thumb keep their own drags.
  useSettingsSwipe(ref, phone && !closing, false, () => {
    hapticTick();
    // the swipe already settled offscreen; do not replay the entrance
    if (ref.current) ref.current.style.animation = "none";
    closePane();
  });

  useEffect(() => {
    if (closing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (expanded) { event.preventDefault(); setMaximized(false); }
      else { event.preventDefault(); closePane(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closing, expanded]);

  const menuRows = rows.map((row) => views.some((view) => view.key === row.tool) ? { ...row, open: true } : row);
  const title = onPeople ? { name: t("teamRoom.people"), icon: Users } : views.find((view) => view.key === active);
  const roster = useMemo(
    () => onPeople ? crew?.readRoster?.() : undefined,
    // Worker updates can replace the source without changing the roster.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onPeople, threadId, crew?.rosterVersion],
  );
  const pane = (
    <aside ref={ref} style={{ "--pane-width": paneWidth ? `${paneWidth}px` : undefined, "--dock": dock.current ? `${dock.current}px` : undefined } as CSSProperties} className={cn("verify-watch show-pane max-md:animate-panel-in md:animate-panel-slide md:*:animate-fade-in", pulses !== pulsed && "arrival-glow")} onAnimationEnd={(event) => { if (event.animationName === "arrival-glow-once") setPulsed(pulses); }} data-verify-watch data-side-panel="" data-tab={tab} data-rail={rail || undefined} data-people={onPeople || undefined} data-own-drop={(onFolders && !phone) || undefined} data-wide="" data-closing={closing || undefined} inert={closing || undefined}>
      {!phone && !expanded && !closing && <PaneEdge pane={ref} width={paneWidth} onWidth={setPaneWidth} />}
      <div className="show-pane-head">
        {rail && title && <span className="pane-rail-title"><title.icon size={16} aria-hidden /><span className="truncate">{title.name}</span></span>}
        {!rail && threadId && views.length > 0 && <div className="show-pane-row" onWheel={wheel}>
          <div ref={strip} role="tablist" data-no-swipe className="show-pane-tabs">
            <PaneTabs row={strip} threadId={threadId} tabs={views} active={active} onOpen={open} onClose={askClose} onSay={setSaid} />
          </div>
        </div>}
        {!rail && threadId && <PaneToolMenu rows={menuRows} onPick={open} />}
        <span className="sr-only" aria-live="polite">{said}</span>
        <span className="verify-watch-grow" />
        <span className="show-pane-holder">
          {onFolders && <span ref={setBinSlot} className="contents" />}
          {!phone && <button type="button" className="verify-watch-icon" onClick={() => setMaximized(!maximized)} aria-label={t(expanded ? "show.restore" : "show.maximize")} title={t(expanded ? "show.restore" : "show.maximize")}>{expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button>}
          {!phone && (source?.threadId || item?.threadId || watch?.threadId) ? <ShowPaneButton threadId={(source?.threadId || item?.threadId || watch?.threadId)!} workers={crew} inPane /> : <button type="button" className="verify-watch-icon" onClick={closePane} aria-label={t("show.close")} title={t("show.close")}><X size={18} /></button>}
        </span>
      </div>
      {keep.map((entry) => {
        if (typeof entry === "string") return null;
        if (entry.kind === "folder") return <ShowFolder key={`${entry.threadId}:${entry.path}`} item={entry} maximized={expanded} kept={hides(entry)} />;
        const key = `${entry.threadId}:${entry.src ?? entry.path}`;
        const frame = <ShowFrame key={key} item={entry} maximized={expanded} kept={hides(entry)} />;
        const at = mapFileAt(entry);
        return at && !phone ? <LazyView key={key}><CodeFile item={entry} at={at} busy={busy} botName={botName} active={!hides(entry) && !hidden && !closing} maximized={expanded} kept={hides(entry)} plain={frame} /></LazyView> : frame;
      })}
      {watch && (watch.card.doc
        ? <VerifyDocWatchFrame key={`${watch.card.runId}:${watch.live}`} {...watch} hidden={hidden || Boolean(hides("check"))} closing={closing} hosted={{ maximized: expanded }} kept={hides("check")} onClose={closeVerifyWatch} />
        : <VerifyWatchFrame key={`${watch.card.runId}:${watch.live}`} {...watch} hidden={hidden || Boolean(hides("check"))} closing={closing} hosted={{ maximized: expanded }} kept={hides("check")} onClose={closeVerifyWatch} />)}
      {tab === "tools" && !onPeople && <PaneToolList rows={rows} onPick={open} />}
      {keep.includes("media") && source && <ShowMedia key={`${source.threadId}:${source.roomId}`} source={source} maximized={expanded} kept={hides("media")} />}
      {keep.includes("workers") && <WorkerPage threadId={threadId} botId={botId} source={crew} maximized={expanded} kept={hides("workers")} behind={active !== "workers"} onClose={phone ? closePane : stay} />}
      {keep.includes("map") && botId && <Suspense fallback={null}><CodePane key={botId} botId={botId} threadId={threadId} maximized={expanded} active={tab === "map" && !onPeople && !hidden && !closing} kept={hides("map")} /></Suspense>}
      {keep.includes("folders") && botId && <FoldersSlot key={`folders:${botId}`} botId={botId} botName={botName ?? ""} maximized={expanded} active={onFolders && !hidden && !closing} kept={hides("folders")} binSlot={onFolders ? binSlot : null} />}
      {(hasTimeline || preloadTimeline) && botId && source && <TimelinePane key={botId} botId={botId} threadId={source.threadId} maximized={expanded} closing={closing} profileName={profileName} kept={hides("timeline")} preloading={!hasTimeline} />}
      {keep.includes("terminal") && shell && !phone && <TerminalSlot shell={shell} maximized={expanded} kept={hides("terminal")} />}
      {onPeople && roster && <PeoplePage roster={roster} maximized={expanded} />}
      {rail && threadId && (
        <div ref={column} role="tablist" aria-orientation="vertical" className="pane-rail" onKeyDown={railKeyDown}>
          <PaneTabs rail row={column} threadId={threadId} tabs={views} active={onPeople ? null : active} onOpen={open} onClose={askClose} onSay={setSaid} />
          <span className="pane-rail-add"><PaneToolMenu rows={menuRows} onPick={open} /></span>
          {people && <i aria-hidden className="pane-rail-rule" />}
          {people && (
            <div data-pane-people className="pane-rail-item" data-selected={onPeople || undefined}>
              <button type="button" role="tab" aria-selected={onPeople} title={t("teamRoom.people")} onClick={() => showPeople(threadId)}><Users size={17} aria-hidden /><span className="sr-only">{t("teamRoom.people")}</span></button>
            </div>
          )}
        </div>
      )}
      {unsaved?.unsaved && <ConfirmDialog title={t("confirm.discardChanges")} body={unsaved.name} confirmLabel={t("confirm.discard")} onCancel={() => setLeaving(null)} onConfirm={() => {
        close(unsaved);
        if (unsaved.unsaved) loadTheirs(unsaved.unsaved);
      }} />}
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
}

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

function ShowFrame({ item, maximized, kept }: { item: ShowItem; maximized: boolean; kept?: boolean }) {
  const { t } = useI18n();
  const src = item.src ?? linkedFileSrc(item.threadId, item.path);
  const opens = !openLosesSignIn(src, item.src ? undefined : item.path);
  const name = showName(item.path);
  const Icon = FILE_ICON[item.kind];
  const [loads, setLoads] = useState(0);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pageSrc, setPageSrc] = useState<string>();
  const [kit, setKit] = useState(false);
  const [text, setText] = useState<string>();
  const actionRef = useRef(0);
  const skin = useSkin();

  useEffect(() => {
    actionRef.current += 1;
    setActionError(null);
    return () => { actionRef.current += 1; };
  }, [src]);

  useEffect(() => {
    if (item.kind !== "text" || /[?&]sha=/.test(src)) return;
    return watchText(item, () => setLoads(n => n + 1));
  }, [item, src]);

  useEffect(() => {
    if (item.kind !== "text") return;
    let alive = true;
    fetch(src)
      .then(async (res) => {
        if (!res.ok || Number(res.headers.get("content-length")) > TEXT_MAX) {
          void res.body?.cancel();
          throw new Error("unshowable");
        }
        const body = await res.text();
        if (body.length > TEXT_MAX) throw new Error("unshowable");
        if (!alive) return;
        setText(body);
        setFailed(false);
        setReady(true);
      })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [item.kind, src, loads]);

  // Resolve the page's grant in the app; the opaque frame cannot authenticate itself. A page kit takes the skin's colors from the URL, so a new skin reloads it.
  useEffect(() => {
    if (item.kind !== "page") return;
    let alive = true;
    fetch(src, { headers: { Range: "bytes=0-0" } })
      .then((res) => {
        if (!alive) return;
        const theme = pageTheme(getComputedStyle(document.documentElement));
        if (!res.ok && res.status !== 416) setFailed(true);
        else {
          setKit(res.headers.has("x-page-kit"));
          setPageSrc(theme ? `${res.url}?${theme}` : res.url);
        }
      }, () => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [item.kind, src, loads, skin]);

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
  const reload = () => { actionRef.current += 1; setActionError(null); setReady(false); setFailed(false); setPageSrc(undefined); setLoads(loads + 1); };

  return (
    <div className="verify-watch-frame show-frame" data-kind={item.kind} data-maximized={maximized || undefined} data-kept={kept}>
      <div className="verify-watch-bar show-frame-bar">
        <Icon size={14} aria-hidden="true" className="show-frame-icon" />
        <span className="show-frame-name" title={item.path}>{name}</span>
        {item.kind === "page" && <button type="button" className="verify-watch-icon" onClick={reload} aria-label={t("show.reload")} title={t("show.reload")}><RefreshCw size={14} /></button>}
        <button type="button" className="verify-watch-icon" onClick={save} aria-label={t(item.kind === "page" ? "show.saveHtml" : "show.save")} title={t(item.kind === "page" ? "show.saveHtml" : "show.save")}><Download size={14} /></button>
        {opens && <button type="button" className="verify-watch-icon" onClick={open} aria-label={t("show.open")} title={t("show.open")}><ExternalLink size={14} /></button>}
      </div>
      {actionError && <p role="alert" data-show-action-error className="shrink-0 border-b border-danger/30 bg-danger/10 px-3 py-1.5 text-[12px] text-danger">{actionError}</p>}
      <div className="show-stage" data-ready={ready || undefined}>
        {failed
          ? <div className="verify-watch-banner" role="status">{t("show.failed")} {opens && <button type="button" data-show-fallback className="ml-1 underline" onClick={open}>{t("show.open")}</button>}</div>
          : item.kind === "image"
            ? <img src={src} alt={name} onLoad={() => setReady(true)} onError={() => setFailed(true)} />
            : item.kind === "pdf"
              ? <Suspense fallback={null}><ShowPdf src={src} onReady={() => setReady(true)} onFail={() => setFailed(true)} /></Suspense>
              : item.kind === "text"
                ? text !== undefined && <pre>{text}</pre>
                : pageSrc && <iframe key={loads} src={pageSrc} sandbox="allow-scripts" title={name} onLoad={() => setReady(true)} />}
      </div>
    </div>
  );
}

/** A linked folder through the Media list: pictures step with the arrows, a page or PDF shows here, the rest download. */
function ShowFolder({ item, maximized, kept }: { item: ShowItem; maximized: boolean; kept?: boolean }) {
  const { t } = useI18n();
  const [listing, setListing] = useState<FolderListing | null>(() => takeFolder(item.threadId, item.path));
  const [failed, setFailed] = useState(false);
  const name = showName(item.path.replace(/[\\/]+$/, ""));

  useEffect(() => watchFolder(item.threadId, item.path, (got) => {
    setFailed(false);
    setListing(got);
  }), [item.threadId, item.path]);

  // Reopened from the Show tab, the folder lists again.
  useEffect(() => {
    if (listing) return;
    let alive = true;
    void linkedFolder(item.threadId, item.path).then((got) => {
      if (!alive) return;
      if (got) setListing(got);
      else setFailed(true);
    });
    return () => { alive = false; };
  }, [item.threadId, item.path, listing]);

  const files = useMemo(() => listing?.files.map((file) => mediaFile(item.threadId, { kind: "l", name: file.name, ref: file.path, size: file.size }, file.modified)) ?? null, [item.threadId, listing]);

  return (
    <div className="verify-watch-frame show-frame show-media" data-kind="folder" data-maximized={maximized || undefined} data-kept={kept} aria-busy={!files && !failed || undefined}>
      <div className="verify-watch-bar show-frame-bar">
        <Folder size={14} aria-hidden="true" className="show-frame-icon" />
        <span className="show-frame-name" title={item.path}>{name}</span>
      </div>
      {failed
        ? <div className="verify-watch-banner" role="status">{t("show.folderFailed")}</div>
        : <MediaFiles files={files} pickFor={`${item.threadId}\n${item.path}`} empty="chat.folder.empty">
          {listing && listing.more > 0 && <p data-folder-more className="show-media-empty">{t(listing.more === 1 ? "chat.folder.moreOne" : "chat.folder.more", { count: listing.more })}</p>}
        </MediaFiles>}
    </div>
  );
}
