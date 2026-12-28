import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { cancelListPress } from "./list-press";

declare global {
  interface WindowEventMap {
    "orbit:back-layer": CustomEvent<{ key: string; close?: () => void }>;
  }
}

export function useBackLayer(open: boolean, close: () => void) {
  useLayoutEffect(() => open ? cancelListPress : undefined, [open]);
  const id = useId();
  const key = `popup:${id}`;
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });
  useEffect(() => {
    if (!open || window.ogb) return;
    window.dispatchEvent(new CustomEvent("orbit:back-layer", { detail: { key, close: () => closeRef.current() } }));
    return () => {
      window.dispatchEvent(new CustomEvent("orbit:back-layer", { detail: { key } }));
    };
  }, [key, open]);
}
