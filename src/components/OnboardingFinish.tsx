import { Star } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { newChat } from "@/lib/chat-mode";
import { OrbitMark } from "./OrbitMark";
import { trackFeature, trackOnboard } from "@/lib/usage-stats";

const REPO = "https://github.com/aiedwardyi/Wink";

export function OnboardingFinish({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const open = () => {
    trackOnboard("finish");
    onDone();
  };
  return (
    <div className="flex flex-col">
      <div className="flex flex-col items-center px-8 pt-10 pb-7">
        <OrbitMark size={82} shadow="tight" />
        <h1 id="onboarding-title" className="mt-5 text-[22px] font-semibold tracking-[-0.02em] text-ink">{t("onboarding.doneTitle")}</h1>
        <button type="button" onClick={open} className="mt-7 w-full max-w-60 rounded-xl bg-accent py-2.5 text-[14px] font-semibold text-accent-ink hover:brightness-110">{t("onboarding.openOrbit")}</button>
      </div>
      {!newChat && <div className="flex justify-center border-t border-hairline/50 px-6 py-1.5">
        <StarLink />
      </div>}
    </div>
  );
}

export function StarLink({ onOpen }: { onOpen?: () => void }) {
  const { t } = useI18n();
  return (
    <a
      href={REPO}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => {
        trackFeature("star.click");
        onOpen?.();
        if (window.ogb?.openExternal) {
          event.preventDefault();
          void window.ogb.openExternal(REPO).catch(() => {});
        }
      }}
      className="flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink"
    >
      <Star size={14} aria-hidden />
      {t("onboarding.starGithub")}
    </a>
  );
}
