import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type WheelEvent } from "react";
import { ArrowLeft, ChevronDown, FolderOpen, SquareX, X } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { Bot } from "@/state/store";
import { api, useStoreDispatch, visibleMessages } from "@/state/store";
import { useI18n } from "@/lib/i18n";
import { readTerminalMatch, terminalTheme, TERMINAL_APPEARANCE_EVENT } from "@/lib/terminal-appearance";
import { terminalComposition } from "@/lib/terminal-composition";
import { createTerminalLineTracker } from "@/lib/terminal-input";
import { loadWebTerminalFonts, terminalInputPieces, webTerminalFonts, type LiveOutput, type TerminalBridge } from "@/lib/web-terminal-bridge";
import { workerPaneOrder } from "@/lib/terminal-hotkeys";
import { lastViewedPanes } from "@/lib/terminal-panes";
import { latestPaneRun, paneProvider, parseWorkerLabel, rosterChip, workerRuns } from "@/lib/worker-runs";
import { paneActivity, watchWorker, WORKER_READ_MS, type WorkerActivity } from "@/lib/worker-state";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { shortcutLetter } from "@/lib/shortcuts";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Presence } from "@/lib/use-presence";
import { ConfirmDialog } from "./ConfirmDialog";
import { ErrorDetails } from "./ErrorDetails";
import { WorkerChip, WorkerMark, WorkerRefusal } from "./WorkerRows";
import "@xterm/xterm/css/xterm.css";
import { trackFeatureOnce } from "@/lib/usage-stats";
import { noteTerminalFetching, noteTerminalShown, type TerminalStart } from "@/lib/cold-open-timing";

type SessionInfo = { cwd: string; shell: string };
type OutputEvent = LiveOutput;
type TerminalSnapshot = { id: string; cwd: string; shell: string; output: string; exitCode: number | null; seq: number; launchProject?: string | null; label?: string; cols?: number; rows?: number; sizes?: LiveOutput["sizes"]; alternate?: boolean; modes?: number[]; resetModes?: number[]; start?: TerminalStart };
type BotPane = { id: string; script?: boolean; label: string | null; exited?: boolean; workerActivity?: WorkerActivity };
const TERMINAL_FONT_MIN = 8;
const TERMINAL_FONT_MAX = 128;
const HEADER_CONTROL = "text-ink-secondary hover:bg-raised hover:text-ink";
const HEADER_ICON = `flex shrink-0 items-center justify-center rounded-md p-1.5 ${HEADER_CONTROL}`;
// oxlint-disable-next-line no-control-regex -- ConPTY writes these before the shell draws, so an open counts from its first visible text.
const TERMINAL_ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -/]*[0-~])/g;
const showsText = (data: string) => [...data.replace(TERMINAL_ESCAPES, "")].some((char) => char > " " && char !== "\x7f");

function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const norm = (value: string) => value.replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

// Docked beside the chat, Ctrl+F opens the chat's search instead of reaching the shell.
const chatFindKey = (event: KeyboardEvent, el: Element) => (event.ctrlKey || event.metaKey) && !event.altKey && shortcutLetter(event, "find") && el.closest("[data-side]") !== null;

// Live output queues of mounted overlays (read by tests).
export const terminalLiveQueues: { id: string; data: string; seq: number }[][] = [];

// Where somebody stood in a terminal and what they had marked, until it is drawn again.
type ReadingPlace = { row: number; rows: string; mark?: { x: number; down: number; length: number; cols: number; lines: string[]; text: string } };
const leftAt = new Map<string, ReadingPlace>();
const rowsAt = (terminal: Terminal, row: number) => [0, 1, 2].map((n) => terminal.buffer.active.getLine(row + n)?.translateToString(true)).join("\n");
function markedRow(terminal: Terminal, { rows, mark }: ReadingPlace) {
  if (!mark || mark.cols !== terminal.cols) return -1;
  let found = -1;
  for (let row = terminal.buffer.active.baseY; row >= 0; row--) {
    if (!mark.lines.every((line, n) => line === terminal.buffer.active.getLine(row + mark.down + n)?.translateToString(true))) continue;
    if (rowsAt(terminal, row) !== rows) continue;
    if (found >= 0) return -1;
    found = row;
  }
  return found;
}

export function pickInitialPane(panes: { id: string; exited?: boolean }[], lastViewedId?: string | null): string | null {
  if (lastViewedId !== undefined && panes.some((item) => item.id === lastViewedId)) return lastViewedId;
  return null;
}

export function folderBasename(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop();
  return base || cwd;
}

export function TerminalWorkspace({
  bot,
  onClose,
  onMissing,
  focusBlocked,
  visible,
  paneFocus,
  onPaneOrder,
  webBridge,
}: {
  bot: Pick<Bot, "id" | "name" | "busy" | "cwd"> & Partial<Pick<Bot, "messages" | "activeLeafId" | "hasMore" | "workerPermissions">>;
  onClose: () => void;
  /** The pressed helper is gone: puts back what its press replaced. */
  onMissing?: () => void;
  focusBlocked: boolean;
  visible: boolean;
  paneFocus?: { sessionId: string | null; workerOnly?: boolean } | null;
  onPaneOrder?: (botId: string, order: string[] | null, pane?: string | null) => void;
  /** A desktop browser's live bridge; the app uses its preload. */
  webBridge?: TerminalBridge;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const sidebarOnRight = useSidebarSide() === "right";
  const phone = useIsPhone();
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const visibleRef = useRef(visible);
  const projectRef = useRef(bot.cwd ?? null);
  const botIdRef = useRef(bot.id);
  const blockedRef = useRef(focusBlocked || !visible);
  const openShellRef = useRef<((restart: boolean) => void) | null>(null);
  const resizeRef = useRef<((reopen?: boolean) => void) | null>(null);
  const dropPendingReplayRef = useRef<(() => void) | null>(null);
  const replacingRef = useRef(false);
  const lineInputsRef = useRef(new Map<string, ReturnType<typeof createTerminalLineTracker>>());
  const workers = useMemo(
    () => workerRuns(visibleMessages({ messages: bot.messages ?? [], activeLeafId: bot.activeLeafId, hasMore: bot.hasMore }), bot.workerPermissions),
    [bot.messages, bot.activeLeafId, bot.hasMore, bot.workerPermissions],
  );
  const workersRef = useRef(workers);
  useLayoutEffect(() => {
    blockedRef.current = focusBlocked || !visible;
    visibleRef.current = visible;
    projectRef.current = bot.cwd ?? null;
    botIdRef.current = bot.id;
    workersRef.current = workers;
  }, [focusBlocked, visible, bot.cwd, bot.id, workers]);
  const [generation, setGeneration] = useState(0);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [launchProject, setLaunchProject] = useState<string | null>(null);
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [needsFolder, setNeedsFolder] = useState(false);
  const [folderReason, setFolderReason] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [closeTarget, setCloseTarget] = useState<{ id: string; name: string } | null>(null);
  const [closingPane, setClosingPane] = useState<string | null>(null);
  const [panes, setPanes] = useState<BotPane[]>([]);
  const [pane, setPane] = useState<string | null>(null);
  const [seeded, setSeeded] = useState(false);
  const pickedRef = useRef(false);
  const selectPane = (id: string | null) => {
    pickedRef.current = true;
    lastViewedPanes.set(bot.id, id);
    setPane(id);
  };
  // A pick in the list settles a press that still waits, so nothing brings the pressed worker back.
  const pickPane = (id: string | null) => {
    const waiting = paneFocus && focusedRef.current !== paneFocus;
    if (waiting) focusedRef.current = paneFocus;
    selectPane(id);
    if (waiting && id === pane) openShellRef.current?.(false);
  };
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const paneRef = useRef(pane);
  paneRef.current = pane;
  const seededRef = useRef(seeded);
  seededRef.current = seeded;
  const paneFocusRef = useRef(paneFocus);
  paneFocusRef.current = paneFocus;
  const focusedRef = useRef<typeof paneFocus>(null);
  // The focus used last when a helper's press opened the view; undefined when the view was open or opened without one.
  const openedOnRef = useRef<typeof paneFocus>(undefined);
  const paneBeforeRef = useRef<string | null>(null);
  const missingWorker = useEffectEvent((focus: typeof paneFocus) => {
    if (!visible || !focus?.workerOnly || focus !== paneFocus || focusedRef.current === focus) return;
    const opened = openedOnRef.current === focusedRef.current;
    focusedRef.current = focus;
    if (pane === focus.sessionId || lastViewedPanes.get(bot.id) === focus.sessionId) selectPane(pickInitialPane(panes, paneBeforeRef.current));
    if (opened) (onMissing ?? onClose)();
  });
  // A browser's list is as old as its last poll, so a helper it lacks may just have started.
  const lookAgain = useEffectEvent(async (focus: NonNullable<typeof paneFocus>) => {
    if (!visible || !focus.workerOnly) return;
    const bridge = webBridge ?? window.ogb?.terminal;
    const snapshot = await Promise.resolve(bridge?.readBot?.(bot.id, { panesOnly: true })).catch(() => undefined);
    // A failed read tells nothing: opening the helper says whether it is there.
    if (!snapshot?.panes) {
      if (focus !== paneFocusRef.current || focusedRef.current === focus || paneRef.current === focus.sessionId) return;
      paneBeforeRef.current = paneRef.current;
      return selectPane(focus.sessionId);
    }
    const found = snapshot.panes.find((item) => item.sessionId === focus.sessionId && !item.exited);
    if (!found) return missingWorker(focus);
    setPanes((list) => [...list.filter((item) => item.id !== found.sessionId), { id: found.sessionId, label: found.label, script: found.script, workerActivity: paneActivity(found) }]);
  });
  const heldOpenRef = useRef(false);
  // A pane the host closes hands the view to Main; the keyboard follows only if it was in the terminal.
  const quietAttachRef = useRef(false);

  const projectMismatch = Boolean(session && !samePath(bot.cwd ?? null, launchProject));
  const showProjectBanner = projectMismatch && !bannerDismissed && !webBridge;
  const folderLabel = bot.cwd ? folderBasename(bot.cwd) : t("terminal.privateWorkspace");
  const folderTooltip = bot.cwd ?? t("terminal.privateWorkspace");

  useEffect(() => {
    setBannerDismissed(false);
  }, [bot.cwd]);

  // Bot-spawned panes: seeded once, then pushed by the host on open.
  useEffect(() => {
    const bridge = webBridge ?? window.ogb?.terminal;
    setPanes([]);
    setPane(null);
    setSeeded(false);
    if (!bridge) return;
    let alive = true;
    const closed = new Set<string>();
    void Promise.resolve().then(() => webBridge ? bridge.readBot?.(bot.id, { panesOnly: true }) : bridge.readBot?.(bot.id)).then((snapshot) => {
      if (!alive || !snapshot?.panes) return;
      const seeded = snapshot.panes.filter((item) => !item.main && !closed.has(item.sessionId)).map((item) => ({ id: item.sessionId, label: item.label, script: item.script, exited: item.exited, workerActivity: paneActivity(item) }));
      setPanes((list) => [...seeded, ...list.filter((item) => !seeded.some((seed) => seed.id === item.id))]);
    }).catch(() => {}).finally(() => { if (alive) setSeeded(true); });
    const offOpened = bridge.onOpened?.((event) => {
      if (event.botId !== bot.id) return;
      setPanes((list) => list.some((item) => item.id === event.id) ? list : [...list, { id: event.id, label: event.label, script: event.script }]);
    });
    const offExit = bridge.onExit((event) => {
      setPanes((list) => list.map((item) => item.id === event.id && !item.exited ? { ...item, exited: true } : item));
    });
    const offClosed = bridge.onClosed?.((event) => {
      if (event.botId !== bot.id) return;
      closed.add(event.id);
      if (lastViewedPanes.get(bot.id) === event.id) lastViewedPanes.set(bot.id, null);
      if (paneRef.current === event.id && !hostRef.current?.contains(document.activeElement)) quietAttachRef.current = true;
      setPanes((list) => list.filter((item) => item.id !== event.id));
      setPane((current) => current === event.id ? null : current);
    });
    return () => {
      alive = false;
      offOpened?.();
      offExit();
      offClosed?.();
    };
  }, [bot.id]);

  const watchWorkers = visible && panes.some(item => !item.exited && watchWorker(latestPaneRun(workers, item.id), item.workerActivity));
  useEffect(() => {
    const bridge = webBridge ?? window.ogb?.terminal;
    if (!bridge || !watchWorkers) return;
    let alive = true;
    const timer = setInterval(async () => {
      try {
        const snapshot = await bridge.readBot?.(bot.id, { panesOnly: true });
        if (!alive || !snapshot?.panes) return;
        const updates = new Map(snapshot.panes.map(p => [p.sessionId, { workerActivity: paneActivity(p), script: p.script }]));
        setPanes(list => list.map(item => ({ ...item, workerActivity: updates.get(item.id)?.workerActivity, script: updates.get(item.id)?.script ?? item.script })));
      } catch {}
    }, WORKER_READ_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [bot.id, webBridge, watchWorkers]);

  // xterm + bridge listeners for this bot. Shell open waits until visible.
  useEffect(() => {
    const host = hostRef.current;
    const bridge = webBridge ?? window.ogb?.terminal;
    if (!host || !bridge) return;
    let alive = true;
    let id: string | null = null;
    let lastSeq = 0;
    let frame = 0;
    let appearanceRequest = 0;
    let opening = false;
    let replayComplete = false;
    let replaying: boolean | OutputEvent = false;
    let seen: IntersectionObserver | null = null;
    let quiet = quietAttachRef.current;
    quietAttachRef.current = false;
    const liveQueue: OutputEvent[] = [];
    terminalLiveQueues.push(liveQueue);
    const exits = new Map<string, number>();
    setSession(null);
    setLaunchProject(null);
    setExitCode(null);
    setError("");
    setNeedsFolder(false);
    setFolderReason(null);
    setReplacing(false);
    replacingRef.current = false;
    sessionIdRef.current = null;
    const terminal = new Terminal({
      cursorBlink: false,
      fontFamily: '"JetBrainsMono Nerd Font Mono", "JetBrainsMono NFM", "Cascadia Code NF", "Cascadia Mono", Consolas, "Malgun Gothic", monospace',
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5000,
      allowProposedApi: false,
      disableStdin: true,
    });
    terminalRef.current = terminal;
    const fit = new FitAddon();
    fitRef.current = fit;
    terminal.loadAddon(fit);
    // Ctrl+click follows links: xterm reports mousedown bytes before the linkifier
    // activates, so plain-click links would also click through to mouse-mode TUIs.
    const openLink = (event: MouseEvent, url: string) => {
      if (!event.ctrlKey && !event.metaKey) return;
      if (!/^https?:\/\//i.test(url)) return;
      void window.ogb?.openExternal?.(url);
    };
    const showLink = (url: string | null) => {
      if (url) host.title = url;
      else host.removeAttribute("title");
    };
    const links = new WebLinksAddon(openLink, {
      hover: (_event, text) => showLink(text),
      leave: () => showLink(null),
    });
    terminal.loadAddon(links);
    terminal.options.linkHandler = {
      activate: openLink,
      hover: (_event, text) => showLink(text),
      leave: () => showLink(null),
    };
    terminal.open(host);
    const report = (cause: unknown) => { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); };
    let requestedSize: { id: string; cols: number; rows: number } | null = null;
    let repaintAt: { cols: number; rows: number } | null = null;
    const syncSize = (refresh = false) => {
      if (!alive || !visibleRef.current || replaying || !host.clientWidth || !host.clientHeight) return;
      fit.fit();
      const { cols, rows } = terminal;
      if (refresh) terminal.refresh(0, Math.max(0, rows - 1));
      if (!id || exits.has(id)) return;
      // A different size already repaints an alternate screen. Bounce only at the same size.
      const bounce = repaintAt?.cols === cols && repaintAt.rows === rows && rows > 1;
      repaintAt = null;
      if (!bounce && requestedSize?.id === id && requestedSize.cols === cols && requestedSize.rows === rows) return;
      const size = { id, cols, rows };
      requestedSize = size;
      const failed = (cause: unknown) => {
        if (requestedSize === size) requestedSize = null;
        report(cause);
      };
      try {
        // Resize and input share the PTY channel, including both halves of a repaint.
        if (bounce) void Promise.resolve(bridge.resize(size.id, cols, rows - 1)).catch(failed);
        void Promise.resolve(bridge.resize(size.id, cols, rows)).catch(failed);
      } catch (cause) {
        failed(cause);
      }
    };
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { syncSize(true); });
    };
    const defaultFont = webBridge ? webTerminalFonts(terminal.options.fontFamily ?? "") : terminal.options.fontFamily;
    const theme = async () => {
      const request = ++appearanceRequest;
      const imported = readTerminalMatch() ? await bridge.appearance?.().catch(() => null) : null;
      // xterm measures cells when the font option changes, so a web font must be loaded by then.
      if (webBridge) await loadWebTerminalFonts();
      if (!alive || request !== appearanceRequest) return;
      const css = getComputedStyle(host);
      const color = (name: string) => css.getPropertyValue(`--color-${name}`).trim();
      terminal.options.fontFamily = imported?.fontFamily ? `${JSON.stringify(imported.fontFamily)}, monospace` : defaultFont;
      terminal.options.fontSize = imported?.fontSize ?? 13;
      terminal.options.theme = { ...terminalTheme(color), ...imported?.theme };
      // Imported schemes and truecolor prompts bypass the readable palette.
      terminal.options.minimumContrastRatio = 4.5;
      if (host.parentElement) host.parentElement.style.backgroundColor = imported?.theme.background ?? "";
      syncSize();
    };
    void theme();
    fit.fit();
    let unpainted: { start?: TerminalStart } | null = null;
    const painted = () => {
      const open = unpainted;
      unpainted = null;
      if (open) noteTerminalShown(pane ?? undefined, undefined, open.start);
    };
    const receive = (event: OutputEvent) => {
      if (event.id !== id) return;
      if (event.seq <= lastSeq) return event.done?.();
      if (!replayComplete) {
        liveQueue.push(event);
        return;
      }
      lastSeq = event.seq;
      const done = unpainted && showsText(event.data) ? () => { event.done?.(); painted(); } : event.done;
      if (event.sizes || replaying) {
        replaying = event;
        const parsed = () => {
          done?.();
          if (replaying === event) { replaying = false; resize(); }
        };
        if (event.sizes) play(event.data, event.sizes, parsed);
        else terminal.write(event.data, parsed);
      } else if (done) terminal.write(event.data, done);
      else terminal.write(event.data);
    };
    const offData = bridge.onData((event) => {
      if (replayComplete) {
        receive(event);
        return;
      }
      // Queue only the attaching session; drop everything while no attach is in flight.
      if (!opening && (id === null || event.id !== id)) return;
      liveQueue.push(event);
    });
    const offExit = bridge.onExit((event) => {
      if (!replayComplete || event.id === id) exits.set(event.id, event.exitCode);
      if (event.id === id) {
        terminal.options.disableStdin = true;
        setExitCode(event.exitCode);
      }
    });
    const offError = bridge.onError?.((event) => {
      if (event.id === id) {
        terminal.options.disableStdin = true;
        report(event.message);
      }
    });
    // Forward keystrokes and emulator replies only after historical replay finishes.
    // onBinary carries non-UTF8 mouse reports (wheel in X10/RXVT mode); without it the wheel is dropped.
    let pasting = false;
    let paste: Promise<void> | undefined;
    const forwardInput = (data: string, track = true) => {
      if (!id || !replayComplete || terminal.options.disableStdin || exits.has(id)) return;
      if (track) trackFeatureOnce("terminal.type");
      const sessionId = id;
      let submitted = false;
      if (track && panesRef.current.some((pane) => pane.id === sessionId)) {
        let input = lineInputsRef.current.get(sessionId);
        if (!input) {
          input = createTerminalLineTracker();
          lineInputsRef.current.set(sessionId, input);
        }
        submitted = input(data);
      }
      const afterMessageId = submitted ? latestPaneRun(workersRef.current, sessionId)?.messageIds.at(-1) : undefined;
      const typedAt = Date.now();
      const send = async () => {
        if (!alive || id !== sessionId || exits.has(sessionId)) return;
        if (/[\r\n]/.test(data)) syncSize();
        await Promise.all(terminalInputPieces(data).map(piece => bridge.write(sessionId, piece)));
        if (submitted) void Promise.resolve(api(`/api/bots/${encodeURIComponent(bot.id)}/terminal/resume`, {
          method: "POST", body: JSON.stringify({ sessionId, afterMessageId, submittedAgo: Date.now() - typedAt }),
        })).catch(() => {});
      };
      void (paste && !pasting ? paste.then(send) : send()).catch(report);
    };
    const composition = terminalComposition(terminal, host);
    const input = terminal.onData((data) => { if (data) forwardInput(data); });
    const inputBinary = terminal.onBinary((data) => forwardInput(data, false));
    // Windows Terminal copy/paste. xterm maps Ctrl+C/V to raw control bytes
    // (^C/^V) and leaves Shift+Insert dead, so claim them here. False claims.
    const copySelection = (text: string) => {
      const finish = () => {
        if (alive) terminal.clearSelection();
      };
      void Promise.resolve()
        .then(() => navigator.clipboard.writeText(text))
        .catch(() => window.ogb?.clipboard?.writeText(text))
        .then(finish, finish);
    };
    const readClipboardText = async (): Promise<string> => {
      try {
        return await navigator.clipboard.readText();
      } catch {
        // Renderer clipboard is unreadable; try the native bridge next.
      }
      try {
        return (await window.ogb?.clipboard?.readText()) ?? "";
      } catch {
        return "";
      }
    };
    const pasteClipboard = () => {
      const target = id;
      const pending = Promise.all([paste, readClipboardText()]).then(([, text]) => {
        if (!alive || !target || id !== target || !text || terminal.options.disableStdin || exits.has(target)) return;
        const lines = text.replace(/\r?\n/g, "\r");
        pasting = true;
        // Not terminal.paste: it empties the textarea, and with it a syllable begun while the clipboard was read.
        try { terminal.input(terminal.modes.bracketedPasteMode ? `\x1b[200~${lines}\x1b[201~` : lines); } finally { pasting = false; }
      }).catch(report);
      paste = pending;
      void pending.then(() => { if (paste === pending) paste = undefined; });
    };
    const mac = /Mac/i.test(globalThis.navigator?.platform ?? "");
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown") return true;
      if (!composition.keydown(event)) return false;
      if (chatFindKey(event, host)) return false;
      if (event.metaKey || event.altKey || (mac && event.ctrlKey && !event.shiftKey)) return true;
      if (terminal.options.disableStdin || (id !== null && exits.has(id))) return true;
      const key = (event.key ?? "").toLowerCase();
      const isCopyKey = key === "c" || event.keyCode === 67;
      const isPasteKey = key === "v" || event.keyCode === 86;
      const isInsertKey = key === "insert" || event.keyCode === 45;
      if (event.ctrlKey && isCopyKey) {
        // Bare Ctrl+C with no selection keeps today's ^C (interrupt/close).
        if (!event.shiftKey && !terminal.hasSelection()) return true;
        const selected = terminal.getSelection();
        if (selected) copySelection(selected);
        else terminal.clearSelection();
        return false;
      }
      if (event.ctrlKey && isPasteKey) {
        // Native paste owns this: false skips xterm's ^V mapping without
        // canceling the keydown, so Chromium fires one paste on the textarea.
        return false;
      }
      if (event.shiftKey && !event.ctrlKey && isInsertKey) {
        event.preventDefault();
        pasteClipboard();
        return false;
      }
      return true;
    });
    resizeRef.current = (reopen) => {
      if (reopen) requestedSize = null;
      resize();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    const updateAppearance = () => { void theme(); };
    window.addEventListener(TERMINAL_APPEARANCE_EVENT, updateAppearance);
    const appearance = new MutationObserver(() => { void theme(); resize(); });
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin", "data-shape"] });

    let attachedLaunchProject: string | null = null;
    const canFocus = () => !blockedRef.current && !document.activeElement?.closest("[data-chat-find]");
    const finishAttach = (snapshot: TerminalSnapshot, launchedProject: string | null, modesRestored = false) => {
      if (!alive) return;
      if (!modesRestored) {
        const restoreModes = [
          ...(snapshot.resetModes ?? []).filter((mode) => mode !== 1049).map((mode) => `\x1b[?${mode}l`),
          ...(snapshot.modes ?? [])
            .filter((mode) => mode !== 47 && mode !== 1047 && mode !== 1049)
            .map((mode) => `\x1b[?${mode}h`),
        ]
          .join("");
        if (restoreModes) {
          terminal.write(restoreModes, () => finishAttach(snapshot, launchedProject, true));
          return;
        }
      }
      // Use lastSeq (not snapshot.seq): same-id fallback never advances lastSeq to
      // resumed.seq, so IPC-gap events in (lastSeq, snapshot.seq] stay drainable.
      const queued = [...liveQueue]
        .filter((event) => event.id === snapshot.id)
        .sort((a, b) => a.seq - b.seq);
      liveQueue.length = 0;
      replayComplete = true;
      replaying = false;
      if (unpainted && showsText(snapshot.output)) painted();
      for (const event of queued) receive(event);
      const code = exits.get(snapshot.id) ?? snapshot.exitCode;
      if (code !== null) exits.set(snapshot.id, code);
      setExitCode(code);
      terminal.options.disableStdin = code !== null;
      setSession({ cwd: snapshot.cwd, shell: snapshot.shell });
      const project = "launchProject" in snapshot ? snapshot.launchProject ?? null : launchedProject;
      attachedLaunchProject = project;
      setLaunchProject(project);
      setNeedsFolder(false);
      setFolderReason(null);
      setBannerDismissed(false);
      setReplacing(false);
      replacingRef.current = false;
      repaintAt = snapshot.alternate === true && code === null
        ? { cols: snapshot.cols ?? terminal.cols, rows: snapshot.rows ?? terminal.rows }
        : null;
      const left = leftAt.get(snapshot.id);
      if (left && leftAt.delete(snapshot.id)) {
        fit.fit();
        // The oldest rows can be gone by now, so the place is found by its words.
        const match = markedRow(terminal, left);
        let row = match >= 0 && match <= left.row ? match : left.row;
        while (row >= 0 && rowsAt(terminal, row) !== left.rows) row--;
        // Right after a new size xterm scrolls from its old place; only the top is sure.
        if (row >= 0) {
          terminal.scrollToTop();
          terminal.scrollToLine(row);
          if (left.mark && row === match) {
            terminal.select(left.mark.x, row + left.mark.down, left.mark.length);
            if (terminal.getSelection() !== left.mark.text) terminal.clearSelection();
          }
        }
      }
      if (visibleRef.current) {
        resize();
      }
      if (canFocus() && !quiet) terminal.focus();
      quiet = false;
    };
    // A replay that never reached the screen is stale: reset the attach so the
    // next show opens fresh instead of queueing output while hidden.
    const dropPendingReplay = () => {
      seen?.disconnect();
      seen = null;
      liveQueue.length = 0;
      replaying = false;
      id = null;
      sessionIdRef.current = null;
    };
    dropPendingReplayRef.current = () => { if (seen) dropPendingReplay(); };
    // ConPTY draws at absolute rows and never repaints on resize, so history only lines up at the PTY's size.
    const play = (output: string, sizes: NonNullable<LiveOutput["sizes"]>, done: () => void) => {
      const take = ({ cols, rows }: (typeof sizes)[number]) => { if (alive && cols && rows) terminal.resize(cols, rows); };
      // A previous live write can still be waiting in xterm at its own size.
      if (replayComplete) terminal.write("", () => take(sizes[0]!));
      else take(sizes[0]!);
      sizes.forEach(({ at }, n) => terminal.write(output.slice(at, sizes[n + 1]?.at), () => sizes[n + 1] ? take(sizes[n + 1]!) : done()));
    };
    const replay = (snapshot: TerminalSnapshot, launchedProject: string | null) => {
      replaying = true;
      if (typeof IntersectionObserver === "undefined") {
        play(snapshot.output, snapshot.sizes ?? [{ at: 0, cols: snapshot.cols, rows: snapshot.rows }], () => finishAttach(snapshot, launchedProject));
        return;
      }
      if (!visibleRef.current) {
        // Open settled while hidden: never arm a replay the screen cannot fire.
        dropPendingReplay();
        return;
      }
      // xterm pauses off-screen, and a resize there strands its viewport short of the bottom (xterm 6 never resyncs on render size).
      seen?.disconnect();
      const onScreen = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (seen !== onScreen) return;
        onScreen.disconnect();
        seen = null;
        if (!alive) return;
        play(snapshot.output, snapshot.sizes ?? [{ at: 0, cols: snapshot.cols, rows: snapshot.rows }], () => finishAttach(snapshot, launchedProject));
      });
      seen = onScreen;
      onScreen.observe(host);
    };

    const recoverPreservedSession = () => {
      if (!id) return;
      const isExited = exits.has(id);
      const queued = [...liveQueue]
        .filter((event) => event.id === id && event.seq > lastSeq)
        .sort((a, b) => a.seq - b.seq);
      liveQueue.length = 0;
      replayComplete = true;
      for (const event of queued) receive(event);
      terminal.options.disableStdin = isExited;
      if (isExited) {
        setExitCode(exits.get(id)!);
      } else if (canFocus()) {
        terminal.focus();
      }
    };

    const openShell = (restart: boolean) => {
      if (!alive || opening || !visibleRef.current) return;
      if (id && !restart) {
        noteTerminalFetching(pane ?? undefined);
        noteTerminalShown(pane ?? undefined, undefined, "mounted");
        return;
      }
      // A clicked worker waits for the pane list: a bare open would attach Main first and take its keys.
      const focus = paneFocusRef.current;
      const worker = focus?.workerOnly && focusedRef.current !== focus;
      if (worker && focus.sessionId !== pane) return;
      if (!pane && focus?.sessionId && focusedRef.current !== focus && !seededRef.current) {
        heldOpenRef.current = true;
        return;
      }
      if (restart && replacingRef.current) return;
      // The last press of this helper that still waits: a second one can come while the first opens.
      const pressed = () => {
        const last = paneFocusRef.current;
        return last?.workerOnly && last.sessionId === pane && focusedRef.current !== last ? last : undefined;
      };
      const expectedBotId = botIdRef.current;
      const expectedProject = projectRef.current;
      opening = true;
      if (restart) {
        replacingRef.current = true;
        setReplacing(true);
      }
      setError("");
      setNeedsFolder(false);
      setFolderReason(null);
      liveQueue.length = 0;
      replayComplete = false;
      terminal.options.disableStdin = true;
      fit.fit();
      const openInput: Parameters<typeof bridge.open>[0] = { botId: expectedBotId, cols: terminal.cols, rows: terminal.rows, restart, projectCwd: expectedProject };
      if (pane) openInput.sessionId = pane;
      noteTerminalFetching(pane ?? undefined);
      void Promise.resolve().then(() => bridge.open(openInput)).then(async (result) => {
        opening = false;
        if (!alive) return;
        if (botIdRef.current !== expectedBotId) {
          setReplacing(false);
          replacingRef.current = false;
          return;
        }
        if ("needsFolder" in result && result.needsFolder) {
          if (restart) {
            // Host keeps the prior session when the new target is unavailable.
            // Defer needsFolder until fallback open settles — avoid flashing the banner mid-resume.
            try {
              // Resume id unknown until open settles: queue everything like an open in flight.
              opening = true;
              const resumed = await bridge.open({ botId: expectedBotId, cols: terminal.cols, rows: terminal.rows, restart: false });
              opening = false;
              if (!alive) return;
              if (botIdRef.current !== expectedBotId) {
                setReplacing(false);
                replacingRef.current = false;
                return;
              }
              if (!("needsFolder" in resumed)) {
                // Same session already painted in xterm — skip re-dump to avoid duplicate scrollback.
                if (resumed.id !== id) {
                  id = resumed.id;
                  sessionIdRef.current = resumed.id;
                  lastSeq = resumed.seq;
                  replayComplete = false;
                  replay(resumed, expectedProject);
                } else {
                  // Same session already painted — skip re-dump, but still finishAttach for live drain + resize/focus.
                  // Keep lastSeq at the pre-restart watermark so finishAttach preserves IPC-gap events.
                  finishAttach(resumed, attachedLaunchProject);
                }
                return;
              }
              setNeedsFolder(true);
              setFolderReason(resumed.reason ?? result.reason ?? "choose-folder");
              recoverPreservedSession();
            } catch (cause) {
              opening = false;
              report(cause);
              setNeedsFolder(true);
              setFolderReason(result.reason ?? "choose-folder");
              recoverPreservedSession();
            }
            setReplacing(false);
            replacingRef.current = false;
          } else {
            setNeedsFolder(true);
            setFolderReason(result.reason ?? "choose-folder");
            id = null;
            sessionIdRef.current = null;
            setSession(null);
            setLaunchProject(null);
            setReplacing(false);
            replacingRef.current = false;
          }
          return;
        }
        // SAFETY: this branch follows the needsFolder discriminant from the terminal bridge.
        const snapshot = result as TerminalSnapshot;
        const press = pressed();
        if (press) {
          if (snapshot.id !== pane || snapshot.exitCode != null) return missingWorker(press);
          focusedRef.current = press;
        }
        unpainted = { start: snapshot.start };
        id = snapshot.id;
        sessionIdRef.current = snapshot.id;
        lastSeq = snapshot.seq;
        replayComplete = false;
        replay(snapshot, expectedProject);
      }).catch((cause) => {
        opening = false;
        setReplacing(false);
        replacingRef.current = false;
        if (!alive || botIdRef.current !== expectedBotId) return;
        const press = pressed();
        if (press && /unknown terminal|404/i.test(String(cause))) return missingWorker(press);
        report(cause);
        if (restart) recoverPreservedSession();
      });
    };
    openShellRef.current = openShell;
    // Retry and a folder pick remount to reattach; only Restart passes restart, so no pane switch kills Main.
    if (visibleRef.current) openShell(false);

    return () => {
      composition.dispose();
      alive = false;
      if (bridge.cancelOpen) void bridge.cancelOpen(bot.id).catch(() => {});
      openShellRef.current = null;
      dropPendingReplayRef.current = null;
      cancelAnimationFrame(frame);
      seen?.disconnect();
      seen = null;
      const queueIndex = terminalLiveQueues.indexOf(liveQueue);
      if (queueIndex >= 0) terminalLiveQueues.splice(queueIndex, 1);
      observer.disconnect();
      appearance.disconnect();
      window.removeEventListener(TERMINAL_APPEARANCE_EVENT, updateAppearance);
      offData();
      offExit();
      offError?.();
      input.dispose();
      inputBinary.dispose();
      links.dispose();
      host.removeAttribute("title");
      const { viewportY: row, baseY } = terminal.buffer.active;
      const mark = terminal.getSelectionPosition();
      if (id && replayComplete && row < baseY) {
        const place: ReadingPlace = { row, rows: rowsAt(terminal, row) };
        if (mark) {
          const { start, end } = mark;
          const lines = Array.from({ length: end.y - start.y + 1 }, (_, n) => terminal.buffer.active.getLine(start.y + n)?.translateToString(true) ?? "");
          place.mark = { x: start.x, down: start.y - row, length: (end.y - start.y) * terminal.cols + end.x - start.x, cols: terminal.cols, lines, text: terminal.getSelection() };
          if (markedRow(terminal, place) !== row) delete place.mark;
        }
        leftAt.set(id, place);
      }
      terminal.dispose();
      terminalRef.current = null;
      fitRef.current = null;
      resizeRef.current = null;
      sessionIdRef.current = null;
    };
  }, [bot.id, generation, pane]);

  // Hidden remount stays quiet; becoming visible opens or resumes once.
  useEffect(() => {
    openedOnRef.current = visible && paneFocus?.workerOnly && focusedRef.current !== paneFocus ? focusedRef.current : undefined;
    if (visible) {
      openShellRef.current?.(false);
      // The overlay keeps layout size while hidden, so no ResizeObserver fires on
      // return; run the resize trio (fit + refresh + PTY sync) explicitly.
      resizeRef.current?.(true);
      if (!blockedRef.current) terminalRef.current?.focus();
    } else {
      dropPendingReplayRef.current?.();
    }
  }, [visible]);

  // Each open lands on the last picked pane or Main. Waits for the seed.
  useEffect(() => {
    if (!visible) pickedRef.current = false;
    else if (seeded && !pickedRef.current) {
      pickedRef.current = true;
      if (paneFocus?.workerOnly && focusedRef.current !== paneFocus) return;
      const initial = pickInitialPane(panes, lastViewedPanes.get(bot.id));
      // A remembered pane may have closed while this bot was unmounted.
      if (lastViewedPanes.has(bot.id)) lastViewedPanes.set(bot.id, initial);
      setPane(initial);
    }
  }, [visible, seeded, panes, bot.id, paneFocus]);

  // Waits for the pane: a cold open seeds panes after mount.
  useEffect(() => {
    if (!paneFocus || focusedRef.current === paneFocus) return;
    if (paneFocus.sessionId !== null && !panes.some((item) => item.id === paneFocus.sessionId && !(paneFocus.workerOnly && item.exited))) {
      if (seeded) void lookAgain(paneFocus);
      return;
    }
    if (!paneFocus.workerOnly || paneFocus.sessionId === sessionIdRef.current) focusedRef.current = paneFocus;
    if (paneFocus.workerOnly && pane !== paneFocus.sessionId) paneBeforeRef.current = pane;
    selectPane(paneFocus.sessionId);
  }, [paneFocus, panes, seeded, visible]);

  // Opens what a pending worker click held: the pick above remounts onto the worker, or an unlisted one leaves Main.
  useEffect(() => {
    if (!seeded || !heldOpenRef.current) return;
    heldOpenRef.current = false;
    const focus = paneFocusRef.current;
    if (focus?.sessionId && focusedRef.current === focus && paneRef.current !== focus.sessionId) return;
    openShellRef.current?.(false);
  }, [seeded]);

  const onTerminalWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return;
    const terminal = terminalRef.current;
    if (!terminal) return;
    event.preventDefault();
    event.stopPropagation();
    const current = terminal.options.fontSize ?? 13;
    const next = Math.min(TERMINAL_FONT_MAX, Math.max(TERMINAL_FONT_MIN, current + (event.deltaY < 0 ? 1 : -1)));
    if (next === current) return;
    terminal.options.fontSize = next;
    resizeRef.current?.();
  };

  const chooseAndPersist = async () => {
    if (choosing) return;
    setChoosing(true);
    setError("");
    try {
      const picked = await window.ogb?.pickFolder?.(bot.cwd ?? undefined);
      if (!picked) return;
      const result: { bot?: Bot } = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ cwd: picked }),
      });
      if (result.bot) dispatch({ type: "botPatched", bot: result.bot });
      setNeedsFolder(false);
      setFolderReason(null);
      // Persist only - never inject cd or kill a live session from folder pick.
      if (pane === null && !sessionIdRef.current) setGeneration((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setChoosing(false);
    }
  };

  const requestRestartHere = () => {
    if (pane !== null || replacing || replacingRef.current) return;
    if (exitCode === null && sessionIdRef.current) setConfirmRestart(true);
    else {
      setBannerDismissed(false);
      // Dead/missing session: in-place restart (restart:true). openShell(false) would early-return while id is still set.
      openShellRef.current?.(true);
    }
  };

  const closePane = async (id: string) => {
    const close = (webBridge ?? window.ogb?.terminal)?.close;
    if (!close || closingPane === id) return;
    const targetBotId = bot.id;
    setClosingPane(id);
    setError("");
    try {
      await close(id);
      if (botIdRef.current !== targetBotId) return;
      if (lastViewedPanes.get(targetBotId) === id) lastViewedPanes.set(targetBotId, null);
      setPanes((list) => list.filter((item) => item.id !== id));
      setPane((current) => (current === id ? null : current));
    } catch (cause) {
      if (botIdRef.current !== targetBotId) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setClosingPane((current) => (current === id ? null : current));
    }
  };
  const requestClosePane = (id: string) => {
    const target = panes.find((item) => item.id === id);
    if (!target) return;
    if (target.exited) void closePane(id);
    else {
      setCloseTarget({ id, name: parseWorkerLabel(target.label).nick ?? id.slice(0, 8) });
      setConfirmClose(true);
    }
  };
  const roster = panes.map((item) => ({ sessionId: item.id, label: item.label, script: item.script, exited: item.exited, workerActivity: item.workerActivity }));
  const chip = rosterChip(workers, roster);
  const permission = pane !== null && chip.permissionPanes.has(pane);
  const paneOrder = workerPaneOrder(roster, workers);
  useLayoutEffect(() => {
    if (!visible) return;
    onPaneOrder?.(bot.id, paneOrder, pane);
    return () => onPaneOrder?.(bot.id, null);
  }, [bot.id, visible, onPaneOrder, paneOrder, pane]);
  useEffect(() => {
    const watch = webBridge ? undefined : window.ogb?.terminal?.watch;
    if (!watch || !visible || pane === null) return;
    const tell = () => { void watch(document.visibilityState === "hidden" ? null : pane).catch(() => {}); };
    tell();
    document.addEventListener("visibilitychange", tell);
    return () => {
      document.removeEventListener("visibilitychange", tell);
      void watch(null).catch(() => {});
    };
  }, [webBridge, visible, pane]);
  const selectedPane = panes.find((item) => item.id === pane);
  const watched = pane === null ? null : parseWorkerLabel(selectedPane?.label).nick ?? pane.slice(0, 8);
  const hotkeyOf = (sessionId: string | null) => {
    if (sessionId === null) return undefined;
    const index = paneOrder.indexOf(sessionId);
    return index >= 0 && index < 9 ? index + 1 : undefined;
  };

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-inset text-ink" aria-label={t("terminal.title")}>
      <header className={`@container/chathead flex h-[72px] shrink-0 items-center gap-3 border-b border-hairline bg-panel px-5 max-md:h-[60px] ${sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT}`}>
        {phone && <>
          <button type="button" onClick={onClose} aria-label={t("terminal.chat")} title={t("terminal.chat")} className={HEADER_ICON}>
            <ArrowLeft size={18} />
          </button>
          <span className="h-5 border-l border-hairline" aria-hidden />
        </>}
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[13px] font-medium">{t("terminal.title")} <span className="text-ink-secondary">/ {pane !== null && <WorkerMark compact provider={paneProvider(workers, pane, panes.find((item) => item.id === pane)?.label)} />}{watched ?? bot.name}</span></h1>
          <div className="mt-0.5 flex min-w-0 items-center gap-2">
            {webBridge ? (
              <span title={folderTooltip} className="inline-flex min-w-0 max-w-full items-center gap-1 px-1.5 py-0.5 text-[11px] text-ink-secondary">
                <FolderOpen size={12} className="shrink-0" />
                <span className="min-w-0 truncate font-mono">{folderLabel}</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void chooseAndPersist()}
                disabled={choosing || replacing}
                title={folderTooltip}
                aria-label={t("terminal.chooseFolder")}
                className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left text-[11px] disabled:opacity-60 ${HEADER_CONTROL}`}
              >
                <FolderOpen size={12} className="shrink-0" />
                <span className="min-w-0 truncate font-mono">{folderLabel}</span>
                <ChevronDown size={11} className="shrink-0 opacity-70" />
              </button>
            )}
            {projectMismatch && bannerDismissed ? (
              <span className="shrink-0 text-[11px] text-ink-secondary" title={launchProject ?? undefined}>· {t("terminal.differentProject")}</span>
            ) : null}
          </div>
        </div>
        {(permission || bot.busy) && <span className="shrink-0 text-[11px] text-accent-text" role="status">{t(permission ? "workers.waiting" : "terminal.agentWorking")}</span>}
        {pane !== null && !webBridge && (
          <button type="button" onClick={() => requestClosePane(pane)} disabled={closingPane === pane} aria-label={t("terminal.closePane")} title={t("terminal.closePane")} className={HEADER_ICON}>
            <SquareX size={18} />
          </button>
        )}
        {/* A docked terminal hides without the close broadcast, which would also shut the Workers pane taking its spot. */}
        <WorkerChip key={String(visible)} name={bot.name} {...chip} onOpenTerminalPane={pickPane} onOpenTerminal={() => pickPane(null)} hotkeyOf={hotkeyOf} className={`h-7.5 rounded-md [&_.text-ink-secondary]:text-inherit ${HEADER_CONTROL}`} />
      </header>
      <WorkerRefusal activity={selectedPane?.workerActivity} />
      {showProjectBanner && (
        <div role="status" className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 border-b border-hairline bg-inset px-5 py-1.5 text-[12px] text-ink">
          <span className="min-w-0 flex-1" title={launchProject ?? undefined}>
            {t("terminal.projectChanged")}
            {launchProject ? <span className="ml-2 font-mono text-[11px] text-ink-secondary">{launchProject}</span> : null}
          </span>
          <button type="button" onClick={requestRestartHere} disabled={replacing || pane !== null} className="shrink-0 text-accent-text underline disabled:opacity-60">
            {t("terminal.restartHere")}
          </button>
          <button type="button" onClick={() => setBannerDismissed(true)} className="shrink-0 rounded p-0.5 text-ink-secondary hover:bg-raised hover:text-ink" aria-label={t("terminal.dismissBanner")}>
            <X size={14} />
          </button>
        </div>
      )}
      {needsFolder && (
        <div
          role={folderReason === "explicit-unavailable" ? "alert" : "status"}
          className={`flex flex-wrap items-center justify-between gap-3 border-b px-5 py-3 text-[13px] ${
            folderReason === "explicit-unavailable" ? "border-danger/30 bg-danger/10 text-danger" : "border-hairline bg-panel text-ink"
          }`}
        >
          <span>{folderReason === "explicit-unavailable" ? t("terminal.folderMissing") : t("terminal.chooseFolderHelp")}</span>
          <button type="button" onClick={() => void chooseAndPersist()} disabled={choosing} className="inline-flex shrink-0 items-center gap-1.5 text-accent-text underline disabled:opacity-60">
            <FolderOpen size={14} /> {t("terminal.chooseFolder")}
          </button>
        </div>
      )}
      {error && !needsFolder && (
        <div role="alert" className="flex items-center justify-between gap-3 border-b border-danger/30 bg-danger/10 px-5 py-3 text-[13px] text-danger">
          <span>{error}</span>
          <button type="button" onClick={() => setGeneration((value) => value + 1)} disabled={replacing} className="shrink-0 underline disabled:opacity-60">{t("terminal.retry")}</button>
        </div>
      )}
      <div
        data-orbit-terminal
        className="min-h-0 flex-1 p-4"
        onKeyDown={(event) => { if (!chatFindKey(event.nativeEvent, event.currentTarget)) event.stopPropagation(); }}
        onWheelCapture={onTerminalWheel}
      >
        <div ref={hostRef} className="h-full w-full" />
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-hairline bg-panel px-5 py-2 text-[11px] text-ink-secondary">
        {exitCode === null ? (
          <span>
            {session?.shell.split(/[\\/]/).at(-1) ?? (needsFolder ? t("terminal.chooseFolder") : error ? t("terminal.unavailable") : t("terminal.connecting"))}
          </span>
        ) : (
          <div>
            <span>{t("terminal.exited")}</span>
            <ErrorDetails raw={`Exit code ${exitCode}`} />
          </div>
        )}
        {exitCode !== null ? (
          !webBridge && <button type="button" onClick={requestRestartHere} disabled={replacing || pane !== null} className="text-accent-text underline disabled:opacity-60">{t("terminal.restart")}</button>
        ) : (
          <span>{t("terminal.lifetime")}</span>
        )}
      </footer>
      <Presence open={confirmClose}>
        {(closing) => closeTarget && (
          <ConfirmDialog
            closing={closing}
            title={t("terminal.closePaneConfirmTitle")}
            body={t("terminal.closePaneConfirmBody", { name: closeTarget.name })}
            confirmLabel={t("terminal.closePane")}
            onCancel={() => setConfirmClose(false)}
            onConfirm={() => {
              void closePane(closeTarget.id);
              setConfirmClose(false);
            }}
          />
        )}
      </Presence>
      <Presence open={confirmRestart}>
        {(closing) => (
          <ConfirmDialog
            closing={closing}
            title={t("terminal.restartConfirmTitle", { folder: folderLabel })}
            body={t("terminal.restartConfirmBody")}
            confirmLabel={t("terminal.restartConfirmAction")}
            danger
            onCancel={() => setConfirmRestart(false)}
            onConfirm={() => {
              setConfirmRestart(false);
              setBannerDismissed(false);
              // In-place restart keeps painted scrollback; fallback can skip re-dump when session id matches.
              openShellRef.current?.(true);
            }}
          />
        )}
      </Presence>
    </main>
  );
}

