// Shared hook over the preload's updater bridge. Returns null in the
// browser / when the bridge is absent (dev) - callers render nothing then,
// unless they opt into the remote fallback over /api/update and /api/events.
// onState emits the current state immediately on subscribe, so a component
// mounted after the download finished still sees "downloaded".
import { useCallback, useEffect, useState } from "react";
import { openLiveEvents, type LiveEventsPlatform } from "@/lib/live-events";
import type { UpdaterState } from "@/types/ogb";
import { serverTime } from "../../shared/send-clock";
import { request } from "./api-request";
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
const answersElsewhere = () => fetch("/api/health", { credentials: "omit", cache: "no-store", signal: cutAfter(2_000).signal }).then(() => true, () => false);

/** That PC's clock, over a connection that works: a dead one fails or gives no sign, and only cutting its question makes the browser drop it.
 * A PC that stands still answers nowhere: its connections are good, and the press goes into one before the page needs them all. */
async function clockThere(): Promise<number> {
  const waits = [1_000, 1_000, 2_000, 4_000, 4_000];
  for (let i = 0; i < waits.length; i++) {
    const cut = cutAfter(35_000);
    const wait = after(waits[i]!);
    const answer = fetch("/api/update/now", { cache: "no-store", signal: cut.signal }).then((res) => (res.ok ? res.json().then(({ now }) => Number(now), () => 0) : 0), (error) => (error instanceof TypeError ? true as const : 0));
    const got = await Promise.race([answer, wait]);
    const now = got ?? (await Promise.race([answer, answersElsewhere()]));
    if (now !== true) return now || serverTime();
    cut.abort();
    if (got === true && i + 1 < waits.length) await wait;
  }
  return serverTime();
}

/** `before` is on that PC's clock and ends well ahead of the wait here: a press told as failed never acts later. */
const ask = (action: UpdateAction): Promise<any> => holdReload((async () => {
  const pressed = performance.now();
  const { signal } = cutAfter(action === "check" ? 70_000 : 35_000);
  const before = (await clockThere()) + 25_000 - (performance.now() - pressed);
  return request(`/api/update/${action}`, { method: "POST", body: JSON.stringify({ before }), signal });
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

/** Remote updater state: loaded on every fresh stream, then pushed as update.state frames. */
export function watchRemoteUpdater(
  onState: (s: UpdaterState | null) => void,
  load: () => Promise<UpdaterState | { status: "unavailable" }> = () => request("/api/update/state"),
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
  const [state, setState] = useState<UpdaterState | null>(null);
  useEffect(() => {
    if (window.ogb?.updater) return window.ogb.updater.onState((next) => { trackUpdater(next?.status, next?.version); setState(next); });
    if (remote) return watchRemoteUpdater(setState);
  }, [remote]);
  return window.ogb?.updater || remote ? state : null;
}

const PRESSED = { check: "checking", download: "downloading", install: "installing" } as const;

/** A press on another PC's update row shows as `s` until that PC's state moves on, or ends in `failed`. */
export function useUpdatePress(s: UpdaterState | null) {
  const [press, setPress] = useState<{ action: UpdateAction; answered?: true; failed?: string } | null>(null);
  useEffect(() => setPress(null), [s?.status, s?.version]);
  useEffect(() => setPress((now) => (now?.answered ? null : now)), [s]);
  const run = async (action: UpdateAction) => {
    if (window.ogb?.updater) return window.ogb.updater[action]();
    const mine = { action };
    setPress(mine);
    const end = (next: typeof press) => setPress((now) => (now === mine ? next : now));
    try {
      const { status } = await ask(action);
      if (status === "unavailable" || (action === "install" && status !== "downloaded" && status !== "installing")) throw new ConnectionError();
      end(action === "check" ? null : { action, answered: true });
    } catch (error) {
      end({ action, failed: serverWords(error) });
      throw error;
    }
  };
  const shown: UpdaterState | null = s && press && press.failed === undefined ? { ...s, status: PRESSED[press.action] } : s;
  return { s: shown, failed: press?.failed, run };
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
