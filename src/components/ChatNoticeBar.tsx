import type { ReactNode } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { DockCard } from "./DockCard";
import { ProviderBrandMark } from "./ProviderIcons";

export function ChatNoticeBar({ driverKind, signIn, children, action, onDismiss }: {
  driverKind: string;
  signIn?: boolean;
  children: ReactNode;
  action: ReactNode;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  return (
    <DockCard open className="px-5 pb-2">
      <div data-chat-notice="" data-sign-in-card={signIn ? "" : undefined} data-usage-wait={signIn ? undefined : ""} role="status"
        className="flex max-h-[40dvh] items-center gap-2.5 overflow-y-auto rounded-lg border border-hairline/70 bg-raised py-2 pl-3 pr-1.5 text-[13.5px] leading-5 text-ink">
        <span data-notice-provider={driverKind} aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center empty:hidden max-md:self-start">
          <ProviderBrandMark driverKind={driverKind} size={20} fallback={false} />
        </span>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <div className="min-w-0 flex-[1_1_12rem] break-keep [overflow-wrap:anywhere]">{children}</div>
          <div className="ml-auto min-w-0 max-w-full">{action}</div>
        </div>
        <button type="button" aria-label={t("chat.dismiss")} onClick={onDismiss} className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink max-md:-mt-1 max-md:self-start">
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </DockCard>
  );
}
