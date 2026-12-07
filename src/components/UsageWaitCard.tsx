// The quota subview of a chat error row: today's wait states and the engine's own words, cleaned, then a link to Usage.
import { ArrowLeftRight, ChevronRight, Gauge, RefreshCw } from "lucide-react";
import type { UsageWaitView } from "../../server/limit-wait-store";
import { accountName, accountReady, accountTakes, usageAccount } from "@/lib/accounts";
import { cn } from "@/lib/cn";
import { pickerRows } from "@/lib/cross-model-picker";
import { api, useOptionalStoreDispatch, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import { useI18n } from "@/lib/i18n";
import { engineName } from "@/lib/no-reply";
import { safeProviderText } from "@/lib/safe-provider-text";
import { usageLimitReset } from "@/lib/usage";
import { exhaustedWindow } from "../../server/drivers/rate-limits.ts";
import { mainSelections } from "../../shared/model-effort.ts";
import { useNow } from "./PlanUsageBar";

const LONG_WAIT_MS = 5 * 60 * 60_000;

/** When a spent window on this account lifts; null while none is spent or none says. */
function spentUntil(account: InstanceInfo | undefined, now: number): number | null {
  const ends = (account?.rateLimits?.windows ?? []).filter((window) => window.usedPercent >= 100 && window.resetsAt !== null && window.resetsAt > now).map((window) => window.resetsAt!);
  return ends.length ? Math.max(...ends) : null;
}

const peak = (account: InstanceInfo) => Math.max(0, ...(account.rateLimits?.windows ?? []).map((window) => window.usedPercent));

export function UsageWaitCard({ message, botId, usageLimit, usageWait, onRetry, retryDisabled, identities = [], instances = [], engineId, selection, bots = [], onSwitch }: {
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
  /** The held send's model and effort, which another account must offer to take the rerun. */
  selection?: ModelSelection;
  /** Every bot, whose visible selections on this profile Main's route makes a new Main take too. */
  bots?: readonly Pick<Bot, "hidden" | "modelSelection" | "pendingModelSelection">[];
  /** With an account: move to that account of the same engine; without: open the model picker. */
  onSwitch?: (account?: InstanceInfo) => void;
}) {
  const { t, locale } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  const now = useNow();
  const reset = !usageWait ? usageLimitReset(usageLimit.resetsAt, now) : null;
  const waiting = usageWait?.state === "waiting";
  const time = usageWait?.resumesAt == null ? "" : new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", ...(usageWait.weekly ? { weekday: "short" } : {}) }).format(usageWait.resumesAt);
  // The card has no links of its own and its own lines say when the plan is back, so a provider sentence carrying a link is dropped.
  const details = safeProviderText(message, identities).split(/(?<=[.!?])\s+/).filter((sentence) => !/https?:\/\/|\bwww\./i.test(sentence)).join(" ");
  const limited = usageAccount(instances, usageLimit.instanceId ?? engineId ?? "");
  const engine = engineName(limited?.driverKind);
  const account = (driverKind: string) => accountName(driverKind, t);
  const back = [usageWait?.resumesAt, usageLimit.resetsAt, spentUntil(limited, now)].find((at): at is number => at != null && at > now) ?? null;
  const when = (at: number) => new Intl.DateTimeFormat(locale, { month: locale === "en" ? "short" : "long", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }).format(at);
  // The engine's words are English: other locales lead with Wink's own line instead.
  const lead = locale !== "en" && engine
    ? usageLimit.model ? t("chat.usageLimitModelBody") : back ? t("chat.usageLimitLeadAt", { engine: account(limited!.driverKind), time: when(back) }) : t("chat.usageLimitLead", { engine: account(limited!.driverKind) })
    : null;
  const group = limited?.accountOf ?? limited?.instanceId;
  // Another engine counts only the Main its picker row runs on, and only while that row has a model to pick.
  const routed = new Set(pickerRows(instances, selection ?? { instanceId: "", model: "" }).filter((row) => row.cells.some((cell) => !cell.offList))
    .map((row) => usageAccount(instances, row.instance.instanceId)?.instanceId));
  const held = [...(selection ? [selection] : []), ...mainSelections(bots, group ?? "").map(([, shown]) => shown)];
  // Same engine counts only this engine's own accounts that can run the held model and every visible chat's on this profile, the ones Main can move to.
  const others = instances.filter((instance) => instance.instanceId !== limited?.instanceId && engineName(instance.driverKind) && accountReady(instance)
    && (instance.driverKind === limited?.driverKind ? instance.accountOf === group && held.every((shown) => accountTakes(instance, shown)) : routed.has(instance.instanceId)));
  const open = others.filter((instance) => !exhaustedWindow(instance.rateLimits?.windows, now));
  const spare = open.filter((instance) => instance.driverKind === limited?.driverKind).sort((a, b) => peak(a) - peak(b))[0];
  const room = [...new Set(open.map((instance) => instance.driverKind === limited?.driverKind ? t("chat.usageOtherAccount", { account: account(instance.driverKind) }) : account(instance.driverKind)))];
  const soonest = [back, ...others.map((instance) => spentUntil(instance, now))].filter((at): at is number => at !== null);
  const switchable = Boolean(onSwitch) && (usageWait?.weekly === true || (back !== null && back - now > LONG_WAIT_MS));
  const offer = switchable && room.length > 0;
  const dim = "mt-1 block text-balance text-[12px] text-ink-secondary";
  return (
    <div className="animate-fade-in flex justify-start">
      <div data-usage-wait="" className="w-fit max-w-[min(42rem,78%)] max-sm:max-w-full rounded-xl border border-hairline/50 bg-inset px-3.5 py-2.5 text-[13.5px] text-ink">
        <div className="flex items-start gap-2">
          <Gauge size={15} className="mt-0.5 shrink-0 text-warning" />
          <div className={cn("min-w-0", locale === "ko" && "break-keep")}>
            {lead ? (
              <span data-usage-lead="" className="block break-words text-balance">{lead}</span>
            ) : (
              <span className="block break-words">
                {!usageWait ? <><span className="font-semibold">{t("chat.usageLimit")}</span>{" "}{t(usageLimit.model ? "chat.usageLimitModelBody" : "chat.usageLimitBody")}{reset && <> {t(reset.key, reset.vars)}</>}</>
                  : waiting ? <span>{t(!time ? "chat.usageWaitUnknown" : usageWait.weekly ? "chat.usageWaitWeekly" : "chat.usageWaitAt", { time })}</span>
                    : usageWait.state === "manual" ? <span>{t("chat.usageWaitManual")}</span> : !details ? <span>{t("chat.usageLimit")}</span> : null}
              </span>
            )}
            {lead ? waiting ? <span className={dim}>{t("chat.usageWaitAuto")}</span> : usageWait?.state === "manual" ? <span className={dim}>{t("chat.usageWaitAfter")}</span> : null
              : details && <span data-engine-details-body="" className={cn(dim, "break-words")}>{details}</span>}
            {switchable && (offer || !room.length) && (
              <span data-usage-room="" className={dim}>
                {room.length ? t("chat.usageRoomLeft", { engines: room.map((name) => name.replaceAll(" ", "\u00a0")).join(", ") }) : soonest.length ? t("chat.usageRoomNoneAt", { time: when(Math.min(...soonest)) }) : t("chat.usageRoomNone")}
              </span>
            )}
            <div data-usage-actions="" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-secondary [@media(pointer:coarse)]:gap-y-[21px]">
              {!usageWait && onRetry && (
                <button onClick={onRetry} disabled={retryDisabled}
                  className="flex items-center gap-1.5 rounded-full border border-warning/30 px-2.5 py-1 text-ink hover:bg-warning/15 disabled:pointer-events-none disabled:opacity-50">
                  <RefreshCw size={12} /> {t("composer.retry")}
                </button>
              )}
              {offer && (
                <button type="button" data-usage-switch="" onClick={() => spare ? onSwitch!(spare) : onSwitch!()}
                  className="flex items-center gap-1.5 rounded-full border border-warning/30 px-2.5 py-1 text-ink hover:bg-warning/15">
                  <ArrowLeftRight size={12} /> {spare ? t("chat.usageUseOtherAccount", { account: account(spare.driverKind) }) : t("activity.switchModel")}
                </button>
              )}
              {waiting && usageWait.cancelable && (
                <button type="button" onClick={() => void api(`/api/bots/${botId}/usage-wait/${usageWait.id}/cancel`, { method: "POST" }).catch(() => {})}
                  className="hover:text-ink [@media(pointer:coarse)]:-my-[13px] [@media(pointer:coarse)]:py-[13px]">{t("chat.cancelQueuedAction")}</button>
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
      </div>
    </div>
  );
}
