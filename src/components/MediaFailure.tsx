import { useI18n } from "@/lib/i18n";
import { saveFile } from "@/lib/open-file";

export function MediaFailure({ name, src }: { name: string; src: string }) {
  const { t } = useI18n();
  return (
    <span role="status" className="break-words text-[12px] text-ink-secondary">
      {name} · {t("show.failed")}
      <button type="button" className="mx-1.5 text-accent underline decoration-accent/40 hover:decoration-accent" onClick={() => saveFile(src, name)}>{t("show.save")}</button>
    </span>
  );
}
