import { useEffect, useRef } from "react";

const open: object[] = [];

/** Closes on a tap beside it and on Escape, which closes one thing, the newest. A dialog takes its own Escape. */
export function useDismiss(on: boolean, inside: (at: Node) => unknown, close: (escape: boolean) => void): void {
  const now = useRef({ inside, close });
  now.current = { inside, close };
  useEffect(() => {
    if (!on) return;
    const me = {};
    open.push(me);
    const away = (event: PointerEvent) => now.current.inside(event.target as Node) || now.current.close(false);
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || open.at(-1) !== me || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      now.current.close(true);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      open.splice(open.indexOf(me), 1);
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [on]);
}
