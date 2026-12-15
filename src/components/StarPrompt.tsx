import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { dismissStar, watchStarPrompt } from "@/lib/star-prompt";
import { StarLink } from "./OnboardingFinish";

export function StarPrompt() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const dismiss = () => {
    dismissStar();
    setOpen(false);
  };
  useEffect(() => watchStarPrompt(setOpen), []);
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);
  if (!open) return null;
  return <aside className="absolute right-4 top-16 z-20 flex items-center rounded-2xl border border-hairline bg-card p-1 shadow-lg">
    <StarLink onOpen={dismiss} />
    <button type="button" aria-label={t("chat.dismiss")} onClick={dismiss}
      className="rounded-xl p-2 text-ink-secondary hover:bg-control hover:text-ink"><X size={15} /></button>
  </aside>;
}
