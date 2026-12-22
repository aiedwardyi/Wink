// Auto-update popup — a small card floating bottom-left, driven by the
// preload's updater bridge. Renders nothing in the browser/dev (no bridge)
// and while idle/checking; appears only when actionable: an update to
// download, a download in progress, a restart to apply, or an error. AI app
// updates (lib/ai-updates) share the spot, listed with Wink's when both wait.
import { useEffect, useState } from "react";
import { ArrowDownToLine, Loader2, RefreshCw, X } from "lucide-react";
import { updaterActions, useUpdaterState } from "@/lib/updater";
import { aiUpdateKey, closeRound, finishBeforeRestart, hideUpdates, runAiUpdates, useAiUpdates, winkUpdateKey } from "@/lib/ai-updates";
import { cn } from "@/lib/cn";
import { useHeadsUpChoice } from "@/lib/heads-up-gap";
import { useI18n, type Translate } from "@/lib/i18n";
import { isTransientUpdateError } from "../../shared/update-error.mjs";
import { trackButton, trackUpdate } from "@/lib/usage-stats";
import { AiUpdateCard, UPDATE_CARD, UpdateListCard, UpdatesEndCard } from "./AiUpdates";
import { ErrorDetails } from "./ErrorDetails";

export { UPDATE_CARD };

// The one action button in the card. Disabled drops the accent fill for the
// flat raised grey — the "I heard you" the click needs while the main process
// gets going.
const primaryAction =
  "flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent py-1.5 text-[13px] font-medium text-accent-ink transition-colors disabled:cursor-default disabled:bg-control disabled:text-ink-secondary";

// electron-updater surfaces failures as a whole HTTP dump, so name the cases
// that actually happen and never show the raw text.
function friendlyError(t: Translate, message?: string): string {
  if (!message) return t("update.genericError");
  if (isTransientUpdateError(message)) return t("update.unreachable");
  if (/cannot find .*\.yml|404/i.test(message))
    return t("update.nonePublished");
  return t("settings.updates.error");
}

/** What the update card shows; `due` is false when it has nothing to show. */
export function useUpdateCard() {
  const s = useUpdaterState();
  const { updates, hidden, round, failedRound } = useAiUpdates();
  const choice = useHeadsUpChoice();
  const included = (key: string) => !hidden.has(key) && (!choice || choice.updates.includes(key));
  const quiet = s?.background && (s.status === "available" || s.status === "downloading");
  const foreground = s?.status === "installing" || (s?.status === "downloading" && !quiet);
  const actionable = s && s.status !== "idle" && s.status !== "checking" && !quiet;
  const wink = actionable && (foreground || (choice?.winkWork && !s.background) || included(winkUpdateKey(s))) ? s : null;
  const winkRow = wink && (wink.status === "available" || wink.status === "downloaded") ? wink : null;
  const shown = updates.filter((each) => included(aiUpdateKey(each)));
  const waiting = shown.filter((each) => each.phase === "available");
  const inRound = round ? updates.filter((each) => round.kinds.includes(each.kind)) : [];
  const running = inRound.some((each) => each.phase === "updating");
  const card = round?.card ? inRound.filter((each) => round.card?.includes(each.kind)) : inRound;
  const cardRunning = card.some((each) => each.phase === "updating");
  const allDone = (!winkRow || running) && card.every((each) => each.phase === "done");
  const failed = shown.filter((each) => each.phase === "failed" && (!running || !round?.kinds.includes(each.kind) || round.card?.includes(each.kind)));
  const result = !round && failedRound && failed.length && failed.every((each) => failedRound.includes(each))
    ? failedRound.filter((each) => each.phase === "done" || failed.includes(each)) : [];
  const roundCard = round && (cardRunning || allDone) ? card : result;
  // Wink's own card waits while AIs update, even once their card is closed, unless it is downloading or restarting.
  const winkDue = wink !== null && (!running || wink.status === "downloading" || wink.status === "installing");
  const due = winkDue || roundCard.length + waiting.length + failed.length > 0;
  return { s, wink, winkRow, foreground, waiting, roundCard, cardRunning, running, failed, due };
}

export function UpdateBanner({ hidden: suppressed = false }: { hidden?: boolean }) {
  const { t } = useI18n();
  const { s, wink, winkRow, waiting, roundCard, cardRunning, running, failed } = useUpdateCard();
  // A click has to go renderer → main → broadcast before the real status
  // arrives. Latch the pressed button as busy on the same frame so it greys
  // out immediately; the incoming status clears the latch.
  const [pending, setPending] = useState<"download" | "install" | "check" | null>(null);
  const status = s?.status;
  useEffect(() => setPending(null), [status]);
  useEffect(() => {
    if (winkRow && !running) finishBeforeRestart();
  }, [winkRow, running]);

  if (suppressed) return null;
  // Wink's download or restart owns the card; otherwise AI updates come before Wink's error or lone row.
  if (wink?.status !== "downloading" && wink?.status !== "installing") {
    // A round's card stays put until the round ends, ahead of offers found meanwhile.
    if (roundCard.length > 1) return cardRunning ? <UpdateListCard updates={roundCard} busy onUpdateAll={() => {}} onLater={closeRound} /> : <UpdatesEndCard updates={roundCard} />;
    if (roundCard.length) return <AiUpdateCard update={roundCard[0]} />;
    if (failed.length > 1) return <UpdatesEndCard updates={failed} />;
    if (failed.length) return <AiUpdateCard update={failed[0]} />;
    if (waiting.length + (winkRow ? 1 : 0) > 1) {
      return (
        <UpdateListCard
          updates={waiting}
          wink={winkRow?.version ?? undefined}
          onUpdateAll={() => {
            // AIs update in the background; Wink's download or restart step follows in this card.
            void runAiUpdates(waiting, "all");
            if (winkRow?.status === "available") {
              trackUpdate("clicked", winkRow.version);
              void updaterActions().download();
            }
          }}
          onLater={() => {
            hideUpdates([...waiting.map(aiUpdateKey), ...(winkRow ? [winkUpdateKey(winkRow)] : [])]);
          }}
        />
      );
    }
    if (waiting.length) return <AiUpdateCard update={waiting[0]} />;
    if (running) return null;
  }
  if (!wink || !s) return null;
  const setDismissed = (key: string) => hideUpdates([key]);
  const key = winkUpdateKey(s);
  const updater = window.ogb!.updater!;
  // downloaded by itself: the card is only the restart step
  const background = s.status === "downloaded" && s.background;

  // while busy the card owns the moment: no dismissing, no second click
  const installing = s.status === "installing";
  const busy = s.status === "downloading" || installing;

  const title =
    s.status === "available"
      ? t("update.available", { version: s.version ?? "" })
      : s.status === "downloading"
        ? s.version
          ? t("update.downloading", { version: s.version })
          : t("update.downloadingGeneric")
        : background
          ? t("update.winkReady", { version: s.version ?? "" })
          : s.status === "downloaded"
          ? t("update.ready", { version: s.version ?? "" })
          : installing
            ? t("update.restarting")
            : t("update.checkFailed");
  const subtitle =
    s.status === "available"
      ? t("update.newerReady")
      : s.status === "downloading"
        ? // no percent yet means the transfer hasn't reported in — don't imply 0
          s.percent == null
          ? t("update.startingDownload")
          : `${Math.round(s.percent)}%`
        : background
          ? t("update.readyNote")
          : s.status === "downloaded"
          ? t("update.restartToFinish")
          : installing
            ? t("update.willReopen")
            : friendlyError(t, s.message);

  return (
    <div className={UPDATE_CARD}>
      <div className="flex items-start gap-2.5">
        {/* the app's own icon, as the tab and the pairing page show it */}
        <img data-update-logo src="/app-icon.svg?v=2" alt="" width={28} height={28} draggable={false} className="mt-0.5 block size-7 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold text-ink">{title}</div>
          <div className="mt-0.5 text-[12.5px] text-ink-secondary">
            {subtitle}
          </div>
          {s.status === "error" && <ErrorDetails raw={s.message} />}
        </div>
        {!busy && (
          <button
            onClick={() => setDismissed(key)}
            className="shrink-0 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink"
            title={t("update.dismiss")}
          >
            <X size={14} />
          </button>
        )}
      </div>

      {s.status === "downloading" && (
        <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-control">
          <div
            className={cn(
              "h-full rounded-full bg-accent transition-[width]",
              // before the first progress report, a sliver that breathes beats
              // a zero-width bar that looks stalled
              s.percent == null && "w-1/4 animate-pulse",
            )}
            style={s.percent == null ? undefined : { width: `${Math.min(100, Math.max(0, s.percent))}%` }}
          />
        </div>
      )}

      {installing && (
        <div className="mt-2.5 flex gap-2">
          <button
            disabled
            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-control py-1.5 text-[13px] font-medium text-ink-secondary"
          >
            <Loader2 size={13} className="animate-spin" /> {t("update.restarting")}
          </button>
        </div>
      )}

      {!busy && (
        <div className="mt-2.5 flex gap-2">
          {s.status === "available" && (
            <button
              onClick={() => {
                setPending("download");
                trackUpdate("clicked", s.version);
                void updater.download();
              }}
              disabled={pending !== null}
              className={primaryAction}
            >
              {pending === "download" ? (
                <>
                  <Loader2 size={13} className="animate-spin" /> {t("update.startingDownload")}
                </>
              ) : (
                <>
                  <ArrowDownToLine size={13} /> {t("update.download")}
                </>
              )}
            </button>
          )}
          {s.status === "downloaded" && (
            <button
              onClick={() => {
                trackButton("update-install", s.version);
                setPending("install");
                void updater.install();
              }}
              disabled={pending !== null}
              className={primaryAction}
            >
              {pending === "install" ? (
                <>
                  <Loader2 size={13} className="animate-spin" /> {t("update.restarting")}
                </>
              ) : (
                <>
                  <RefreshCw size={13} /> {t(background ? "update.restartToUpdate" : "settings.updates.restart")}
                </>
              )}
            </button>
          )}
          {s.status === "error" && (
            <button
              onClick={() => {
                setPending("check");
                void updater.check();
              }}
              disabled={pending !== null}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-control py-1.5 text-[13px] text-ink hover:bg-raised-hover disabled:text-ink-secondary disabled:hover:bg-control"
            >
              {pending === "check" ? (
                <>
                  <Loader2 size={13} className="animate-spin" /> {t("update.checking")}
                </>
              ) : (
                t("onboarding.tryAgain")
              )}
            </button>
          )}
          <button
            onClick={() => { trackButton("update-later", s.version, "ok"); setDismissed(key); }}
            disabled={pending !== null}
            className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50 disabled:hover:bg-transparent"
          >
            {t("update.later")}
          </button>
        </div>
      )}
    </div>
  );
}
