import type { ReactNode } from "react";
import { CARD_BUTTON } from "@/lib/button-style";
import { useI18n } from "@/lib/i18n";
import { ProviderBrandMark } from "./ProviderIcons";

export const ENGINE_GUIDE_BUTTON = `${CARD_BUTTON} bg-accent px-3 py-1.5 text-[12.5px] font-semibold text-accent-ink hover:brightness-110`;

export function macInstallGuide(t: ReturnType<typeof useI18n>["t"], name: string, phase: "running" | "opened" | "copied" | "failed" | "retry" | null, command: string) {
  if (phase === "opened" || phase === "copied") return {
    title: t("engine.commandCopied"), help: t(phase === "opened" ? "engine.pasteAndEnter" : "engine.macPasteAndReturn"), command, status: true,
  };
  if (phase === "running") return { title: t("engine.macInstallTitle", { name }), help: t("engine.macInstallRunning"), status: true };
  if (phase === "retry") return { title: name, help: t("engine.macInstallRetry"), status: true };
  return { title: name, help: phase === "failed" ? t("engine.macInstallFailed") : undefined, status: phase === "failed" };
}

export function EngineGuide({ driverKind, title, help, command, status, children }: {
  driverKind: string;
  title: string;
  help?: ReactNode;
  command?: string;
  status?: boolean;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div data-sign-in-card="" className="flex w-full items-center gap-3 has-[[data-computer-only],[data-sign-in-open]]:flex-wrap rounded-xl border border-hairline/30 bg-panel/70 px-3 py-2.5">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-inset">
        <ProviderBrandMark driverKind={driverKind} size={16} />
      </span>
      <div className="min-w-0 flex-1 in-[[data-sign-in-card]:has([data-sign-in-open])]:basis-52">
        <div className="text-[13px] font-semibold text-ink">{title}</div>
        {help && <p role={status ? "status" : undefined} className="mt-0.5 text-[12px] leading-snug text-ink-secondary in-[[data-sign-in-card]:has([data-sign-in-code])]:hidden">{help}</p>}
        <p className="mt-0.5 hidden text-[12px] leading-snug text-ink-secondary in-[[data-sign-in-card]:has([data-sign-in-code])]:block">{t("engines.finishInBrowser")}</p>
        {command && <code className="mt-1.5 block rounded-md bg-inset px-2 py-1 font-mono text-[11px] leading-snug text-ink-secondary [overflow-wrap:anywhere]">{command}</code>}
      </div>
      {children && <div className="shrink-0 has-[[data-computer-only]]:basis-full has-[[data-sign-in-open]]:ml-auto has-[[data-sign-in-open]]:max-w-full">{children}</div>}
    </div>
  );
}
