// The quota subview of a chat error row: wait state, limit reason and a link to Usage.
import { useLayoutEffect, type ReactNode } from "react";
import { ChevronRight, Gauge, RefreshCw } from "lucide-react";
import type { UsageWaitView } from "../../server/limit-wait-store";
import { retryAtFromText } from "../../shared/usage-limits";
import { api, useOptionalStoreDispatch } from "@/state/store";
import { CARD_BUTTON } from "@/lib/button-style";
import { useI18n, type LocaleId, type Translate } from "@/lib/i18n";
import { safeProviderText } from "@/lib/safe-provider-text";
import { providerReset, usageLimitReset } from "@/lib/usage";
import { ChatNoticeBar } from "./ChatNoticeBar";
import { ENGINE_GUIDE_BUTTON } from "./EngineGuide";
import { ErrorDetails } from "./ErrorDetails";
import { useNow } from "./PlanUsageBar";
import { ProviderBrandMark } from "./ProviderIcons";
import "./ModelDividers.css";

const ENGINE = new Map([["claudeAgent", "Claude"], ["codex", "Codex"], ["antigravityAgent", "Gemini"], ["geminiAgent", "Gemini"], ["grokAgent", "Grok"], ["museAgent", "Muse"], ["glimmerAgent", "Jennova"]]);

const clockFormat = (locale: LocaleId) => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The plan limit in one calm line: which AI, and when it's back if Wink knows. */
export function planLine(t: Translate, locale: LocaleId, driverKind: string | undefined, resetsAt: number | null | undefined, now: number, weekly = false) {
  const engine = (driverKind && ENGINE.get(driverKind)) || t("limitNotice.thisAi");
  if (resetsAt == null || resetsAt <= now) return { text: t("chat.usageLimitBody", { engine }), back: false };
  return { text: t(weekly ? "limitNotice.weeklyBack" : "limitNotice.planBack", { engine, time: clockFormat(locale).format(resetsAt) }), back: true };
}

function limitReason(details: string, reported: ReturnType<typeof providerReset>, wait: UsageWaitView | undefined, locale: LocaleId, t: Translate, at: number | null, model?: boolean) {
  if (!details) return "";
  const clock = clockFormat(locale);
  const time = at == null ? "" : clock.format(at);
  if (locale === "en") {
    return time && reported && reported.timeZone !== clock.resolvedOptions().timeZone ? details.replace(reported.text, time) : details;
  }
  const name = model && /\byour ([\w.-]+) limit\b/i.exec(details)?.[1];
  const window = name ? `${name} ${t("usage.limits.window")}`
    : /\bsession limit\b/i.test(details) ? t("usage.limits.session")
    : /\bweekly limit\b/i.test(details) ? t("usage.limits.weekly") : null;
  const reset = time && t("usage.desk.resetsAt", { time });
  if (!window && (!wait || wait.state === "manual")) return reset || t("usage.limits.resetUnknown");
  const reason = window ? t("chat.usageWindowLimit", { window }) : t("chat.usageLimit");
  return reset ? `${reason} · ${reset}` : reason;
}

export function UsageWaitCard({ message, receivedAt, botId, usageLimit, usageWait, limitHandoff, driverKind, otherPc, onRetry, retryDisabled, identities = [], onDismiss, chooser, dismissed }: {
  message: string;
  receivedAt?: number;
  /** Every known account identity, scrubbed from the engine's words with any email shape. */
  identities?: readonly (string | undefined)[];
  botId: string;
  usageLimit: { resetsAt: number | null; model?: boolean; planModel?: boolean };
  usageWait?: UsageWaitView;
  limitHandoff?: boolean;
  driverKind?: string;
  /** Another of the owner's PCs this row is about. */
  otherPc?: { name?: string };
  onRetry?: () => void;
  retryDisabled?: boolean;
  onDismiss?: () => void;
  chooser?: ReactNode;
  dismissed?: boolean;
}) {
  const { t, locale } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  const now = useNow();
  // Strip upgrade links before the text cap can cut off the reset.
  const safe = safeProviderText(message.replace(/\s*(?:\((?:https?:\/\/|www\.)[^\s)]*\)|(?:https?:\/\/|www\.)[^\s)]*[^\s).,;:!?])/gi, ""), identities);
  const reported = providerReset(safe, receivedAt ?? now);
  const at = usageLimit.planModel ? null : reported ? reported.at : retryAtFromText(safe, receivedAt ?? now) ?? usageLimit.resetsAt;
  const expired = !usageWait && at != null && at <= now;
  useLayoutEffect(() => { if (expired) onDismiss?.(); }, [expired, onDismiss]);
  const reset = !usageWait ? usageLimitReset(at, now) : null;
  const waiting = usageWait?.state === "waiting" || usageWait?.scanning === true;
  const time = usageWait?.resumesAt == null ? "" : new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...(usageWait.weekly ? { weekday: "short" } : {}) }).format(usageWait.resumesAt);
  const where = otherPc && `${otherPc.name ? t("chat.usageOnPc", { pc: otherPc.name }) : t("chat.usageOnOtherPc")} `;
  if (usageWait?.account) {
    const [before, after] = t(usageWait.free ? "chat.usageContinuing" : usageWait.signedOut ? "chat.signedOutSwitch" : usageLimit.planModel ? "chat.planModelSwitch" : limitHandoff ? "chat.usageLimitContinuing" : "chat.usageContinuing").split("{account}");
    return (
      <div data-usage-wait="" role="status" className="flex min-w-0 items-center gap-2 py-0.5 text-[12px] leading-4 text-ink-secondary">
        <span aria-hidden="true" data-usage-wait-rule="left" className="h-px min-w-3 flex-1" />
        <span className="inline-flex min-w-0 max-w-full items-center justify-center gap-1.5 rounded-full border border-hairline/68 bg-app px-3 py-1">
          {driverKind && (
            <span data-handoff-provider={driverKind} aria-hidden="true" className="inline-flex size-3.5 shrink-0 items-center justify-center empty:hidden">
              <ProviderBrandMark driverKind={driverKind} size={14} className="fill-current" fallback={false} />
            </span>
          )}
          <span className={limitHandoff ? "flex min-w-0 whitespace-pre [&_strong]:truncate" : "min-w-0 text-center [overflow-wrap:anywhere]"}>
            {where}{before}
            <strong className="font-medium text-ink" title={limitHandoff ? usageWait.account : undefined}>{usageWait.account}</strong>
            {after}
          </span>
        </span>
        <span aria-hidden="true" data-usage-wait-rule="right" className="h-px min-w-3 flex-1" />
      </div>
    );
  }
  const detailText = !usageWait && locale === "en" ? safeProviderText(message, identities) : safe;
  const details = usageLimit.planModel ? t("chat.planModel") : limitReason(detailText, reported, usageWait, locale, t, at, usageLimit.model);
  const plan = planLine(t, locale, driverKind, at, now, /\bweekly limit\b/i.test(safe));
  const openUsage = () => dispatch?.({ type: "toggleAppSettings", open: true, section: "usage" });
  if (dismissed || (onDismiss && driverKind)) {
    const controls = (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-5 text-ink-secondary [&_details]:mt-0 [&_details[open]]:w-full">
        <ErrorDetails raw={details} data-engine-details-body="" />
        {!usageWait && !usageLimit.planModel && onRetry && <button type="button" className="hover:text-ink hover:underline" onClick={onRetry} disabled={retryDisabled}>{t("composer.retry")}</button>}
        {(dismissed || chooser) && <button type="button" data-all-usage="" onClick={openUsage} className="hover:text-ink hover:underline">{t("usage.wait.allUsage")}</button>}
      </div>
    );
    if (!onDismiss || !driverKind) return controls;
    const engine = ENGINE.get(driverKind) ?? t("limitNotice.thisAi");
    const reason = usageLimit.planModel ? t("chat.planModel") : usageWait ? t("chat.usageWaitManual")
      : usageLimit.model ? t("limitNotice.model", { engine })
      : plan.back ? plan.text : t("limitNotice.plan", { engine });
    return (
      <ChatNoticeBar driverKind={driverKind} onDismiss={onDismiss}
        action={chooser || <button type="button" data-all-usage="" className={ENGINE_GUIDE_BUTTON} onClick={openUsage}>{t("usage.wait.allUsage")}</button>}>
        {reason}
        {(usageWait || usageLimit.model) && at != null && at > now && <> {t("usage.desk.resetsAt", { time: clockFormat(locale).format(at) })}</>}
        {controls}
      </ChatNoticeBar>
    );
  }
  return (
    <div className="animate-fade-in flex justify-start">
      <div data-usage-wait="" className="w-fit max-w-[min(42rem,78%)] rounded-xl border border-hairline/50 bg-inset px-3.5 py-2.5 text-[13.5px] text-ink">
        <div className="flex items-start gap-2">
          <Gauge size={15} className="mt-0.5 shrink-0 text-warning" />
          <span className="min-w-0 break-words">
            {where}
            {usageLimit.planModel ? t("chat.planModel") : !usageWait ? <><span className="font-semibold">{t("chat.usageLimit")}</span>{" "}{usageLimit.model ? <>{t("chat.usageLimitModelBody")}{reset && <> {t(reset.key, reset.vars)}</>}</> : <>{plan.text}{plan.back && <> {t("limitNotice.switchUntil")}</>}</>}</>
              : waiting ? <span>{t(!time ? "chat.usageWaitUnknown" : usageWait.weekly ? "chat.usageWaitWeekly" : "chat.usageWaitAt", { time })}</span>
                : <span>{t(usageWait.state === "manual" ? "chat.usageWaitManual" : "usage.limits.checkLimit")}</span>}
            {waiting && usageWait.cancelable && <> · <button className="underline" onClick={() => void api(`/api/bots/${botId}/usage-wait/${usageWait.id}/cancel`, { method: "POST" }).catch(() => {})}>{t("chat.cancelQueuedAction")}</button></>}
            <ErrorDetails raw={details} data-engine-details-body="" />
          </span>
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-[23px] text-[12.5px] text-ink-secondary">
          {!usageWait && !usageLimit.planModel && onRetry && (
            <button onClick={onRetry} disabled={retryDisabled}
              className={`${CARD_BUTTON} flex items-center gap-1.5 border border-warning/30 px-2.5 py-1 text-ink hover:bg-warning/15 disabled:pointer-events-none disabled:opacity-50`}>
              <RefreshCw size={12} /> {t("composer.retry")}
            </button>
          )}
          {dispatch && (
            <button type="button" data-all-usage="" onClick={openUsage}
              className="inline-flex items-center gap-0.5 hover:text-ink [@media(pointer:coarse)]:-my-[13px] [@media(pointer:coarse)]:py-[13px]">
              {t("usage.wait.allUsage")}<ChevronRight size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
