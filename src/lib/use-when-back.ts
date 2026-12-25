import { useEffect, useEffectEvent, useRef } from "react";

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
