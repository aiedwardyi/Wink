import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useStore } from "@/state/store";
import { isHandPickedEngineKind, isRetiredEngineKind } from "../../shared/model-selection.ts";
import { OrbitMark } from "./OrbitMark";
import { defaultModelSelection } from "@/lib/default-engine";
import { signsInElsewhere } from "@/lib/devices-setup";
import { keepNoAiYet } from "@/lib/no-ai-yet";
import { claudeNeedsNewerMac, isEmptyEngineLaunch, supportedForSetup } from "@/lib/engine-rail";
import { EngineConnect } from "./EngineConnect";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { engineReady } from "./EngineSetup";
import { isPhone } from "@/lib/phone-swipe";
import { useClaudeInstall } from "@/lib/use-claude-install";
import { OnboardingFinish } from "./OnboardingFinish";
import { PcLinkSignIn } from "./PcLinkSignIn";
import { useI18n } from "@/lib/i18n";
import { trackButton, trackOnboard } from "@/lib/usage-stats";

/** The space behind the card: ">." signs in the theme's colors. Drawn once, nothing moves. */
function Behind() {
  return (
    <div aria-hidden="true" data-setup-behind="" className="pointer-events-none absolute inset-0 hidden overflow-hidden md:block">
      <svg className="absolute inset-0 size-full" fontFamily='"JetBrains Mono", "Cascadia Mono", Consolas, monospace' fontWeight={700} fontSize={7.84}>
        <defs>
          <pattern id="setup-cell" width={14} height={14} patternUnits="userSpaceOnUse"><text x="2 6.7" y={10} fill="#fff">{">."}</text></pattern>
          <mask id="setup-cells"><rect width="100%" height="100%" fill="url(#setup-cell)" /></mask>
          <linearGradient id="setup-ink" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="var(--setup-a)" /><stop offset="0.5" stopColor="var(--setup-b)" /><stop offset="1" stopColor="var(--setup-c)" />
          </linearGradient>
        </defs>
        <rect width="100%" height="100%" fill="url(#setup-ink)" mask="url(#setup-cells)" />
      </svg>
    </div>
  );
}

/** `refused`: setup was finished here once, but the PC no longer knows this browser, so only its sign-in screen shows. */
export function Onboarding({ onDone, refused = false }: { onDone: () => void; refused?: boolean }) {
  const { locale, setPreference, t } = useI18n();
  const [step, setStep] = useState(0);
  const [connectSession, setConnectSession] = useState(false);
  const { state, refreshInstances, instancesVersion } = useStore();
  const [checks, setChecks] = useState(0);
  // The app's own rows, shown once setup's first check has answered.
  const instances = checks ? state.instances : null;
  const [failures, setFailures] = useState(0);
  const instancesError = failures > 0;
  const [unknown, setUnknown] = useState(false);
  const signedOut = refused || unknown;
  const browser = !window.ogb;
  const phone = browser && isPhone();
  const checkRef = useRef<(mode: false | "passive", again?: boolean) => Promise<void>>(async () => {});
  const dialogRef = useRef<HTMLDivElement>(null);
  const focusedStep = useRef<number | "welcome" | undefined>(undefined);
  const verifiedVersion = useRef(0);
  const welcomed = useRef(false);
  const claudeInstall = useClaudeInstall(instances);
  const hasReadyEngine = instances?.map(claudeInstall.check).some((row) =>
    supportedForSetup(row) && !isRetiredEngineKind(row.driverKind) && !isHandPickedEngineKind(row.driverKind) && (!row.accountOf || row.accountOf === row.instanceId) &&
    engineReady({ ...row, snapshot: row.pickerSnapshot ?? row.snapshot })) ?? false;

  useEffect(() => {
    let active = true;
    let pending: Promise<void> | undefined;
    const check = (mode: false | "passive", again = false) => {
      const version = verifiedVersion.current;
      if (!again) setFailures(0);
      const asked: Promise<void> = refreshInstances(mode)
        .then(async (answer) => {
          if (!active) return;
          if (answer === "failed") throw new Error("engine check failed");
          // A browser without this PC's cookie, not a broken engine check.
          let unpaired = answer === "signedOut";
          if (!unpaired && browser) {
            const response = await fetch("/api/bots?messages=0");
            if (response.status === 401) unpaired = true;
            else {
              if (!response.ok) throw new Error(`setup check failed with ${response.status}`);
              const { bots } = await response.json();
              if (!active) return;
              if (bots?.length) return onDone();
            }
          }
          if (!active) return;
          setFailures(0);
          setUnknown(unpaired);
          if (!unpaired) setChecks((count) => count + 1);
        })
        .catch(() => {
          if (!active) return;
          setUnknown(false);
          if (pending === asked && version === verifiedVersion.current) setFailures((count) => count + 1);
        }).finally(() => { if (pending === asked) pending = undefined; });
      return pending = asked;
    };
    checkRef.current = check;
    void check(false);
    const onFocus = () => { if (!pending) void check("passive"); };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [refreshInstances]);

  // Ask again until every first check lands; an answer without news keeps the same rows, so `checks` counts it.
  useEffect(() => {
    if (!instances?.some((row) => row.snapshot.state === "checking")) return;
    const recheck = setTimeout(() => void checkRef.current(false), 500);
    return () => clearTimeout(recheck);
  }, [instances, checks]);

  // Phone setup cannot install an AI on the PC; check passively and move on once the PC connects one.
  // The first page asks again after a failed check, and its line stays until an answer comes.
  useEffect(() => {
    if (signedOut || (step === 0 ? !failures : !phone || step !== 1 || !instances || hasReadyEngine)) return;
    const recheck = setTimeout(() => void checkRef.current(step === 0 ? false : "passive", failures > 0), 3000);
    return () => clearTimeout(recheck);
  }, [phone, step, signedOut, instances, checks, hasReadyEngine, failures]);

  useEffect(() => {
    if (phone && step === 1 && hasReadyEngine) finish();
  }, [phone, step, hasReadyEngine]);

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
  }, [step, instances, checks, instancesError, signedOut, hasReadyEngine]);

  const hidden = browser && instances === null && !signedOut && !instancesError;
  // A browser on a PC that already has bots closes setup before showing it.
  useEffect(() => {
    if (hidden || refused || welcomed.current) return;
    welcomed.current = true;
    trackOnboard("welcome");
  }, [hidden, refused]);

  if (hidden) return null;

  const emptyConnect = connectSession || instances !== null && isEmptyEngineLaunch(instances);
  const phoneNoAi = phone && emptyConnect && !hasReadyEngine;
  const scanLink = signedOut && (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    window.matchMedia?.("(pointer: coarse)").matches);

  const retryInstances = () => {
    return checkRef.current("passive");
  };

  // The sign-in poll already put the signed-in row in the store; a check still out from before it must not take it back.
  const updateVerified = () => {
    verifiedVersion.current += 1;
    instancesVersion.current += 1;
    setFailures(0);
  };

  const back = () => {
    trackButton("setup-back", "engine", "ok");
    setConnectSession(false);
    setStep(0);
  };
  const skip = () => {
    trackButton("setup-skip", "engine", "ok");
    if (defaultModelSelection(state.instances) || signsInElsewhere()) return onDone();
    keepNoAiYet(true);
    setStep(2);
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
    <div data-one-press="" className={`orbit-inset-aware fixed inset-0 z-50 flex justify-center bg-app p-6 ${step === 1 ? "items-start pt-[8vh] md:pb-4 md:pt-[max(16px,calc(8vh-44px))]" : "items-center"}`}>
      <Behind />
      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="onboarding-title"
        className={`relative flex max-h-full w-full flex-col overflow-hidden rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/30 ${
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
          <div className="flex min-h-0 flex-col p-7 md:pb-3 short:pt-5 short:pb-2">
            <div className="flex flex-col items-center text-center">
              <span className="mb-4 flex short:hidden"><OrbitMark size={48} shadow="tight" /></span>
              <h1 id="onboarding-title" className="text-[20px] font-semibold tracking-[-0.02em] text-ink">{emptyConnect ? t("noEngines.title") : t("onboarding.enginesTitle")}</h1>
              <p className="mt-1 break-keep text-[13px] leading-relaxed text-ink-secondary">
                {phoneNoAi ? t("noEngines.phoneBody") : !emptyConnect ? t("onboarding.enginesFound") : claudeNeedsNewerMac() ? t("noEngines.account") : t("noEngines.body")}
              </p>
            </div>
            <div className="mt-5 flex min-h-0 flex-col gap-2.5 overflow-y-auto pr-1 short:mt-3 [scrollbar-width:thin]">
              {checkError}
              {instances && phoneNoAi ? (
                <div className="mt-2 flex shrink-0 flex-wrap items-center justify-between gap-1">
                  <button type="button" onClick={back} className="rounded-lg px-3 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink">{t("onboarding.back")}</button>
                  <div className="flex items-center gap-1">
                    <button type="button" onClick={skip} className="px-2 py-1 text-[12px] text-ink-secondary underline-offset-2 hover:text-ink hover:underline">{t("onboarding.skipForNow")}</button>
                    <button type="button" data-engine-connect-primary disabled className={`rounded-lg px-4 py-2.5 text-[13px] font-semibold disabled:cursor-not-allowed disabled:opacity-40 ${PRIMARY_BUTTON}`}>{t("onboarding.continue")}</button>
                  </div>
                </div>
              ) : instances ? (
                <>
                  <EngineConnect instances={instances} claudeInstall={claudeInstall} onRefresh={(mode) => checkRef.current(mode ?? "passive")} onVerified={updateVerified} recheckOnFocus={false} tiles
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
