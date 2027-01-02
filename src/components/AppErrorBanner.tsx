import { AlertTriangle, Check } from "lucide-react";
import { useCallback, useLayoutEffect, useRef } from "react";

import { useStore } from "@/state/store";

import { ErrorDetails } from "./ErrorDetails";

export function AppErrorBanner() {
  const { state, dispatch } = useStore(["error", "errorNonce", "errorRaw", "notice"]);
  const holding = useRef({ over: false, open: false });
  const hold = useCallback(() => dispatch({ type: "holdError", held: holding.current.over || holding.current.open }), [dispatch]);
  useLayoutEffect(() => {
    if (!holding.current.open) return;
    holding.current.open = false;
    hold();
  }, [state.errorNonce, hold]);
  // <details> toggle does not bubble, so the banner listens in the capture phase.
  const watch = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const toggled = () => {
      holding.current.open = node.querySelector("details")?.open === true;
      hold();
    };
    node.addEventListener("toggle", toggled, true);
    return () => {
      node.removeEventListener("toggle", toggled, true);
      if (!holding.current.over && !holding.current.open) return;
      holding.current = { over: false, open: false };
      hold();
    };
  }, [hold]);
  const point = (over: boolean) => {
    holding.current.over = over;
    hold();
  };
  const text = state.error ?? state.notice?.text;
  if (!text) return null;
  return (
    <div className="w-full px-5">
      <div
        ref={watch}
        onPointerEnter={() => point(true)}
        onPointerLeave={() => point(false)}
        className="mb-2 flex items-start gap-2 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink"
      >
        {state.error ? <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" /> : <Check size={15} className="mt-0.5 shrink-0 text-success" />}
        <div className="min-w-0 break-words">
          {text}
          {state.error && <ErrorDetails key={state.errorNonce} raw={state.errorRaw} />}
        </div>
      </div>
    </div>
  );
}
