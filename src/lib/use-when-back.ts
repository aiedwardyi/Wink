import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

const owed = new Set<() => void>();
let backs = 0;
let pageIn = false;

/** The store tells here when the PC went away, and when it answers again with its first page drawn. */
export function notePageIn(now: boolean) {
  pageIn = now;
  if (!now) return;
  backs++;
  const due = [...owed];
  owed.clear();
  for (const again of due) again();
}

/** Call the result as a request starts, and what that returns once it failed: `again` then runs one time when
 * the PC is back with its first page in, at once if it came back while the request was out. A page that `landed`
 * before that first page counts too, as the first page can replace it. Only the newest request counts. */
export function useAskAgain(again: () => void) {
  const latest = useRef<(() => void) | null>(again);
  useLayoutEffect(() => {
    latest.current = again;
    return () => { latest.current = null; };
  });
  const run = useCallback(() => latest.current?.(), []);
  const newest = useRef(0);
  return useCallback(() => {
    const asked = backs;
    const request = ++newest.current;
    owed.delete(run);
    return (landed = false) => {
      if (request !== newest.current || (landed && pageIn)) return;
      if (pageIn && asked !== backs) run();
      else owed.add(run);
    };
  }, [run]);
}

/** The same for a request an effect sends: the effect depends on `turn` and so runs again. */
export function useAskAgainTurn() {
  const [turn, setTurn] = useState(0);
  return [turn, useAskAgain(() => setTurn((count) => count + 1))] as const;
}

/** Runs `again` each time the PC being viewed answers again after it was away. */
export function useWhenBack(connected: boolean, again: () => void) {
  const was = useRef(connected);
  const latest = useRef(again);
  latest.current = again;
  useEffect(() => {
    if (connected && !was.current) latest.current();
    was.current = connected;
  }, [connected]);
}

/** The same, and each time the person comes back to the window; only while `open`. */
export function useWhenHere(connected: boolean, open: boolean, again: () => void) {
  const ask = useEffectEvent(() => { if (open && document.visibilityState === "visible") again(); });
  useWhenBack(connected, () => { if (open) again(); });
  useEffect(() => {
    const back = () => ask();
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);
}
