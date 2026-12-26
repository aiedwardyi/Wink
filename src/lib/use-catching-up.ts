import { useEffect, useState } from "react";

import { afterFirstList } from "@/lib/first-list";
import { api } from "@/state/store";

export const CATCHING_UP_POLL_MS = 2_000;

/** Whether this PC is still pulling what the chat missed; polls only until the server says it caught up. */
export function useCatchingUp(threadId: string | null): boolean {
  const [catchingUp, setCatchingUp] = useState(false);
  useEffect(() => {
    setCatchingUp(false);
    if (!threadId) return;
    let live = true;
    let asking = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (asking) return;
      asking = true;
      clearTimeout(timer);
      afterFirstList(() => api(`/api/catching-up/${encodeURIComponent(threadId)}`))
        .then((body: { catchingUp: boolean | null }) => {
          if (!live || again) return;
          setCatchingUp(body.catchingUp === true);
          if (body.catchingUp !== false) timer = setTimeout(check, CATCHING_UP_POLL_MS);
        })
        .catch(() => {
          if (live && !again) setCatchingUp(false);
        })
        .finally(() => {
          asking = false;
          if (!again || !live) return;
          again = false;
          check();
        });
    };
    const onPile = (event: Event) => {
      // SAFETY: The store dispatches this event with a thread id.
      if ((event as CustomEvent<string>).detail !== threadId) return;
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
  return catchingUp;
}
