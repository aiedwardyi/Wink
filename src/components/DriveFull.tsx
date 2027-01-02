import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { storageReportSchema } from "@/lib/storage-report";
import { api, useOptionalStoreDispatch } from "@/state/store";

export function DriveFull() {
  const { t } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    if (!dispatch || document.getElementById("onboarding-title")) return;
    let live = true;
    void api("/api/storage").then((report) => {
      if (live) setAvailable(storageReportSchema.safeParse(report).success);
    }).catch(() => {});
    return () => { live = false; };
  }, [dispatch]);

  return <span data-drive-full role="status" className="break-keep text-[12px] leading-relaxed text-ink-secondary">
    {t("settings.storage.full")}
    {available && dispatch && <> <button type="button" className="font-medium text-accent hover:underline"
      onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "general", storage: true })}>
      {t("settings.title")} &gt; {t("settings.section.general")} &gt; {t("settings.storage.title")}
    </button></>}
  </span>;
}
