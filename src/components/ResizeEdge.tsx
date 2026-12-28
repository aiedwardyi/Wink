import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { PANE_FLOOR, PANE_MIN, paneRoom } from "@/lib/pane-width";
import "./PaneEdge.css";

const STEP = 24;

/** The pane's left edge: drag or arrow keys to resize, double-click for the default. */
export function ResizeEdge({ label, pane, width, onWidth, room: reach, floor }: { label: string; pane: RefObject<HTMLElement | null>; width?: number; onWidth: (px: number | undefined) => void; room?: () => number; floor?: () => number }) {
  const drag = useRef<{ id: number; x0: number; w0: number; min: number; max: number; px: number; frame: number } | null>(null);
  // The unmount cleanup below runs the first render's end, so a cancel reads the width from here.
  const shown = useRef(width);
  shown.current = width;
  const [held, setHeld] = useState(false);
  const room = reach ?? (() => paneRoom(pane.current?.closest<HTMLElement>(".verify-watch-dock")?.clientWidth ?? window.innerWidth));
  const low = () => floor?.() ?? Math.min(PANE_FLOOR, room());
  const write = (px: number | undefined) => {
    if (px === undefined) pane.current?.style.removeProperty("--pane-width");
    else pane.current?.style.setProperty("--pane-width", `${px}px`);
  };
  const end = (commit: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    cancelAnimationFrame(d.frame);
    setHeld(false);
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    delete document.documentElement.dataset.paneDragging;
    if (!commit || d.px === d.w0) return write(shown.current);
    write(d.px);
    onWidth(d.px);
  };
  // The pane shutting mid-drag still hands back the cursor and text selection.
  useEffect(() => () => end(false), []);
  useEffect(() => {
    if (!held) return;
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      end(false);
    };
    const blur = () => end(false);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  });
  return (
    <div
      data-pane-edge
      data-drag={held || undefined}
      onPointerDown={(event) => {
        if (event.button !== 0 || !pane.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const w0 = Math.round(pane.current.getBoundingClientRect().width);
        drag.current = { id: event.pointerId, x0: event.clientX, w0, min: low(), max: room(), px: w0, frame: 0 };
        setHeld(true);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        document.documentElement.dataset.paneDragging = "";
      }}
      onPointerMove={(event) => {
        const d = drag.current;
        if (!d || event.pointerId !== d.id) return;
        d.px = Math.round(Math.max(d.min, Math.min(d.max, d.w0 + d.x0 - event.clientX)));
        d.frame ||= requestAnimationFrame(() => {
          d.frame = 0;
          write(d.px);
        });
      }}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onLostPointerCapture={() => end(true)}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        const step = event.key === "ArrowLeft" ? STEP : event.key === "ArrowRight" ? -STEP : 0;
        if (!step || !pane.current) return;
        event.preventDefault();
        const current = pane.current.getBoundingClientRect().width;
        const px = Math.round(Math.max(low(), Math.min(room(), current + step)));
        if (px === Math.round(current)) return;
        write(px);
        onWidth(px);
      }}
      onDoubleClick={() => {
        write(undefined);
        onWidth(undefined);
      }}
      className="show-pane-edge absolute inset-y-0 -left-[3px] z-10 w-1.5 cursor-col-resize touch-none"
    >
      {/* Focus sits on the grip, so its ring hugs the grip instead of running the pane's full height. */}
      <div role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0} aria-valuenow={width} aria-valuemin={PANE_MIN} className="show-pane-grip" />
    </div>
  );
}
