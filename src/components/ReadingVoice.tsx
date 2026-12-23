import { useRef } from "react";
import { useI18n } from "@/lib/i18n";
import license from "../../third_party/reading/Supertonic-3-LICENSE.txt?raw";
import { ROW_BUTTON } from "./SettingsPrimitives";

export function ReadingVoice() {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <div className="py-4 first:pt-0 last:pb-0">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[14px] font-medium text-ink">{t("reading.title")}</div>
          <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t("reading.help")}</div>
        </div>
        <button type="button" className={ROW_BUTTON} onClick={() => dialog.current?.showModal()}>{t("reading.license")}</button>
      </div>
      <dialog ref={dialog} aria-modal="true" aria-label={t("reading.license")} onKeyDown={e => e.stopPropagation()}
        className="m-auto max-h-[80dvh] w-[min(90vw,42rem)] overflow-hidden rounded-xl bg-card p-5 text-ink shadow-xl backdrop:bg-black/50">
        <div className="mb-4 flex items-center justify-between gap-4">
          <h2 className="font-semibold">{t("reading.license")}</h2>
          <button type="button" className={ROW_BUTTON} onClick={() => dialog.current?.close()}>{t("reading.dismiss")}</button>
        </div>
        <div lang="en" tabIndex={0} className="max-h-[60dvh] overflow-auto whitespace-pre-wrap text-[13px] leading-relaxed">{license}</div>
      </dialog>
    </div>
  );
}
