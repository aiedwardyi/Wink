// Shared hook over the preload's updater bridge. Returns null in the
// browser / when the bridge is absent (dev) - callers render nothing then,
// unless they opt into the remote fallback over /api/update and /api/events.
// onState emits the current state immediately on subscribe, so a component
// mounted after the download finished still sees "downloaded".
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { openLiveEvents, type LiveEventsPlatform } from "@/lib/live-events";
import type { UpdaterState } from "@/types/ogb";
import { serverTime } from "../../shared/send-clock";
import { clientId, fetchResponse, once, repeatRead, request, responseBody } from "./api-request";
import { ConnectionError } from "./error-text";
import { holdReload } from "./reload-hold";
import { serverWords } from "./server-error-text";
import { trackUpdater } from "./usage-stats";

export type { UpdaterState };

type UpdateAction = "check" | "download" | "install";
type UpdaterActions = Pick<NonNullable<NonNullable<Window["ogb"]>["updater"]>, UpdateAction>;

const after = (ms: number) => new Promise<undefined>((resolve) => setTimeout(resolve, ms));

function cutAfter(ms: number): AbortController {
  const cut = new AbortController();
  setTimeout(() => cut.abort(), ms);
  return cut;
}

/** Without the cookie the browser takes another connection, so that PC answers here even when the page's own are dead. */
const answersElsewhere = () => fetch("/api/health", { credentials: "omit", cache: "no-store", signal: cutAfter(2_000).signal }).then(() => true, (error) => error instanceof TypeError);

let updatePass: string | null = null;

/** That PC's clock, over a connection that works: a dead one fails or gives no sign, and only cutting its question makes the browser drop it.
 * A PC that stands still answers nowhere: its connections are good, and the press goes into one before the page needs them all. */
async function clockThere(): Promise<{ now: number; reached: boolean; omit: boolean }> {
  const waits = [1_000, 1_000, 2_000, 4_000, 4_000];
  let omit = false;
  for (let i = 0; i < waits.length; i++) {
    const cut = cutAfter(35_000);
    const wait = after(waits[i]!);
    const pass = omit ? updatePass : null;
    const init: RequestInit = pass
      ? { credentials: "omit", cache: "no-store", headers: { "x-update-pass": pass }, signal: cut.signal }
      : { cache: "no-store", signal: cut.signal };
    const answer = fetch("/api/update/now", init).then(
      (res) => {
        if (res.status === 401 && pass) { updatePass = null; omit = false; return true as const; }
        if (res.ok) return res.json().then(({ now }) => {
          const n = Number(now);
          return { now: Number.isFinite(n) && n > 0 ? n : 0, reached: Number.isFinite(n) && n > 0, omit: Boolean(pass) };
        }, () => ({ now: 0, reached: false, omit: false }));
        if (res.status === 502 || res.status === 503 || res.status === 504) return true as const;
        return { now: 0, reached: res.status === 404, omit: Boolean(pass) };
      },
      (error) => (error instanceof TypeError ? true as const : { now: 0, reached: false, omit: false }),
    );
    const got = await Promise.race([answer, wait]);
    const now = got ?? (await Promise.race([answer, answersElsewhere()]));
    if (now !== true) return now ? { now: now.now || serverTime(), reached: now.reached, omit: now.omit } : { now: serverTime(), reached: false, omit: false };
    cut.abort();
    // On HTTP/2 a dead cookie socket stays pooled for ~20 s; switch to the pass on a fresh uncredentialed socket.
    if (got === undefined && updatePass) omit = true;
    if (got === true && i + 1 < waits.length) await wait;
  }
  return { now: serverTime(), reached: false, omit: false };
}

type UpdateFrom = { status?: UpdaterState["status"]; version?: string; appVersion?: string };

async function probeUpdateState(): Promise<UpdaterState | null> {
  try {
    const res = await fetch("/api/update/state", { cache: "no-store", signal: cutAfter(2_000).signal });
    const state = res.ok ? ((await res.json()) as UpdaterState | { status: "unavailable" }) : null;
    return state?.status === "unavailable" ? null : state;
  } catch {
    return null;
  }
}

const stillDownloaded = (s: UpdaterState, from?: UpdateFrom) =>
  s.status === "downloaded" && (!from || (s.version === from.version && s.appVersion === from.appVersion));

/** `before` is on that PC's clock and ends well ahead of the wait here: a press told as failed never acts later. */
const ask = (action: UpdateAction, from?: UpdateFrom): Promise<any> => holdReload((async () => {
  const pressed = performance.now();
  const wall = Date.now();
  const totalWait = action === "check" ? 70_000 : 35_000;
  const clock = await clockThere();
  // Wall time catches sleep pauses where performance.now() stood still.
  const elapsed = Math.max(performance.now() - pressed, Date.now() - wall);
  const left = Math.max(0, totalWait - elapsed);
  const fast = action !== "check" && clock.reached;
  const postWait = fast ? Math.min(left, 9_000) : left;
  const deadlineMs = fast ? Math.max(0, postWait - 2_000) : (action === "check" ? 60_000 : 25_000) - elapsed;
  const before = clock.now + deadlineMs;
  const cut = cutAfter(postWait);
  const postSent = performance.now();
  const pass = clock.omit ? updatePass : null;
  const postInit: RequestInit = pass
    ? { method: "POST", credentials: "omit", headers: { "content-type": "application/json", "x-wink-client": clientId(), "x-update-pass": pass }, body: JSON.stringify({ before }), signal: cut.signal }
    : { method: "POST", body: JSON.stringify({ before }), signal: cut.signal };
  try {
    return await request(`/api/update/${action}`, postInit);
  } catch (error) {
    // A drop or silence right after reaching a live PC may mean it just quit; verify once the deadline passes.
    if (action === "install" && clock.reached && (cut.signal.aborted || error instanceof ConnectionError)) return { status: "installing", unconfirmedUntil: postSent + Math.max(0, deadlineMs) + 1_000 };
    if (!cut.signal.aborted) throw error;
    const state = action === "install" ? await probeUpdateState() : null;
    if (state && !stillDownloaded(state, from)) return state;
    throw new ConnectionError();
  }
})());

/** The preload bridge on desktop; the server proxy to the desktop updater elsewhere. */
export function updaterActions(): UpdaterActions {
  return (
    window.ogb?.updater ?? {
      check: () => ask("check"),
      download: () => ask("download"),
      install: () => ask("install"),
    }
  );
}

async function loadRemoteUpdateState(): Promise<UpdaterState | { status: "unavailable" }> {
  return repeatRead(undefined, async (init) => {
    const res = await fetchResponse("/api/update/state", init);
    const pass = res.headers?.get?.("x-update-pass");
    if (pass) updatePass = pass;
    const body = await responseBody(res);
    init?.signal?.throwIfAborted();
    if (!res.ok) throw new ConnectionError();
    return body;
  }, "/api/update/state");
}

/** Remote updater state: loaded on every fresh stream, then pushed as update.state frames. */
export function watchRemoteUpdater(
  onState: (s: UpdaterState | null) => void,
  load: () => Promise<UpdaterState | { status: "unavailable" }> = loadRemoteUpdateState,
  platform?: Partial<LiveEventsPlatform>,
): () => void {
  let alive = true;
  let pushed = 0;
  let loads = 0;
  const refresh = async () => {
    const seen = pushed;
    const generation = ++loads;
    try {
      const s = await load();
      // a pushed frame or a later load that landed meanwhile is newer than it
      if (alive && generation === loads && pushed === seen) onState(s.status === "unavailable" ? null : s);
      return true;
    } catch {
      // the desktop may be mid-restart; keep the last state and retry the stream
      return false;
    }
  };
  const stop = openLiveEvents(
    {
      screens: false,
      share: !platform,
      onSnapshotRequired: refresh,
      onFrame: (frame) => {
        if (frame.kind !== "update.state") return;
        pushed += 1;
        onState((frame as { state?: UpdaterState }).state ?? null);
      },
    },
    platform,
  );
  return () => {
    alive = false;
    stop();
  };
}

export function useUpdaterState(remote = false): UpdaterState | null {
  const [state, setState] = useState<UpdaterState | null>(() => (remote && activePress ? latestRemote : null));
  useEffect(() => {
    if (window.ogb?.updater) return window.ogb.updater.onState((next) => { trackUpdater(next?.status, next?.version); setState(next); });
    if (remote) return watchRemoteUpdater((next) => {
      latestRemote = next;
      // Noted here, as two frames in one render would hide the first.
      if (activePress && next?.status === PRESSED[activePress.action]) activePress.seen = true;
      setState(next);
    });
  }, [remote]);
  return window.ogb?.updater || remote ? state : null;
}

const PRESSED = { check: "checking", download: "downloading", install: "installing" } as const;
/** The longest update measured took 140 s. */
const GONE_MS = 5 * 60_000;

type UpdatePress = {
  action: UpdateAction;
  fromStatus?: UpdaterState["status"];
  fromVersion?: string;
  fromAppVersion?: string;
  pending?: Promise<any>;
  answered?: true;
  /** That PC said it is at it, so any other state ends the press. */
  seen?: boolean;
  since?: number;
  unconfirmedUntil?: number;
  returned?: UpdaterState;
  failed?: string;
  untaken?: boolean;
  settledAt?: UpdaterState | null;
};

let activePress: UpdatePress | null = null;
let latestRemote: UpdaterState | null = null;
const pressListeners = new Set<() => void>();
const setActivePress = (next: UpdatePress | null) => {
  activePress = next;
  pressListeners.forEach((listener) => listener());
};
const subscribePress = (listener: () => void) => {
  pressListeners.add(listener);
  return () => { pressListeners.delete(listener); };
};

/** A press on another PC's update row survives closing Settings and reconnects until that PC's state moves on, or ends in failure. */
export function useUpdatePress(s: UpdaterState | null) {
  const press = useSyncExternalStore(subscribePress, () => activePress, () => null);
  useEffect(() => {
    const now = activePress;
    if (!now || now.pending || !s) return;
    if (now.answered) {
      if (s.status === PRESSED[now.action]) return;
      if (now.seen ? s !== now.settledAt : s.status !== now.fromStatus || s.version !== now.fromVersion || s.appVersion !== now.fromAppVersion) {
        setActivePress(null);
      }
      return;
    }
    if (s === now.settledAt || s.status === PRESSED[now.action]) return;
    // The stream brings the state that ended the press once more.
    setActivePress(now.untaken && s.status === now.fromStatus && s.appVersion === now.fromAppVersion ? { ...now, untaken: undefined, settledAt: s } : null);
  }, [s]);
  const busy = press ? press.answered && press.action : (["check", "download", "install"] as const).find((each) => PRESSED[each] === s?.status);
  // A PC that is gone sends nothing, so this asks it.
  useEffect(() => {
    if (window.ogb?.updater || !busy) return;
    const mine = press;
    const ends = (mine?.since ?? performance.now()) + GONE_MS;
    let alive = true;
    let missed = 0;
    const settle = (how: Pick<UpdatePress, "failed" | "returned" | "untaken">) => setActivePress({ action: busy, fromStatus: mine?.fromStatus, fromVersion: mine?.fromVersion, fromAppVersion: mine?.fromAppVersion, ...how, settledAt: latestRemote });
    const look = async () => {
      const state = await probeUpdateState();
      if (!alive || activePress !== mine) return;
      if (state?.status === PRESSED[busy] && mine) mine.seen = true;
      const untaken = state !== null && mine?.unconfirmedUntil !== undefined && !mine.seen && stillDownloaded(state, { version: mine.fromVersion, appVersion: mine.fromAppVersion });
      // The first question after a phone slept may find its line still down.
      if (untaken || (!state && performance.now() >= ends && missed++)) settle({ failed: new ConnectionError().message, untaken });
      else if (state && state.status !== PRESSED[busy]) settle({ returned: state });
      else timer = setTimeout(look, 5_000);
    };
    let timer = setTimeout(look, Math.max(0, (mine?.unconfirmedUntil ?? ends) - performance.now()));
    return () => { alive = false; clearTimeout(timer); };
  }, [press, s, busy]);
  const run = async (action: UpdateAction) => {
    if (window.ogb?.updater) return once(`update:desktop:${action}`, () => Promise.resolve(window.ogb!.updater![action]()));
    if (activePress?.pending) return activePress.pending;
    if (activePress?.answered && activePress.action === action) return;
    const fromStatus = s?.status;
    const fromVersion = s?.version;
    const fromAppVersion = s?.appVersion;
    const pending = ask(action, { status: fromStatus, version: fromVersion, appVersion: fromAppVersion });
    const mine: UpdatePress = { action, fromStatus, fromVersion, fromAppVersion, pending };
    setActivePress(mine);
    try {
      const reply = (await pending) as (UpdaterState & { unconfirmedUntil?: number }) | { status: "unavailable" };
      const status = reply?.status;
      const restarted = action === "install" && status !== "unavailable" && Boolean(reply.appVersion && reply.appVersion !== fromAppVersion);
      if (status === "unavailable" || (action === "install" && status !== "downloaded" && status !== "installing" && !restarted)
        || (action === "download" && status !== "available" && status !== "downloading" && status !== "downloaded" && status !== "error")) {
        throw new ConnectionError();
      }
      if (activePress !== mine) return reply;
      if (status === "error") {
        setActivePress({ action, fromStatus, fromVersion, fromAppVersion, returned: reply as UpdaterState, settledAt: latestRemote });
        if (action === "check") throw new Error((reply as UpdaterState).message || "error");
        return reply;
      }
      if (action === "check" || (action === "download" && status === "downloaded") || restarted) {
        setActivePress(status !== PRESSED[action] ? { action, fromStatus, fromVersion, fromAppVersion, returned: reply as UpdaterState, settledAt: latestRemote } : null);
      } else {
        const { unconfirmedUntil } = reply as { unconfirmedUntil?: number };
        const back = mine.seen && latestRemote && latestRemote.status !== PRESSED[action];
        const seen = mine.seen || (status === PRESSED[action] && unconfirmedUntil === undefined);
        setActivePress(back ? null : { action, fromStatus, fromVersion, fromAppVersion, answered: true, seen, since: performance.now(), unconfirmedUntil, settledAt: latestRemote });
      }
      return reply;
    } catch (error) {
      if (activePress === mine) setActivePress({ action, fromStatus, fromVersion, fromAppVersion, failed: serverWords(error), settledAt: latestRemote });
      throw error;
    }
  };
  let shown: UpdaterState | null = s;
  if (s && press) {
    if (press.pending || press.answered) shown = { ...s, status: PRESSED[press.action] };
    else if (press.returned) shown = { ...s, ...press.returned };
    else if (press.failed !== undefined && s.status === PRESSED[press.action]) {
      shown = { ...s, status: press.fromStatus && press.fromStatus !== PRESSED[press.action] ? press.fromStatus : "error" };
    }
  }
  return { s: shown, failed: press?.failed, action: press?.action, run };
}

/** How long a finished manual check stays acknowledged. */
const ACK_MS = 3000;

/** Runs a manual check and reports when it finished with nothing to install.
 * The window opens when the RESULT lands, not on the click — timing it from
 * the click meant a check slower than the window finished silently. */
export function useManualCheck(status: UpdaterState["status"]) {
  const [ackAt, setAckAt] = useState(0);
  const check = useCallback((run: () => Promise<unknown> = updaterActions().check) => {
    setAckAt(0);
    void run()
      .then(() => setAckAt(Date.now()))
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (!ackAt) return;
    const timer = setTimeout(() => setAckAt(0), ACK_MS);
    return () => clearTimeout(timer);
  }, [ackAt]);
  // a check that found something shows that instead — this is the empty result
  return { acknowledged: ackAt > 0 && status === "idle", check };
}
