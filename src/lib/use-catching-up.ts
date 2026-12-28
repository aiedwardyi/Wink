import { useContext, useEffect, useState } from "react";

import { afterFirstList } from "@/lib/first-list";
import { api, CatchingUpContext } from "@/state/store";

export const CATCHING_UP_POLL_MS = 2_000;

/** Whether this PC is still pulling what the chat missed; polls only until the server says it caught up. */
export function useCatchingUp(threadId: string | null): boolean {
  const replaying = useContext(CatchingUpContext);
  const [catchingUp, setCatchingUp] = useState(replaying);
  useEffect(() => {
    setCatchingUp(replaying);
    if (!threadId) return;
    let live = true;
    let asking = false;
    let again = false;
    let polling = replaying;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (asking) return;
      asking = true;
      clearTimeout(timer);
      afterFirstList(() => api(`/api/catching-up/${encodeURIComponent(threadId)}`))
        .then((body: { catchingUp: boolean | null; driveState?: string }) => {
          if (!live || again) return;
          polling = body.catchingUp !== false;
          setCatchingUp(body.catchingUp === true || (body.catchingUp === null && body.driveState === "syncing"));
        })
        .catch(() => {})
        .finally(() => {
          asking = false;
          if (!live) return;
          if (again) {
            again = false;
            check();
          } else if (polling) timer = setTimeout(check, CATCHING_UP_POLL_MS);
        });
    };
    const onPile = (event: Event) => {
      // SAFETY: The store dispatches this event with a thread id.
      if ((event as CustomEvent<string>).detail !== threadId) return;
      polling = true;
      setCatchingUp(true);
      again = asking;
      check();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    check();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("orbit:catching-up", onPile);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("orbit:catching-up", onPile);
    };
  }, [threadId]);
  return Boolean(threadId && (replaying || catchingUp));
}
