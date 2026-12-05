import { Star } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/state/store";
import { OrbitMark } from "./OrbitMark";
import { trackFeature, trackOnboard, usageStatsSwitched } from "@/lib/usage-stats";

const REPO = "https://github.com/aiedwardyi/Wink";

// On by default, but setup run again never turns a saved Off back on.
async function turnOnStats(): Promise<void> {
  const saved = await api("/api/analytics");
  if (saved.chosen === true && saved.enabled === false) return usageStatsSwitched(false, saved.period);
  const body = await api("/api/analytics", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  usageStatsSwitched(body.capture === true, body.period);
}

export function OnboardingFinish({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const open = () => {
    trackOnboard("finish");
    void turnOnStats().catch(() => {});
    onDone();
  };
  return (
    <div className="flex flex-col">
      <div className="flex flex-col items-center px-8 pt-10 pb-7">
        <div className="relative">
          <div className="absolute inset-2 rounded-full bg-accent/20 blur-2xl" />
          <OrbitMark size={82} />
        </div>
        <h1 id="onboarding-title" className="mt-5 text-[22px] font-semibold tracking-[-0.02em] text-ink">{t("onboarding.doneTitle")}</h1>
        <button type="button" onClick={open} className="mt-7 w-full max-w-60 rounded-xl bg-accent py-2.5 text-[14px] font-semibold text-accent-ink hover:brightness-110">{t("onboarding.openOrbit")}</button>
        <a
          href={REPO}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => {
            trackFeature("star.click");
            if (window.ogb?.openExternal) {
              event.preventDefault();
              void window.ogb.openExternal(REPO).catch(() => {});
            }
          }}
          className="mt-1.5 flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink"
        >
          <Star size={14} aria-hidden />
          {t("onboarding.starGithub")}
        </a>
      </div>
    </div>
  );
}
