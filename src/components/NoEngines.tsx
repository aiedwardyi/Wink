import { useStore } from "@/state/store";
import { EngineConnect } from "@/components/EngineConnect";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { claudeNeedsNewerMac } from "@/lib/engine-rail";
import { OrbitMark } from "@/components/OrbitMark";
import { useI18n } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import { isPhone } from "@/lib/phone-swipe";
import { trackScreen } from "@/lib/usage-stats";
import { providerModelChoices } from "@/lib/custom-models";

export function NoEngines({ allowProviders = false }: { allowProviders?: boolean }) {
  const { t } = useI18n();
  const { state, dispatch, refreshInstances } = useStore();
  const choices = allowProviders ? providerModelChoices(state.instances) : [];
  const localCount = choices.filter((choice) => choice.kind === "local").length;
  const connect = useRef<HTMLElement>(null);
  const [asked, setAsked] = useState(0);
  const [checking, setChecking] = useState(false);
  const phone = !window.ogb && isPhone();
  useEffect(() => { trackScreen("no-engines"); }, []);
  const checkAgain = async () => {
    if (checking) return;
    setChecking(true);
    try { await refreshInstances("passive"); } finally { setChecking(false); }
  };
  useEffect(() => {
    // Sidebar New Bot needs a connection first. Keep any login already in progress.
    if (!allowProviders || state.createBotOpen !== true) return;
    if (phone) {
      dispatch({ type: "closeCreateBot" });
      return dispatch({ type: "toggleAppSettings", open: true, section: "connections" });
    }
    dispatch({ type: "select", id: "", reveal: true });
    const panel = connect.current;
    const action = panel?.querySelector<HTMLElement>("input:not([disabled])") ??
      panel?.querySelector<HTMLElement>("[data-sign-in]:not([disabled])") ??
      panel?.querySelector<HTMLElement>("button:not([disabled])");
    action?.focus();
    setAsked((count) => count + 1);
  }, [allowProviders, state.createBotOpen, dispatch, phone]);

  return (
    <main ref={connect} data-one-press="" className="flex h-full min-w-0 flex-1 flex-col overflow-y-auto bg-app">
      <div className="m-auto flex w-full max-w-[480px] flex-col items-center px-6 py-12">
        <OrbitMark size={48} />
        <h1 className="mt-5 text-center text-[22px] font-semibold tracking-[-0.02em] text-ink">{t("noEngines.title")}</h1>
        <p className="mt-1.5 break-keep text-center text-[13.5px] leading-relaxed text-ink-secondary">
          {phone ? t("noEngines.phoneBody") : claudeNeedsNewerMac() ? t("noEngines.account") : t("noEngines.body")}
        </p>
        {phone && <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          <button type="button" aria-disabled={checking || undefined} onClick={() => void checkAgain()} className={`rounded-xl px-4 py-2.5 text-[13.5px] font-semibold aria-disabled:opacity-60 ${PRIMARY_BUTTON}`}>
            {t(checking ? "engines.checking" : "engineConnect.tryAgain")}
          </button>
          <button type="button" onClick={() => dispatch({ type: "toggleAppSettings", open: true })} className="rounded-xl border border-hairline/60 bg-control px-4 py-2.5 text-[13.5px] font-medium text-ink hover:bg-raised-hover">
            {t("settings.title")}
          </button>
        </div>}
        {!phone && <div className="relative mt-7 w-full max-w-[376px]">
          {asked > 0 && <span key={asked} aria-hidden="true" data-connect-glow="" className="arrival-glow pointer-events-none absolute -inset-3 rounded-2xl" />}
          <EngineConnect instances={state.instances} onRefresh={(mode) => refreshInstances(mode ?? "passive")} />
        </div>}
        {choices.some((choice) => choice.kind === "configured") && <button type="button" onClick={() => dispatch({ type: "newBot", providerKind: "configured" })} className="mt-4 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-control hover:text-ink">
          {t("model.useConfiguredCodex")}
        </button>}
        {localCount > 0 && <button type="button" onClick={() => dispatch({ type: "newBot", providerKind: "local" })} className="mt-4 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-control hover:text-ink">
          {t("model.useLocalCount", { count: localCount })}
        </button>}
      </div>
    </main>
  );
}
