import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { dismissStar, watchStarPrompt } from "@/lib/star-prompt";
import { StarLink } from "./OnboardingFinish";

export function StarPrompt() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const footer = useRef<HTMLElement>(null);
  const dismiss = () => {
    dismissStar();
    setOpen(false);
  };
  useEffect(() => watchStarPrompt(setOpen), []);
  useLayoutEffect(() => {
    const bar = footer.current;
    const log = bar?.parentElement?.querySelector<HTMLElement>("[data-orbit-transcript]");
    // Keep the last reply visible only if the chat was at the bottom before the footer appeared.
    if (bar && log && log.scrollHeight - log.scrollTop - log.clientHeight <= bar.offsetHeight + 1) {
      log.scrollTop = log.scrollHeight;
    }
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);
  if (!open) return null;
  return <aside ref={footer} className="flex shrink-0 items-center justify-center border-t border-hairline/50 px-6 py-1.5">
    <StarLink onOpen={dismiss} />
    <button type="button" aria-label={t("chat.dismiss")} onClick={dismiss}
      className="rounded-xl p-2 text-ink-secondary hover:bg-control hover:text-ink"><X size={15} /></button>
  </aside>;
}
