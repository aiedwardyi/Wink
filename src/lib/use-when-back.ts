import { useEffect, useRef } from "react";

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
