// A calm in-chat sign-in for the bot's engine: before the first message when
// the engine is known signed out, and in place of a failed turn's error box.
import { Check, RefreshCw } from "lucide-react";
import type { InstanceInfo } from "@/state/store";
import { accountReady } from "@/lib/accounts";
import { useInstallSignIns } from "@/lib/use-engine-install";
import { useI18n } from "@/lib/i18n";
import { EngineSignIn } from "./EngineSetup";
import { EngineGuide, ENGINE_GUIDE_BUTTON } from "./EngineGuide";

export function SignInCard({ instance, help, onRetry, title, buttonLabel }: { instance: InstanceInfo; help: string; onRetry?: () => void; title?: string; buttonLabel?: string }) {
  const { t } = useI18n();
  // a second sign-in would race the one Wink's install window already opened
  const installWindow = useInstallSignIns([instance]).length > 0;
  if (installWindow) return (
    <EngineGuide driverKind={instance.driverKind} title={title ?? t("engine.signInTo", { name: instance.displayName })} help={help}>
      <span data-install-sign-in="" className="break-keep text-[12px] text-ink-secondary">{t("engineConnect.finish")}</span>
    </EngineGuide>
  );
  return (
    <EngineGuide driverKind={instance.driverKind} title={title ?? t("engine.signInTo", { name: instance.displayName })} help={help}>
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5">
        {/* a sign-in made outside Wink shows only at the next engine check */}
        {onRetry && <button type="button" onClick={onRetry} className="text-[12px] text-ink-secondary underline hover:text-ink">{t("composer.retry")}</button>}
        <EngineSignIn instance={instance} buttonClassName={ENGINE_GUIDE_BUTTON} buttonLabel={buttonLabel} forceSignIn lineInTitle />
      </div>
    </EngineGuide>
  );
}

/** A turn that failed because its account signed out: Sign In Again until that account is ready, then Retry. */
export function AccountSignInCard({ instance, onRetry }: { instance: InstanceInfo; onRetry?: () => void }) {
  const { t } = useI18n();
  if (accountReady(instance)) return <SignedInCard instance={instance} onRetry={onRetry} />;
  return <SignInCard instance={instance} title={t("chat.accountSignedOut", { name: instance.displayName })} help={t("chat.signInRetryHelp")} buttonLabel={t("engines.signInAgain")} />;
}

/** The same row once the engine is ready: the failed turn can go again. */
export function SignedInCard({ instance, onRetry }: { instance: InstanceInfo; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <EngineGuide driverKind={instance.driverKind} title={t("chat.engineReady", { name: instance.displayName })} help={t(onRetry ? "chat.engineReadyRetry" : "chat.engineReadyHelp")}>
      {onRetry ? (
        <button type="button" onClick={onRetry} className={`${ENGINE_GUIDE_BUTTON} flex items-center gap-1.5`}>
          <RefreshCw size={12} /> {t("composer.retry")}
        </button>
      ) : <Check size={16} className="text-success" />}
    </EngineGuide>
  );
}
