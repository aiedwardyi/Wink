import { useI18n } from "@/lib/i18n";
import { connectionNotice } from "../../shared/chat-error";

export function ErrorDetails({ raw, ...body }: { raw?: string } & { [data: `data-${string}`]: string }) {
  const { t } = useI18n();
  if (!raw) return null;
  const plain = connectionNotice(raw);
  return (
    <details className="mt-1.5 text-[12px] text-ink-secondary">
      <summary className="w-fit cursor-pointer">{t("errors.details")}</summary>
      {plain && <div className="mt-1">{t(plain)}</div>}
      <div {...body} className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{raw}</div>
    </details>
  );
}
