// AI app update cards in Wink's own update popup spot (UpdateBanner), and the
// Connections Update button for Settings > Usage.
import type { ReactNode } from "react";
import { ArrowDownToLine, Check, Loader2, X } from "lucide-react";
import type { UpdateFailure } from "../../shared/provider-update";
import { aiUpdateKey, closeRound, hideUpdates, reloadAfterUpdate, runAiUpdates, useAiUpdates, type AiUpdate } from "@/lib/ai-updates";
import { trackButton } from "@/lib/usage-stats";
import { CARD_BUTTON, PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { localeTag, useI18n, type MessageKey, type Translate } from "@/lib/i18n";
import { useBarTip } from "./BarTip";
import { OrbitMark } from "./OrbitRing";
import { ProviderBrandMark } from "./ProviderIcons";
import { ProviderUpdateAction } from "./ProviderUpdateAction";
import { UpdateCard } from "./UpdateCard";

// UpdateBanner's own buttons.
const PRIMARY = cn(PRIMARY_BUTTON, CARD_BUTTON, "flex flex-1 items-center justify-center gap-1.5 py-1.5 text-[13px] font-medium disabled:cursor-default disabled:bg-control disabled:text-ink-secondary");
const NEUTRAL = cn(CARD_BUTTON, "flex flex-1 items-center justify-center gap-1.5 bg-control py-1.5 text-[13px] text-ink hover:bg-raised-hover");
const LATER = cn(CARD_BUTTON, "px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink");
const CLOSE = "shrink-0 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink";

function Head({ icon, title, subtitle, onClose }: { icon?: ReactNode; title: string; subtitle: string; onClose?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex items-start gap-2.5">
      {icon}
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-semibold text-ink">{title}</div>
        <div className="mt-0.5 text-[12.5px] text-ink-secondary">{subtitle}</div>
      </div>
      {onClose && (
        <button type="button" onClick={onClose} className={CLOSE} title={t("update.dismiss")}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}

/** An update's bar: its percent, or without one a stretch that keeps passing by, over a full bar once the download is in. */
export function UpdateBar({ percent, full }: { percent?: number | null; full?: boolean }) {
  const moving = full || percent == null;
  // The keys keep the known bar from sliding back from the width of the moving one.
  return (
    <div
      role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={moving ? undefined : Math.round(percent)}
      className={cn("mt-2.5 h-1 overflow-hidden rounded-full", full ? "bg-accent/40" : "bg-control")}
    >
      {moving ? (
        // Without motion a dimmed full bar, beside words that say it is working; a still part of a bar reads as stuck.
        <div key="moving" className="h-full w-2/5 animate-bar-sweep rounded-full bg-accent motion-reduce:w-full motion-reduce:animate-none motion-reduce:opacity-50" />
      ) : (
        <div key="known" className="h-full rounded-full bg-accent transition-[width]" style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
      )}
    </div>
  );
}

export const UPDATE_REASONS = {
  space: "update.ai.noSpace", offline: "update.ai.offline", stopped: "update.ai.stopped", blocked: "update.ai.blocked",
} as const satisfies Record<UpdateFailure, MessageKey>;

/** Why it failed when known, then that the version in use still works. */
const failedNote = (t: Translate, reason: UpdateFailure | undefined, note: string) => (reason ? `${t(UPDATE_REASONS[reason])} ${note}` : note);

function progressText(t: Translate, { stage, percent }: AiUpdate) {
  if (stage === "install") return t("update.ai.installing");
  if (percent !== undefined) return `${Math.round(percent)}%`;
  return stage === "download" ? t("update.startingDownload") : t("engines.updating");
}

/** One AI's update: available, updating, done or failed. */
export function AiUpdateCard({ update }: { update: AiUpdate }) {
  const { t } = useI18n();
  const { name, from, to, phase } = update;
  const later = () => hideUpdates([aiUpdateKey(update)]);
  const close = phase === "updating" || phase === "done" ? closeRound : later;
  const [title, subtitle] =
    phase === "available" ? [t("update.ai.available", { name, version: to }), t("update.ai.availableNote")]
      : phase === "updating" ? [t("update.ai.updating", { name, version: to }), progressText(t, update)]
        : phase === "done" ? [t("update.ai.done", { name }), t("update.ai.doneNote", { version: to })]
          : [t("update.ai.failed", { name }), failedNote(t, update.reason, t("update.ai.failedNote", { name, version: from }))];
  return (
    <UpdateCard about={`${aiUpdateKey(update)}:${phase}`} data-ai-update={phase} close={close}>
      <Head
        icon={<span data-update-logo="" className="mt-0.5 flex size-7 shrink-0 items-center justify-center"><ProviderBrandMark driverKind={update.kind} size={24} /></span>}
        title={title}
        subtitle={subtitle}
        onClose={close}
      />
      {phase === "updating" && (
        <>
          <UpdateBar percent={update.percent} full={update.stage === "install"} />
          <div className="mt-2 text-[12px] text-ink-secondary">{t("update.ai.updatingNote")}</div>
        </>
      )}
      {(phase === "available" || phase === "failed") && (
        <div className="mt-2.5 flex gap-2">
          {phase === "available" ? (
            <button type="button" onClick={() => void runAiUpdates([update])} className={PRIMARY}>
              <ArrowDownToLine size={13} /> {t("engines.update")}
            </button>
          ) : (
            <button type="button" onClick={() => void runAiUpdates([update])} className={NEUTRAL}>{t("onboarding.tryAgain")}</button>
          )}
          <button type="button" onClick={later} className={LATER}>{t("update.later")}</button>
        </div>
      )}
    </UpdateCard>
  );
}

function UpdateIcons({ updates, wink }: { updates: AiUpdate[]; wink?: string }) {
  const { t } = useI18n();
  const tip = useBarTip();
  const states = updates.map((each) => ({
    ...each, percent: each.stage === "install" ? undefined : each.percent,
    state: each.phase === "updating" ? progressText(t, each) : each.phase === "failed" && each.reason ? t(UPDATE_REASONS[each.reason]) : "",
  }));
  const items = wink ? [{ kind: "wink", name: "Wink", to: wink, phase: "available", percent: undefined, state: "" }, ...states] : states;
  return (
    <ul className="mt-2.5 flex gap-2">
      {items.map(({ kind, name, to, phase, percent, state }) => {
        const label = state ? `${name} ${to}: ${state}` : `${name} ${to}`;
        const icon = (
          <span className="flex size-8 items-center justify-center rounded-full bg-control">
            {kind === "wink" ? <img src="/app-icon.svg?v=2" alt="" width={18} height={18} draggable={false} /> : <ProviderBrandMark driverKind={kind} size={18} />}
          </span>
        );
        return (
          <li key={kind} className="flex flex-col items-center gap-1">
            <span
              role="img" tabIndex={0} aria-label={label} aria-busy={phase === "updating"}
              className="relative flex rounded-full motion-reduce:aria-busy:ring-2 motion-reduce:aria-busy:ring-accent"
              {...tip.props(label)}
            >
              {phase === "updating" ? <OrbitMark>{icon}</OrbitMark> : icon}
              {phase === "failed" && <span className="absolute right-0 top-0 size-2 rounded-full bg-danger ring-2 ring-panel" />}
              {phase === "done" && <span className="absolute -right-0.5 -top-0.5 flex size-3 items-center justify-center rounded-full bg-success text-panel ring-2 ring-panel"><Check size={9} strokeWidth={3} aria-hidden="true" /></span>}
            </span>
            {phase === "updating" && percent !== undefined && <span aria-hidden="true" className="text-[11px] tabular-nums text-ink-secondary">{Math.round(percent)}%</span>}
          </li>
        );
      })}
      {tip.node}
    </ul>
  );
}

/** Every waiting update in one card: Wink first, then each AI; busy while a round of several AIs updates. */
export function UpdateListCard({ updates, wink, busy, onUpdateAll, onLater }: {
  updates: AiUpdate[]; wink?: string; busy?: boolean; onUpdateAll: () => void; onLater: () => void;
}) {
  const { t } = useI18n();
  const count = updates.length + (wink ? 1 : 0);
  return (
    <UpdateCard about={[busy ? "busy" : wink, ...updates.map(aiUpdateKey)].join()} data-ai-update="list" close={onLater}>
      <Head title={t("update.many", { count })} subtitle={t(busy ? "update.ai.updatingNote" : "update.manyNote")} onClose={onLater} />
      <UpdateIcons updates={updates} wink={wink} />
      <div className="mt-2.5 flex gap-2">
        <button type="button" onClick={onUpdateAll} disabled={busy} className={PRIMARY}>
          {busy ? <><Loader2 size={13} className="animate-spin" /> {t("engines.updating")}</> : <><ArrowDownToLine size={13} /> {t("update.updateAll")}</>}
        </button>
        {!busy && <button type="button" onClick={() => { if (wink !== undefined) trackButton("update-later", wink, "ok"); onLater(); }} className={LATER}>{t("update.later")}</button>}
      </div>
    </UpdateCard>
  );
}

export function UpdatesEndCard({ updates }: { updates: AiUpdate[] }) {
  const { t, locale } = useI18n();
  const failed = updates.filter((each) => each.phase === "failed");
  if (!failed.length) {
    return (
      <UpdateCard about="done" data-ai-update="done" close={closeRound}>
        <Head title={t("update.allDone")} subtitle={t("update.allDoneNote")} onClose={closeRound} />
        <UpdateIcons updates={updates} />
      </UpdateCard>
    );
  }
  const later = () => hideUpdates(failed.map(aiUpdateKey));
  const names = new Intl.ListFormat(localeTag(locale), { type: "conjunction" }).format(failed.map((each) => each.name));
  const reason = failed.every((each) => each.reason === failed[0].reason) ? failed[0].reason : undefined;
  const note = failedNote(t, reason, failed.length === 1 ? t("update.ai.failedNote", { name: names, version: failed[0].from }) : t("update.manyFailedNote"));
  return (
    <UpdateCard about={failed.map(aiUpdateKey).join()} data-ai-update="failed" close={later}>
      <Head title={t("update.ai.failed", { name: names })} subtitle={note} onClose={later} />
      <UpdateIcons updates={updates} />
      <div className="mt-2.5 flex gap-2">
        <button type="button" onClick={() => void runAiUpdates(failed)} className={NEUTRAL}>{t("onboarding.tryAgain")}</button>
        <button type="button" onClick={later} className={LATER}>{t("update.later")}</button>
      </div>
    </UpdateCard>
  );
}

/** Usage keeps a Settings result until the next check clears it. */
export function UsageUpdateAction({ kind }: { kind: string }) {
  const { updates, round } = useAiUpdates();
  const update = updates.find((each) => each.kind === kind);
  if (!window.ogb || !update || (update.phase === "done" && round?.kinds.includes(kind))) return null;
  return (
    <span data-usage-update="" className="-my-1 flex shrink-0 items-center text-[12px] text-ink-secondary">
      {update.phase === "done" ? <span role="status">v{update.to}</span> : <ProviderUpdateAction instance={update.instance} reload={reloadAfterUpdate} />}
    </span>
  );
}
