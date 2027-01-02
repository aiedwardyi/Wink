import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { PAD, monthAt, type GridLayout } from "@/lib/media-grid";

const BUBBLE_MS = 600;
// the shortest thumb a fingertip can catch
const GRAB = 44;

/** Stands in for the hidden scrollbar: a drag shows the month it is passing in a bubble beside it. */
export function MediaScrollThumb({ scroller, layout, viewport }: { scroller: RefObject<HTMLDivElement | null>; layout: GridLayout; viewport: number }) {
  const thumb = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; top: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [label, setLabel] = useState("");
  const [shown, setShown] = useState(false);
  const content = layout.height + PAD * 2;
  const size = viewport > 0 && content > viewport ? Math.max(GRAB, viewport * viewport / content) : 0;
  const track = viewport - size;
  const range = content - viewport;

  // follows every scroll frame without a render
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !size) return;
    const place = () => {
      const top = track * Math.min(1, el.scrollTop / range);
      thumb.current!.style.transform = `translateY(${top}px)`;
      bubble.current!.style.transform = `translateY(${top + size / 2}px)`;
    };
    place();
    el.addEventListener("scroll", place, { passive: true });
    return () => el.removeEventListener("scroll", place);
  }, [scroller, size, track, range]);

  useEffect(() => () => clearTimeout(timer.current), []);

  if (!size) return null;
  const name = (y: number) => setLabel(monthAt(layout, y - PAD)?.label ?? "");
  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = scroller.current!;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { y: event.clientY, top: track * Math.min(1, el.scrollTop / range) };
    clearTimeout(timer.current);
    name(el.scrollTop);
    setShown(true);
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const y = Math.max(0, Math.min(track, drag.current.top + event.clientY - drag.current.y)) / track * range;
    scroller.current!.scrollTop = y;
    name(y);
  };
  const up = () => {
    if (!drag.current) return;
    drag.current = null;
    timer.current = setTimeout(() => setShown(false), BUBBLE_MS);
  };
  return (
    <>
      <div className="show-media-rail" aria-hidden="true">
        <div ref={thumb} data-media-thumb data-no-swipe className="show-media-thumb" style={{ height: size }}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
      </div>
      <div ref={bubble} data-media-bubble data-shown={shown || undefined} className="show-media-bubble" aria-hidden="true">{label}</div>
    </>
  );
}
