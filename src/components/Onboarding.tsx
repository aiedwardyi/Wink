import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { InstanceInfo } from "@/state/store";
import { isRetiredEngineKind } from "../../shared/model-selection.ts";
import { OrbitMark } from "./OrbitMark";
import { claudeNeedsNewerMac, isEmptyEngineLaunch, supportedForSetup } from "@/lib/engine-rail";
import { EngineConnect } from "./EngineConnect";
import { engineReady } from "./EngineSetup";
import { useClaudeInstall } from "@/lib/use-claude-install";
import { OnboardingFinish } from "./OnboardingFinish";
import { PcLinkSignIn } from "./PcLinkSignIn";
import { useI18n } from "@/lib/i18n";
import { trackButton, trackOnboard } from "@/lib/usage-stats";

export function Onboarding({ onDone }: { onDone: () => void }) {
  const { locale, setPreference, t } = useI18n();
  const [step, setStep] = useState(0);
  const [connectSession, setConnectSession] = useState(false);
  const [instances, setInstances] = useState<InstanceInfo[] | null>(null);
  const [instancesError, setInstancesError] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const browser = !window.ogb;
  const refreshInstancesRef = useRef<() => Promise<void>>(async () => {});
  const dialogRef = useRef<HTMLDivElement>(null);
  const focusedStep = useRef<number | "welcome" | undefined>(undefined);
  const verifiedVersion = useRef(0);
  const welcomed = useRef(false);
  const claudeInstall = useClaudeInstall(instances);
  const hasReadyEngine = instances?.map(claudeInstall.check).some((row) =>
    supportedForSetup(row) && !isRetiredEngineKind(row.driverKind) && (!row.accountOf || row.accountOf === row.instanceId) &&
    engineReady({ ...row, snapshot: row.pickerSnapshot ?? row.snapshot })) ?? false;

  useEffect(() => {
    let active = true;
    let pending: Promise<void> | undefined;
    let queued: Promise<void> | undefined;
    let recheck: ReturnType<typeof setTimeout> | undefined;
    const refresh = (probe: boolean, fresh = false): Promise<void> => {
      if (queued) return queued;
      // The check in flight may have begun before an install finished; a fresh one runs right after it.
      if (pending) return !fresh ? pending : queued = pending.then(() => {
        queued = undefined;
        if (active) return refresh(true);
      });
      const version = verifiedVersion.current;
      setInstancesError(false);
      pending = fetch(probe ? "/api/instances?refresh=1" : "/api/instances")
        .then((response) => {
          // A browser without this PC's cookie, not a broken engine check.
          if (response.status === 401) return null;
          if (!response.ok) throw new Error(`engine check failed with ${response.status}`);
          return response.json();
        })
        .then(async (data) => {
          if (!active) return;
          if (data && browser) {
            const response = await fetch("/api/bots?messages=0");
            if (response.status === 401) data = null;
            else {
              if (!response.ok) throw new Error(`setup check failed with ${response.status}`);
              const { bots } = await response.json();
              if (!active) return;
              if (bots?.length) return onDone();
            }
          }
          if (!active) return;
          setSignedOut(!data);
          if (data && version === verifiedVersion.current) setInstances(data.instances ?? []);
          // Setup reads no instances frames; ask again until every first check lands.
          if ((data?.instances as InstanceInfo[] | undefined)?.some((row) => row.snapshot.state === "checking")) recheck = setTimeout(() => void refresh(false), 500);
        })
        .catch(() => {
          if (active) {
            setSignedOut(false);
            if (version === verifiedVersion.current) setInstancesError(true);
          }
        }).finally(() => { pending = undefined; });
      return pending;
    };
    refreshInstancesRef.current = () => refresh(true, true);
    void refresh(false);
    const onFocus = () => { void refresh(true); };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      clearTimeout(recheck);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const controls = () => [...dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    )];
    const focused = document.activeElement;
    const focusStep = step === 0 && !signedOut ? "welcome" : step;
    if (focusedStep.current !== focusStep || !dialog.contains(focused) || focused?.matches(":disabled")) {
      const primary = step === 1 && hasReadyEngine ? dialog.querySelector<HTMLElement>("[data-engine-connect-primary]:not([disabled])") : null;
      // The last step takes focus itself, so a held Enter cannot skip it.
      (focusStep === "welcome" || step === 2 ? dialog : primary ?? controls()[0])?.focus();
      focusedStep.current = focusStep;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const focusable = controls();
      if (!focusable.length) return event.preventDefault();
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    dialog.addEventListener("keydown", onKey);
    return () => dialog.removeEventListener("keydown", onKey);
  }, [step, instances, instancesError, signedOut, hasReadyEngine]);

  const hidden = browser && instances === null && !signedOut && !instancesError;
  // A browser on a PC that already has bots closes setup before showing it.
  useEffect(() => {
    if (hidden || welcomed.current) return;
    welcomed.current = true;
    trackOnboard("welcome");
  }, [hidden]);

  if (hidden) return null;

  const emptyConnect = connectSession || instances !== null && isEmptyEngineLaunch(instances);
  const scanLink = signedOut && (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    window.matchMedia?.("(pointer: coarse)").matches);

  const retryInstances = () => {
    setInstancesError(false);
    return refreshInstancesRef.current();
  };

  const updateVerified = (verified: InstanceInfo) => {
    verifiedVersion.current += 1;
    setInstancesError(false);
    setInstances((current) => current?.map((row) => row.instanceId === verified.instanceId ? verified
      : verified.accountMain && row.instanceId === verified.accountOf
        ? { ...row, pickerSnapshot: verified.snapshot, pickerModels: verified.models } : row) ?? null);
  };

  const back = () => {
    trackButton("setup-back", "engine", "ok");
    setConnectSession(false);
    setStep(0);
  };
  const skip = () => {
    trackButton("setup-skip", "engine", "ok");
    onDone();
  };
  const finish = () => {
    if (!hasReadyEngine) return onDone();
    trackOnboard("ready");
    setStep(2);
  };

  const checkError = instancesError && (
    <div role="alert" className="w-full rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-3 text-[12.5px] text-danger">
      {t("onboarding.enginesError")} {t("onboarding.enginesErrorHint")}
    </div>
  );

  return (
    // The connect step hangs from the top so the tiles that appear below its rows never move them.
    <div className={`fixed inset-0 z-50 flex justify-center bg-app p-6 ${step === 1 ? "items-start pt-[8vh]" : "items-center"}`}>
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="onboarding-title"
        className={`flex max-h-full w-full flex-col overflow-hidden rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/30 ${
          step === 1 ? "max-w-[460px]" : "max-w-[560px]"
        }`}
      >
        {signedOut && !scanLink ? (
          <PcLinkSignIn />
        ) : signedOut ? (
          <div className="flex flex-col items-center px-8 py-9">
            <OrbitMark size={56} shadow="tight" />
            <h1 id="onboarding-title" className="mt-5 text-[20px] font-semibold tracking-[-0.02em] text-ink">{t("onboarding.signInTitle")}</h1>
            <p className="mt-1.5 max-w-[420px] break-keep text-center text-[13.5px] leading-relaxed text-ink-secondary">
              {t("onboarding.signInBody")}
            </p>
            <button
              type="button"
              onClick={retryInstances}
              className="mt-6 w-full rounded-xl bg-accent py-2.5 text-[14px] font-semibold text-accent-ink hover:brightness-110"
            >
              {t("onboarding.phoneTryAgain")}
            </button>
          </div>
        ) : step === 2 ? (
          <OnboardingFinish onDone={onDone} />
        ) : step === 0 ? (
          <div className="flex flex-col items-center px-8 py-9">
            <OrbitMark size={82} shadow="tight" />
            <h1 id="onboarding-title" className="mt-5 text-[22px] font-semibold tracking-[-0.02em] text-ink">{t("onboarding.welcomeTitle")}</h1>
            <p className="mt-1.5 max-w-[420px] text-center text-[13.5px] leading-relaxed text-ink-secondary">
              {t("onboarding.welcomeBody")}
            </p>

            {instancesError && <div className="mt-4 w-full">{checkError}</div>}
            <button
              type="button"
              disabled={!instances && !instancesError}
              onClick={() => {
                if (instancesError) return retryInstances();
                trackButton("setup-continue", "welcome", "ok");
                if (hasReadyEngine) return finish();
                setConnectSession(emptyConnect);
                trackOnboard("engine");
                setStep(1);
              }}
              className={`${instancesError ? "mt-3" : "mt-6"} w-full rounded-xl bg-accent py-2.5 text-[14px] font-semibold text-accent-ink hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40`}
            >
              {instancesError ? t("onboarding.tryAgain") : !instances ? t("onboarding.checking") : emptyConnect ? t("noEngines.title") : t("onboarding.continue")}
            </button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-col p-7">
            <div className="flex flex-col items-center text-center">
              <OrbitMark size={48} shadow="tight" />
              <h1 id="onboarding-title" className="mt-4 text-[20px] font-semibold tracking-[-0.02em] text-ink">{emptyConnect ? t("noEngines.title") : t("onboarding.enginesTitle")}</h1>
              <p className="mt-1 break-keep text-[13px] leading-relaxed text-ink-secondary">
                {!emptyConnect ? t("onboarding.enginesFound") : claudeNeedsNewerMac() ? t("noEngines.account") : t("noEngines.body")}
              </p>
            </div>
            <div className="mt-5 flex min-h-0 flex-col gap-2.5 overflow-y-auto pr-1 [scrollbar-width:thin]">
              {checkError}
              {instances ? (
                <>
                  <EngineConnect instances={instances} claudeInstall={claudeInstall} onRefresh={retryInstances} onVerified={updateVerified} recheckOnFocus={false} tiles
                    footer={{ back, open: () => { trackButton("setup-continue", "engine", "ok"); finish(); }, label: "onboarding.continue", skip: hasReadyEngine ? undefined : skip }} />
                  {!emptyConnect && <p className="px-1 pt-1 text-[11px] text-ink-secondary/70">{t("onboarding.moreInSettings")}</p>}
                </>
              ) : !instancesError && (
                <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-ink-secondary">
                  <Loader2 size={15} className="animate-spin" /> {t("onboarding.checking")}
                </div>
              )}
            </div>
            {(!instances || instancesError) && <div className="mt-3 flex shrink-0 justify-end gap-2.5">
              {!instances && <button type="button" onClick={back} className="rounded-xl px-4 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink">{t("onboarding.back")}</button>}
              {instancesError && <button type="button" onClick={retryInstances} className="rounded-xl px-4 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink">{t("onboarding.tryAgain")}</button>}
            </div>}
          </div>
        )}
        {!signedOut && step !== 2 && (
          <div className="flex shrink-0 justify-center gap-2 pb-3 text-[12px] text-ink-secondary">
            <button type="button" lang="ko" aria-pressed={locale === "ko"} onClick={() => setPreference("ko")} className="rounded-md px-2 py-1 hover:bg-control aria-pressed:font-semibold aria-pressed:text-ink">한국어</button>
            <button type="button" lang="en" aria-pressed={locale === "en"} onClick={() => setPreference("en")} className="rounded-md px-2 py-1 hover:bg-control aria-pressed:font-semibold aria-pressed:text-ink">English</button>
          </div>
        )}
      </div>
    </div>
  );
}
