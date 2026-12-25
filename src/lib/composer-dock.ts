import { useLayoutEffect, useState, type RefObject } from "react";

/** Same as Tailwind `gap-3` on the transcript stack. The last bubble sits
 * this far above the composer when the pane is scrolled to the end. */
export const TRANSCRIPT_GAP = "0.75rem";

const FALLBACK_COMPOSER_PX = 96;

export function transcriptEndPad(composerHeightPx: number): string {
  const height = Number.isFinite(composerHeightPx)
    ? Math.max(0, Math.ceil(composerHeightPx))
    : FALLBACK_COMPOSER_PX;
  return `calc(${height}px + ${TRANSCRIPT_GAP})`;
}

/** Pad the transcript so rest-at-bottom leaves one inter-bubble gap of
 * black above the docked composer. Tracks composer resizes (multiline,
 * queued chip, approval takeover). */
export function useComposerDockPad(ref: RefObject<HTMLElement | null>) {
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => setHeight(el.getBoundingClientRect().height);
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  const measured = height > 0 ? height : FALLBACK_COMPOSER_PX;
  return { pad: transcriptEndPad(measured), height: measured };
}

type Sized = { style: { height: string } };

/** Holds the frame while the textarea collapses to measure - a transient
 * dock shrink clamps the transcript's scrollTop off the bottom. */
export function fitComposerHeight(
  el: Sized & { scrollHeight: number; parentElement: (Sized & { getBoundingClientRect(): { height: number } }) | null },
  line: number,
) {
  const frame = el.parentElement;
  const held = frame?.style.height ?? "";
  if (frame) frame.style.height = `${frame.getBoundingClientRect().height}px`;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, line * 6)}px`;
  if (frame) frame.style.height = held;
}

function showCaret(el: HTMLTextAreaElement) {
  const probe = el.cloneNode() as HTMLTextAreaElement;
  probe.value = el.value.slice(0, el.selectionEnd);
  probe.style.cssText = `position:absolute;visibility:hidden;width:${el.offsetWidth}px;height:0;min-height:0`;
  el.after(probe);
  const foot = probe.scrollHeight;
  probe.remove();
  el.scrollTop = Math.min(Math.max(el.scrollTop, foot - el.clientHeight), foot - (parseFloat(getComputedStyle(el).lineHeight) || 24));
}

/** While the box is written in, keeps the caret's line in sight when a question or a keyboard makes the box shorter. */
export function followCaret(el: HTMLTextAreaElement) {
  let height = 0;
  let watch: ResizeObserver | undefined;
  const stop = () => watch?.disconnect();
  const start = () => {
    if (typeof ResizeObserver === "undefined") return;
    stop();
    height = el.clientHeight;
    watch = new ResizeObserver(() => {
      if (el.clientHeight < height) showCaret(el);
      height = el.clientHeight;
    });
    watch.observe(el);
  };
  if (document.activeElement === el) start();
  el.addEventListener("focus", start);
  el.addEventListener("blur", stop);
  return () => {
    stop();
    el.removeEventListener("focus", start);
    el.removeEventListener("blur", stop);
  };
}
