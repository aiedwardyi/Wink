// The quota subview of a chat error row: today's wait states and the engine's own words, cleaned, then a link to Usage.
import { ArrowLeftRight, ChevronRight, Gauge, RefreshCw } from "lucide-react";
import type { UsageWaitView } from "../../server/limit-wait-store";
import { accountReady, usageAccount } from "@/lib/accounts";
import { api, useOptionalStoreDispatch, type InstanceInfo } from "@/state/store";
import { useI18n } from "@/lib/i18n";
import { engineName } from "@/lib/no-reply";
import { safeProviderText } from "@/lib/safe-provider-text";
import { usageLimitReset } from "@/lib/usage";
import { useNow } from "./PlanUsageBar";

const LONG_WAIT_MS = 5 * 60 * 60_000;

/** When a spent window on this account lifts; null while none is spent or none says. */
function spentUntil(account: InstanceInfo | undefined, now: number): number | null {
  const ends = (account?.rateLimits?.windows ?? []).filter((window) => window.usedPercent >= 100 && window.resetsAt !== null && window.resetsAt > now).map((window) => window.resetsAt!);
  return ends.length ? Math.max(...ends) : null;
}

export function UsageWaitCard({ message, botId, usageLimit, usageWait, onRetry, retryDisabled, identities = [], instances = [], engineId, onSwitch }: {
  message: string;
  /** Every known account identity, scrubbed from the engine's words with any email shape. */
  identities?: readonly (string | undefined)[];
  botId: string;
  usageLimit: { resetsAt: number | null; model?: boolean; instanceId?: string };
  usageWait?: UsageWaitView;
  onRetry?: () => void;
  retryDisabled?: boolean;
  instances?: InstanceInfo[];
  /** The bot's engine, for a card saved before it named its account. */
  engineId?: string;
  onSwitch?: () => void;
}) {
  const { t, locale } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  const now = useNow();
  const reset = !usageWait ? usageLimitReset(usageLimit.resetsAt, now) : null;
  const waiting = usageWait?.state === "waiting";
  const time = usageWait?.resumesAt == null ? "" : new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...(usageWait.weekly ? { weekday: "short" } : {}) }).format(usageWait.resumesAt);
  const details = safeProviderText(message, identities);
  const limited = usageAccount(instances, usageLimit.instanceId ?? engineId ?? "");
  const engine = engineName(limited?.driverKind);
  const back = [usageWait?.resumesAt, usageLimit.resetsAt, spentUntil(limited, now)].find((at): at is number => at != null && at > now) ?? null;
  const when = (at: number) => new Intl.DateTimeFormat(locale, { month: locale === "en" ? "short" : "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);
  // The engine's words are English: other locales lead with Wink's own line instead.
  const lead = locale !== "en" && engine
    ? usageLimit.model ? t("chat.usageLimitModelBody") : back ? t("chat.usageLimitLeadAt", { engine, time: when(back) }) : t("chat.usageLimitLead", { engine })
    : null;
  const others = instances.filter((instance) => instance.instanceId !== limited?.instanceId && engineName(instance.driverKind) && accountReady(instance));
  const room = [...new Set(others.filter((instance) => spentUntil(instance, now) === null).map((instance) => {
    const name = engineName(instance.driverKind)!;
    return instance.driverKind === limited?.driverKind ? t("chat.usageOtherAccount", { engine: name }) : name;
  }))];
  const soonest = [back, ...others.map((instance) => spentUntil(instance, now))].filter((at): at is number => at !== null);
  const switchable = Boolean(onSwitch) && (usageWait?.weekly === true || (back !== null && back - now > LONG_WAIT_MS));
  const cancel = waiting && usageWait.cancelable && <> · <button className="underline" onClick={() => void api(`/api/bots/${botId}/usage-wait/${usageWait.id}/cancel`, { method: "POST" }).catch(() => {})}>{t("chat.cancelQueuedAction")}</button></>;
  return (
    <div className="animate-fade-in flex justify-start">
      <div data-usage-wait="" className="w-fit max-w-[min(42rem,78%)] rounded-xl border border-hairline/50 bg-inset px-3.5 py-2.5 text-[13.5px] text-ink">
        <div className="flex items-start gap-2">
          <Gauge size={15} className="mt-0.5 shrink-0 text-warning" />
          {lead ? (
            <span data-usage-lead="" className="min-w-0 break-words">
              {lead}
              {waiting ? <span className="mt-1 block text-[12px] text-ink-secondary">{t("chat.usageWaitAuto")}{cancel}</span>
                : usageWait?.state === "manual" ? <span className="mt-1 block text-[12px] text-ink-secondary">{t("chat.usageWaitAfter")}</span> : null}
            </span>
          ) : (
            <span className="min-w-0 break-words">
              {!usageWait ? <><span className="font-semibold">{t("chat.usageLimit")}</span>{" "}{t(usageLimit.model ? "chat.usageLimitModelBody" : "chat.usageLimitBody")}{reset && <> {t(reset.key, reset.vars)}</>}</>
                : waiting ? <span>{t(!time ? "chat.usageWaitUnknown" : usageWait.weekly ? "chat.usageWaitWeekly" : "chat.usageWaitAt", { time })}</span>
                  : usageWait.state === "manual" ? <span>{t("chat.usageWaitManual")}</span> : null}
              {cancel}
              {details && <span data-engine-details-body="" className="mt-1 block break-words text-[12px] text-ink-secondary">{details}</span>}
            </span>
          )}
        </div>
        {switchable && (
          <div data-usage-room="" className="mt-1 pl-[23px] text-[12px] text-ink-secondary">
            {room.length ? t("chat.usageRoomLeft", { engines: room.join(", ") }) : soonest.length ? t("chat.usageRoomNoneAt", { time: when(Math.min(...soonest)) }) : t("chat.usageRoomNone")}
          </div>
        )}
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-[23px] text-[12.5px] text-ink-secondary">
          {!usageWait && onRetry && (
            <button onClick={onRetry} disabled={retryDisabled}
              className="flex items-center gap-1.5 rounded-full border border-warning/30 px-2.5 py-1 text-ink hover:bg-warning/15 disabled:pointer-events-none disabled:opacity-50">
              <RefreshCw size={12} /> {t("composer.retry")}
            </button>
          )}
          {switchable && room.length > 0 && (
            <button type="button" data-usage-switch="" onClick={onSwitch}
              className="flex items-center gap-1.5 rounded-full border border-warning/30 px-2.5 py-1 text-ink hover:bg-warning/15">
              <ArrowLeftRight size={12} /> {t("activity.switchModel")}
            </button>
          )}
          {dispatch && (
            <button type="button" data-all-usage="" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })}
              className="inline-flex items-center gap-0.5 hover:text-ink [@media(pointer:coarse)]:-my-[13px] [@media(pointer:coarse)]:py-[13px]">
              {t("usage.wait.allUsage")}<ChevronRight size={13} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
