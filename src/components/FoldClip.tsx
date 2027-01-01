import { useLayoutEffect, useRef, useState, type HTMLAttributes } from "react";
import { flushSync } from "react-dom";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";

export const FOLD_FADE = "[mask-image:linear-gradient(to_bottom,black_60%,transparent)]";

export function FoldToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" data-fold-toggle className="mt-1 text-[12.5px] text-ink-secondary hover:text-ink" onClick={() => flushSync(onToggle)}>
      {t(expanded ? "chat.showLess" : "chat.showFullMessage")}
    </button>
  );
}

/** Clips its children at 3 lines; the fade and toggle show only when something is cut. */
export function FoldClip({ children, className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    const inner = content.current;
    if (!el || !inner || expanded) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    const watch = new ResizeObserver(measure);
    // the capped box keeps its height when its content grows, so watch the content
    watch.observe(inner);
    return () => watch.disconnect();
  }, [expanded]);
  return (
    <>
      <div ref={ref} data-fold-clip="" className={cn(!expanded && "max-h-[3lh] overflow-hidden", !expanded && cut && FOLD_FADE, className)} {...rest}>
        <div ref={content}>{children}</div>
      </div>
      {(cut || expanded) && <FoldToggle expanded={expanded} onToggle={() => setExpanded(!expanded)} />}
    </>
  );
}
