// Auto-update popup — a small card floating bottom-left, driven by the
// preload's updater bridge. Renders nothing in the browser/dev (no bridge)
// and while idle/checking; appears only when actionable: an update to
// download, a download in progress, a restart to apply, or an error.
import { useEffect, useState } from "react";
import { ArrowDownToLine, Loader2, RefreshCw, X } from "lucide-react";
import { useUpdaterState } from "@/lib/updater";
import { cn } from "@/lib/cn";
import { useI18n, type Translate } from "@/lib/i18n";
import { isTransientUpdateError } from "../../shared/update-error.mjs";
import { trackUpdate } from "@/lib/usage-stats";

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

export function UpdateBanner() {
  const { t } = useI18n();
  const s = useUpdaterState();
  // dismissal is per status+version, so the popup returns for the next
  // update (and when an available one finishes downloading)
  const [dismissed, setDismissed] = useState<string | null>(null);
  // A click has to go renderer → main → broadcast before the real status
  // arrives. Latch the pressed button as busy on the same frame so it greys
  // out immediately; the incoming status clears the latch.
  const [pending, setPending] = useState<"download" | "install" | "check" | null>(null);
  const status = s?.status;
  useEffect(() => setPending(null), [status]);

  if (!s || s.status === "idle" || s.status === "checking") return null;
  const key = `${s.status}:${s.version ?? ""}`;
  if (dismissed === key) return null;
  const updater = window.ogb!.updater!;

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
        : s.status === "downloaded"
          ? t("update.restartToFinish")
          : installing
            ? t("update.willReopen")
            : friendlyError(t, s.message);

  return (
    <div className="animate-pop-in fixed bottom-4 left-4 z-50 w-[300px] rounded-xl border border-hairline/40 bg-panel p-3.5 shadow-2xl shadow-black/50">
      <div className="flex items-start gap-2.5">
        {/* the app's own icon, as the tab and the pairing page show it */}
        <img data-update-logo src="/app-icon.svg?v=2" alt="" width={28} height={28} draggable={false} className="mt-0.5 block size-7 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-semibold text-ink">{title}</div>
          <div className="mt-0.5 text-[12.5px] text-ink-secondary">
            {subtitle}
          </div>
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
                  <RefreshCw size={13} /> {t("settings.updates.restart")}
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
            onClick={() => setDismissed(key)}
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
