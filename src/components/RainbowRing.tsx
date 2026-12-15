import { useLayoutEffect, useRef } from "react";

let appearanceKey = "";
const insets = new Map<string, string>();

function frameInset(frame: HTMLElement) {
  const { skin, shape } = document.documentElement.dataset;
  const key = `${skin}/${shape}/${window.devicePixelRatio}`;
  if (key !== appearanceKey) {
    insets.clear();
    appearanceKey = key;
  }
  const kind = frame.ownerDocument !== document ? "page" : frame.hasAttribute("data-orbit-composer-frame") ? "composer"
    : frame.hasAttribute("data-segmented-thumb") ? "thumb" : undefined;
  const cached = kind && insets.get(kind);
  if (cached) return cached;
  const s = getComputedStyle(frame);
  const inset = `-${s.borderTopWidth} -${s.borderRightWidth} -${s.borderBottomWidth} -${s.borderLeftWidth}`;
  if (kind) insets.set(kind, inset);
  return inset;
}

// An absolute child sits on the frame's padding box; the inset reaches out over each skin's border.
export function RainbowRing({ theme }: { theme: boolean }) {
  const ring = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ring.current;
    const frame = el?.parentElement;
    if (!el || !frame) return;
    const fit = () => { el.style.inset = frameInset(frame); };
    fit();
    const appearance = new MutationObserver(fit);
    appearance.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin", "data-shape"] });
    return () => appearance.disconnect();
  }, []);
  return (
    <span ref={ring} aria-hidden data-orbit-rainbow={theme ? "theme" : ""}>
      <span />
    </span>
  );
}
