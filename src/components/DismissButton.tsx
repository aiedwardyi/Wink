import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";

export function DismissButton({ onClick }: { onClick: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={t("chat.dismiss")}
      title={t("chat.dismiss")}
      className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-danger/10"
    >
      <X size={13} strokeWidth={2.5} />
    </button>
  );
}
