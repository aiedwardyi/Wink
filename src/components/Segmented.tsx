import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

/** Whether a sideways row has more past its start and past its end. */
export const scrollEnds = (el: HTMLElement): readonly [boolean, boolean] => [el.scrollLeft > 1, el.scrollWidth - el.clientWidth - el.scrollLeft > 1];

export function edgeFade(el: HTMLElement, fade = 24): string | undefined {
  const [start, end] = scrollEnds(el);
  if (!start && !end) return undefined;
  return `linear-gradient(to right, ${start ? "transparent" : "black"}, black ${fade}px, black calc(100% - ${fade}px), ${end ? "transparent" : "black"})`;
}

export interface SegmentedProps<T extends string> {
  label: string;
  value: T;
  options: Array<{ id: T; label: string }>;
  onChange: (id: T) => void;
  disabled?: (id: T) => boolean;
  title?: string;
  peek?: boolean;
  ring?: ReactNode;
}

export function Segmented<T extends string>({ label, value, options, onChange, disabled, title, peek, ring }: SegmentedProps<T>) {
  const ref = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
  const [mask, setMask] = useState<string | undefined>();
  const [peekWidth, setPeekWidth] = useState<number>();
  const wide = Boolean(ring);
  useLayoutEffect(() => {
    const group = ref.current;
    if (!group) return;
    const place = () => {
      const on = group.querySelector<HTMLElement>('[aria-checked="true"]');
      let width: number | undefined;
      const available = group.parentElement?.clientWidth ?? group.clientWidth;
      if (peek && window.matchMedia("(max-width: 767px)").matches && group.scrollWidth > available) {
        width = available;
        const buttons = [...group.querySelectorAll("button")];
        const edge = buttons.findIndex((button) => button.offsetLeft + button.offsetWidth >= available - 3);
        const button = buttons[edge];
        if (button) {
          const visible = available - button.offsetLeft;
          if (visible < 24 || button.offsetWidth - visible < 12) {
            const cut = visible < 24 ? buttons[edge - 1] : button;
            if (cut) width = cut.offsetLeft + Math.min(32, cut.offsetWidth / 2);
          }
        }
      }
      setPeekWidth(width);
      if (peek && on && group.scrollWidth > (width ?? group.clientWidth)) {
        const right = on.offsetLeft + on.offsetWidth + 3 - (width ?? group.clientWidth);
        group.scrollLeft = Math.max(0, Math.min(on.offsetLeft - 3, Math.max(group.scrollLeft, right)));
      }
      if (on && wide) {
        // Whole-px offsets leave a strip of bar beside the ring; rects carry the modal's pop-in scale.
        const box = group.getBoundingClientRect();
        const pick = on.getBoundingClientRect();
        const scale = box.width / Number.parseFloat(getComputedStyle(group).width) || 1;
        setThumb({ x: (pick.left - box.left) / scale + group.scrollLeft - 3, w: pick.width / scale + 6 });
      } else setThumb(on ? { x: on.offsetLeft, w: on.offsetWidth } : null);
      setMask(edgeFade(group));
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(group);
    if (peek && group.parentElement) observer.observe(group.parentElement);
    for (const button of group.querySelectorAll("button")) observer.observe(button);
    return () => observer.disconnect();
  }, [value, options.length, peek, wide]);
  return (
    <div
      ref={ref}
      role="radiogroup"
      aria-label={label}
      title={title}
      onScroll={(e) => setMask(edgeFade(e.currentTarget))}
      className="relative flex w-fit min-w-0 max-w-full shrink-0 gap-0.5 overflow-x-auto rounded-lg bg-inset p-[3px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      style={{ maxWidth: peekWidth, maskImage: peekWidth ? undefined : mask, WebkitMaskImage: peekWidth ? undefined : mask }}
    >
      {thumb && (
        <span
          aria-hidden
          data-segmented-thumb
          className={cn("pointer-events-none absolute left-0 bg-raised shadow-sm transition-[transform,width,top,bottom,border-radius]", ring ? "inset-y-0 rounded-lg border border-transparent" : "inset-y-[3px] rounded-[max(0px,calc(var(--radius-lg)_-_3px))] ring-1 ring-hairline/60")}
          style={{ width: thumb.w, transform: `translateX(${thumb.x}px)` }}
        >
          {ring}
        </span>
      )}
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          role="radio"
          aria-checked={value === option.id}
          disabled={disabled?.(option.id) ?? false}
          onClick={() => onChange(option.id)}
          className={cn(
            "relative shrink-0 whitespace-nowrap rounded-[max(0px,calc(var(--radius-lg)_-_3px))] px-2 py-1 text-[12.5px] font-medium focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus disabled:opacity-40",
            value === option.id ? "text-ink" : "text-ink-secondary enabled:hover:text-ink",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function SegmentedRow<T extends string>({ hint, ...props }: SegmentedProps<T> & { hint?: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 [&>[role=radiogroup]]:ml-auto">
      <div className={cn("flex-1 break-keep", hint ? "min-w-[min(100%,12rem)]" : "min-w-min")}>
        <div className="text-[14px] font-medium text-ink">{props.label}</div>
        {hint && <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{hint}</div>}
      </div>
      <Segmented {...props} />
    </div>
  );
}
