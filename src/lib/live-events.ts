/**
 * Supervise one browser EventSource for `/api/events`.
 *
 * EventSource hides SSE comment keepalives, so a half-open proxy can leave the
 * UI looking connected forever. The server also sends a visible `ping` frame;
 * this supervisor uses it as liveness, owns reconnects itself, and carries an
 * explicit replay cursor whenever it replaces the native EventSource.
 */
import { retryAvatars } from "./avatar-keep";
import { COLD_OPEN_QUERY, firstStreamId, markColdOpen, noteResumeCurrent, noteSse } from "./cold-open-timing";
import { onThisPc } from "./devices-setup";

export const LIVE_EVENTS_PATH = "/api/events";
export const LIVE_EVENTS_STALE_MS = 40_000;
const LIVE_EVENTS_RETRY_MIN_MS = 500;
const LIVE_EVENTS_RETRY_MAX_MS = 10_000;
// The reconnecting cue's 2 s grace follows this, so a dead link still shows at 10 s.
export const LIVE_EVENTS_WAKE_QUIET_MS = 8_000;

export interface LiveFrame {
  kind: string;
  cursor?: string;
  resumed?: boolean;
  /** Set here on frames a resumed stream replays from before it reconnected. */
  replayed?: boolean;
  /** The server's clock as it wrote a hello or ping. */
  now?: number;
  /** How far that clock was set since the server started. */
  moved?: number;
  event?: unknown;
}

interface LiveMessageEvent {
  data: string;
  lastEventId?: string;
}

export interface LiveEventSourceLike {
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: LiveMessageEvent) => void) | null;
  close: () => void;
}

interface ListenerTarget {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface LiveEventsPlatform {
  createEventSource: (url: string) => LiveEventSourceLike;
  windowTarget?: ListenerTarget;
  documentTarget?: ListenerTarget;
  /** The phone's network, where the browser tells it apart. */
  network?: ListenerTarget & { type?: string };
  isVisible: () => boolean;
  isOnline: () => boolean;
  now: () => number;
}

export interface LiveEventsHandlers {
  onFrame: (frame: LiveFrame) => void;
  /** Deliver from this frame through the replay boundary in one turn. */
  batchReplayFrom?: (frame: LiveFrame) => boolean;
  /** Rebuild the consumer's complete snapshot after the server says its
   * replay gap cannot be filled. The transport commits the new cursor only
   * after this succeeds; false/rejection closes the stream and retries from
   * the last known-good boundary. A cursor: the snapshot ends there, before
   * the hello, and the stream opens again from it. */
  onSnapshotRequired: (cursor?: string) => Promise<boolean | string>;
  /** `lost`: the link was really down since it last opened, also when `onError` kept quiet about it. */
  onOpen?: (lost: boolean) => void;
  /** Let another window send even while the reconnect notice is quiet. */
  onLost?: () => void;
  /** The snapshot or the last missed frame has reached the store. */
  onCurrent?: (current: boolean) => void;
  onError?: () => void;
  /** The link went silent or offline: requests from before may never answer. Runs before the new stream needs a connection. */
  onSilent?: () => void;
  /** The stream moves to a new connection though the old one still pinged: a phone may be on another network since. */
  onMoved?: () => void;
  /** The server's clock off each hello and ping, and when a hello was asked for; undefined from a server that sends none. */
  onServerTime?: (now?: number, moved?: number, asked?: number) => void;
  screens?: boolean;
  /** Reuse this tab's primary /api/events stream when one is already open, avoiding an extra HTTP/1.1 slot. */
  share?: boolean;
  staleMs?: number;
  retryMinMs?: number;
  retryMaxMs?: number;
  /** A phone's link dies while it sits in the background and takes seconds to return, so
   * onError waits this long after the page comes back, and stays silent while hidden. */
  wakeQuietMs?: number;
}

export function liveEventsUrl(options?: { since?: string | null; screens?: boolean; coldOpen?: string }): string {
  const params = new URLSearchParams();
  if (options?.since) params.set("since", options.since);
  if (options?.screens === false) params.set("screens", "off");
  if (options?.coldOpen) params.set(COLD_OPEN_QUERY, options.coldOpen);
  const query = params.toString();
  return query ? `${LIVE_EVENTS_PATH}?${query}` : LIVE_EVENTS_PATH;
}

export function isLivePing(frame: Pick<LiveFrame, "kind">): boolean {
  return frame.kind === "ping";
}

// Cursors read `<stream>:<seq>`; NaN when there is no sequence to compare.
function cursorSeq(cursor?: string): number {
  return Number(cursor?.slice(cursor.lastIndexOf(":") + 1) || NaN);
}

export function snapshotCoversHello(snapshot: unknown, hello?: string): boolean {
  if (typeof snapshot !== "string" || !hello) return false;
  const split = snapshot.lastIndexOf(":");
  const boundary = hello.lastIndexOf(":");
  const seq = cursorSeq(snapshot);
  const since = cursorSeq(hello);
  return split > 0 && boundary > 0 && snapshot.slice(0, split) === hello.slice(0, boundary) &&
    Number.isSafeInteger(seq) && Number.isSafeInteger(since) && seq >= since;
}

export function shouldReconnectLiveEvents(
  lastHeardAt: number,
  now: number,
  staleMs = LIVE_EVENTS_STALE_MS,
): boolean {
  return now - lastHeardAt >= staleMs;
}

/** Parse only the transport envelope here. Payloads remain owned by their
 * consumers; cloning every token delta through a general schema would put
 * avoidable work on the hottest renderer path. */
function parseLiveFrame(data: string): LiveFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  if (!value || Array.isArray(value) || Object(value) !== value) return null;
  // SAFETY: the object guard above establishes an indexable JSON object; each
  // transport-owned field is validated below before exposing LiveFrame.
  const candidate = value as {
    kind?: unknown;
    cursor?: unknown;
    resumed?: unknown;
    now?: unknown;
    event?: unknown;
  };
  if (candidate.kind !== String(candidate.kind)) return null;
  if (candidate.cursor !== undefined && candidate.cursor !== String(candidate.cursor)) return null;
  if (candidate.resumed !== undefined && candidate.resumed !== Boolean(candidate.resumed)) return null;
  if (candidate.now !== undefined && !Number.isFinite(candidate.now)) return null;
  // SAFETY: kind is a string and the optional transport fields were
  // checked against their exact primitive representations above.
  return candidate as LiveFrame;
}

function browserPlatform(overrides: Partial<LiveEventsPlatform>): LiveEventsPlatform | null {
  const NativeEventSource = globalThis.EventSource;
  const createEventSource =
    overrides.createEventSource ??
    (!NativeEventSource
      ? undefined
      : (url: string) => {
          const native = new NativeEventSource(url);
          const adapter: LiveEventSourceLike = {
            onopen: null,
            onerror: null,
            onmessage: null,
            close: () => native.close(),
          };
          native.onopen = () => adapter.onopen?.();
          native.onerror = () => adapter.onerror?.();
          native.onmessage = (event) => adapter.onmessage?.(event);
          return adapter;
        });
  if (!createEventSource) return null;

  const browserWindow = globalThis.window;
  const browserDocument = globalThis.document;
  return {
    createEventSource,
    windowTarget:
      overrides.windowTarget ??
      (browserWindow
        ? {
            addEventListener: (type, listener) => browserWindow.addEventListener(type, listener),
            removeEventListener: (type, listener) => browserWindow.removeEventListener(type, listener),
          }
        : undefined),
    documentTarget:
      overrides.documentTarget ??
      (browserDocument
        ? {
            addEventListener: (type, listener) => browserDocument.addEventListener(type, listener),
            removeEventListener: (type, listener) => browserDocument.removeEventListener(type, listener),
          }
        : undefined),
    // SAFETY: lib.dom leaves out navigator.connection, which Android browsers have and others lack.
    network: overrides.network ?? (globalThis.navigator as { connection?: LiveEventsPlatform["network"] } | undefined)?.connection,
    isVisible:
      overrides.isVisible ?? (() => !browserDocument || browserDocument.visibilityState === "visible"),
    isOnline: overrides.isOnline ?? (() => globalThis.navigator?.onLine !== false),
    now: overrides.now ?? Date.now,
  };
}

/** One step of a batch: a throw still reaches the error reports, and the steps after it still run. */
export function runOrReport(run: () => void) {
  try { run(); } catch (error) { queueMicrotask(() => { throw error; }); }
}

interface SharedLiveSub {
  onFrame: (frame: LiveFrame) => void;
  refresh: (onlyUnloaded?: boolean) => void;
  loaded: boolean;
}
let primaryStreams = 0;
const sharedSubs = new Set<SharedLiveSub>();

/**
 * Open and supervise one live stream. The returned function owns all cleanup:
 * after it runs, no EventSource, reconnect timer, or browser listener remains.
 * The optional platform is intentionally narrow so connection behavior can be
 * tested without a browser or network.
 */
export function openLiveEvents(
  handlers: LiveEventsHandlers,
  platformOverrides: Partial<LiveEventsPlatform> = {},
) {
  if (handlers.share && primaryStreams > 0 && !platformOverrides.createEventSource) {
    let stopped = false;
    const sub: SharedLiveSub = {
      onFrame: handlers.onFrame,
      loaded: false,
      refresh: (onlyUnloaded = false) => {
        if (stopped || (onlyUnloaded && sub.loaded)) return;
        void Promise.resolve(handlers.onSnapshotRequired()).then((ok) => {
          if (ok) sub.loaded = true;
        }, () => {});
      },
    };
    sharedSubs.add(sub);
    sub.refresh(false);
    const stop = () => {
      stopped = true;
      sharedSubs.delete(sub);
    };
    return Object.assign(stop, { reconnect: () => sub.refresh(false), lost: () => {} });
  }
  const platform = browserPlatform(platformOverrides);
  if (!platform) {
    handlers.onError?.();
    const stop = () => {};
    return Object.assign(stop, { reconnect: stop, lost: stop });
  }
  const isPrimary = !handlers.share && handlers.screens !== false && !platformOverrides.createEventSource;
  if (isPrimary) primaryStreams += 1;

  const local = globalThis.location !== undefined && onThisPc();
  const online = () => local || platform.isOnline();
  const staleMs = handlers.staleMs ?? LIVE_EVENTS_STALE_MS;
  const retryMinMs = Math.max(1, handlers.retryMinMs ?? LIVE_EVENTS_RETRY_MIN_MS);
  const retryMaxMs = Math.max(retryMinMs, handlers.retryMaxMs ?? LIVE_EVENTS_RETRY_MAX_MS);
  const staleCheckMs = Math.min(10_000, Math.max(250, staleMs / 2));
  const wakeQuietMs = handlers.wakeQuietMs ?? 0;

  let stopped = false;
  let source: LiveEventSourceLike | null = null;
  let linkOpen = false;
  let lost = false;
  let wakeQuietTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let cursor: string | null = null;
  let lastHeardAt = platform.now();
  let wakePending = false;
  let wasHidden = !platform.isVisible();
  let snapshotGeneration = 0;
  let pendingSnapshot: {
    generation: number;
    source: LiveEventSourceLike;
    boundaryCursor: string | null;
    newestFrameCursor: string | null;
  } | null = null;

  const clearRetry = () => {
    if (retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
  };

  const clearWakeQuiet = () => {
    if (wakeQuietTimer === null) return;
    clearTimeout(wakeQuietTimer);
    wakeQuietTimer = null;
  };

  const reportLost = () => {
    lost = true;
    handlers.onLost?.();
    if (wakeQuietMs > 0 && (wakeQuietTimer !== null || !platform.isVisible())) return;
    handlers.onError?.();
  };

  const holdReportsForWake = () => {
    if (wakeQuietMs === 0 || wakeQuietTimer !== null) return;
    wakeQuietTimer = setTimeout(() => {
      wakeQuietTimer = null;
      if (!linkOpen) handlers.onError?.();
    }, wakeQuietMs);
  };

  const replay: LiveFrame[] = [];
  let replayCursor: string | undefined;
  const deliver = (frame: LiveFrame) => {
    runOrReport(() => handlers.onFrame(frame));
    if (isPrimary) for (const sub of sharedSubs) runOrReport(() => sub.onFrame(frame));
  };
  const showReplay = () => {
    if (replayCursor) cursor = replayCursor;
    replayCursor = undefined;
    for (const frame of replay.splice(0)) deliver(frame);
  };

  const closeSource = () => {
    handlers.onCurrent?.(false);
    const current = source;
    source = null;
    linkOpen = false;
    if (!current) return;
    if (pendingSnapshot?.source === current) {
      snapshotGeneration += 1;
      pendingSnapshot = null;
    }
    current.onopen = null;
    current.onerror = null;
    current.onmessage = null;
    current.close();
    showReplay();
  };

  let connect: () => void;
  const scheduleReconnect = () => {
    if (stopped || retryTimer !== null || !online() || !platform.isVisible()) return;
    const exponent = Math.min(retryAttempt, 20);
    const delay = Math.min(retryMaxMs, retryMinMs * 2 ** exponent);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!platform.isVisible()) return;
      connect();
    }, delay);
  };

  const connectionLost = (current: LiveEventSourceLike) => {
    if (stopped || source !== current) return;
    wakePending = false;
    closeSource();
    reportLost();
    scheduleReconnect();
  };

  connect = () => {
    if (stopped || source || !online()) return;
    if (lost) handlers.onSilent?.();
    let current: LiveEventSourceLike;
    try {
      current = platform.createEventSource(
        liveEventsUrl({ since: cursor, screens: handlers.screens, coldOpen: firstStreamId() }),
      );
    } catch {
      reportLost();
      scheduleReconnect();
      return;
    }

    noteSse("created");
    source = current;
    const asked = (lastHeardAt = platform.now());
    // A resumed hello's cursor is the newest frame the server replays.
    let replayedThrough = NaN;
    const finishReplay = () => {
      replayedThrough = NaN;
      showReplay();
      handlers.onCurrent?.(true);
    };
    current.onopen = () => {
      if (stopped || source !== current) return;
      lastHeardAt = platform.now();
      linkOpen = true;
      clearWakeQuiet();
      markColdOpen("sseOpen");
      noteSse("open");
      retryAvatars();
      handlers.onOpen?.(lost);
      if (isPrimary) for (const sub of sharedSubs) sub.refresh(true);
      lost = false;
    };
    current.onerror = () => {
      noteSse("error");
      connectionLost(current);
    };
    current.onmessage = (event) => {
      if (stopped || source !== current) return;
      lastHeardAt = platform.now();

      const frame = parseLiveFrame(event.data);
      if (!frame) return;
      if (frame.kind === "hello" || isLivePing(frame)) handlers.onServerTime?.(frame.now, frame.moved, frame.kind === "hello" ? asked : undefined);

      // Heartbeats prove this socket is alive, but they are not application
      // state and never establish a replay boundary of their own.
      if (isLivePing(frame)) {
        // An open event only proves that a TCP handshake happened. A ping
        // proves the stream stayed usable, so only now forgive prior flaps.
        retryAttempt = 0;
        // Older servers count withheld screens in hello. A ping follows all replay writes without moving the cursor.
        if (Number.isFinite(replayedThrough)) finishReplay();
        return;
      }

      if (frame.kind === "hello") {
        markColdOpen("hello");
        wakePending = false;
        if (platform.isVisible()) wasHidden = false;
        replayedThrough = frame.resumed ? cursorSeq(frame.cursor) : NaN;
        // `resumed:true` is followed by replay frames. Advancing to hello's
        // newest cursor here would skip any replay frame not yet delivered if
        // this socket died mid-replay. A failed resume has no replay, but its
        // cursor is safe only after the consumer's replacement snapshot loads.
        if (frame.resumed === false) {
          if (isPrimary) for (const sub of sharedSubs) sub.refresh(false);
          const generation = ++snapshotGeneration;
          pendingSnapshot = {
            generation,
            source: current,
            boundaryCursor: frame.cursor || null,
            newestFrameCursor: null,
          };
          void (async () => {
            let loaded: boolean | string = false;
            try {
              loaded = await handlers.onSnapshotRequired(frame.cursor);
            } catch {
              loaded = false;
            }
            const pending = pendingSnapshot;
            if (
              stopped ||
              source !== current ||
              !pending ||
              pending.generation !== generation
            ) {
              return;
            }
            if (!loaded) {
              pendingSnapshot = null;
              connectionLost(current);
              return;
            }
            if (loaded !== true) {
              cursor = loaded;
              closeSource();
              connect();
              return;
            }
            // The consumer resolved only after applying every frame it held
            // behind the snapshot. Commit the newest delivered cursor, or the
            // hello boundary when no application frame arrived meanwhile.
            cursor = pending.newestFrameCursor ?? pending.boundaryCursor;
            pendingSnapshot = null;
            noteResumeCurrent();
            handlers.onCurrent?.(true);
          })();
        } else {
          noteResumeCurrent();
          if (!frame.cursor || snapshotCoversHello(cursor, frame.cursor)) {
            replayedThrough = NaN;
            handlers.onCurrent?.(true);
          }
        }
      } else if (event.lastEventId) {
        const seq = cursorSeq(event.lastEventId);
        if (seq <= replayedThrough && (replay.length || handlers.batchReplayFrom?.(frame))) {
          replay.push({ ...frame, replayed: true });
          replayCursor = event.lastEventId;
          if (seq === replayedThrough) finishReplay();
          return;
        }
        if (seq > replayedThrough) finishReplay();
        if (pendingSnapshot?.source === current) {
          pendingSnapshot.newestFrameCursor = event.lastEventId;
        } else {
          cursor = event.lastEventId;
        }
      }

      // Hello is transport control, not application state. Consumers rebuild
      // through onSnapshotRequired and receive only numbered application data.
      if (frame.kind === "hello") return;
      const shown = cursorSeq(event.lastEventId) <= replayedThrough ? { ...frame, replayed: true } : frame;
      deliver(shown);
      if (cursorSeq(event.lastEventId) >= replayedThrough) finishReplay();
    };
  };

  const reconnectNow = (reportDisconnect: boolean) => {
    if (stopped || !online()) return;
    clearRetry();
    if (source) {
      closeSource();
      handlers.onMoved?.();
      if (reportDisconnect) reportLost();
    }
    connect();
  };

  const recover = (wake = false) => {
    // Background tabs suspend timers and network delivery. Let visibility or
    // focus perform one recovery on wake instead of churning hidden sockets.
    if (stopped || !online() || !platform.isVisible()) return;
    const stale = shouldReconnectLiveEvents(lastHeardAt, platform.now(), staleMs);
    if (!source || (wake && !wakePending) || stale) {
      // Replay on wake even after a recent ping; coalesce signals until hello.
      wakePending = wake;
      // Failures from before the page went away say nothing about the network now.
      if (wake) retryAttempt = 0;
      // A wake replay of a stream that still pinged is not an outage; reporting
      // one re-renders the app twice before the restored window's first frame.
      reconnectNow(source !== null && stale);
    }
  };
  const onOnline = () => recover(!local || wasHidden);
  // a request from before may hang although the stream has not noticed
  const onOffline = () => {
    if (local) return;
    // An open already in flight cannot restore this link. Its error still reports the outage.
    if (source) source.onopen = null;
    wakePending = false;
    lost = true;
    showReplay();
    handlers.onLost?.();
  };
  const onReturn = () => {
    // a closed link counts as a wake too
    if (wasHidden || !linkOpen) holdReportsForWake();
    recover(wasHidden);
  };
  const onFocus = () => {
    if (platform.isVisible()) onReturn();
  };
  const onVisibilityChange = () => {
    if (platform.isVisible()) onReturn();
    else {
      handlers.onCurrent?.(false);
      wasHidden = true;
      wakePending = false;
      clearWakeQuiet();
    }
  };
  // Android can move from Wi-Fi to mobile data without an "offline", and the old socket then only stays silent.
  let network = platform.network?.type;
  const onNetwork = () => {
    const before = network;
    network = platform.network?.type;
    if (local || network === before) return;
    onOffline();
    recover(true);
  };
  // A back/forward-cache restore keeps the old source object, but its socket
  // was dropped while the page sat in the cache.
  const onPageShow = (event?: { persisted?: boolean }) => {
    if (!event?.persisted) return;
    holdReportsForWake();
    recover(true);
  };

  connect();
  const staleTimer = setInterval(() => recover(), staleCheckMs);
  platform.windowTarget?.addEventListener("online", onOnline);
  platform.windowTarget?.addEventListener("offline", onOffline);
  platform.windowTarget?.addEventListener("focus", onFocus);
  platform.windowTarget?.addEventListener("pageshow", onPageShow);
  platform.documentTarget?.addEventListener("visibilitychange", onVisibilityChange);
  platform.network?.addEventListener("change", onNetwork);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (isPrimary) primaryStreams = Math.max(0, primaryStreams - 1);
    clearInterval(staleTimer);
    clearRetry();
    clearWakeQuiet();
    closeSource();
    platform.windowTarget?.removeEventListener("online", onOnline);
    platform.windowTarget?.removeEventListener("offline", onOffline);
    platform.windowTarget?.removeEventListener("focus", onFocus);
    platform.windowTarget?.removeEventListener("pageshow", onPageShow);
    platform.documentTarget?.removeEventListener("visibilitychange", onVisibilityChange);
    platform.network?.removeEventListener("change", onNetwork);
  };
  // a send that found nobody proves the link is gone before the stream notices
  const lose = () => {
    if (source && linkOpen) connectionLost(source);
  };
  return Object.assign(stop, { reconnect: () => reconnectNow(false), lost: lose });
}
