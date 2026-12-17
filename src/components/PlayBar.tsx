import { useSyncExternalStore } from "react";
import { LoaderCircle, Pause, Play, X } from "lucide-react";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { useI18n } from "@/lib/i18n";
import { closeReading, currentReading, pauseReading, playReading, replay, resumeReading, subscribeReading, type Reading } from "@/lib/tts/reading";

export function PlayButton({ item }: { item?: Reading }) {
  const { t } = useI18n();
  if (!item) return null;
  return (
    <button type="button" aria-label={t("reading.play")} title={t("reading.play")}
      className="[@media(pointer:coarse)]:hidden rounded-md p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"
      onClick={() => playReading(item)}>
      <Play size={14} />
    </button>
  );
}

export function PlayBar() {
  const state = useSyncExternalStore(subscribeReading, currentReading, currentReading);
  const { t } = useI18n();
  if (!state) return null;
  const { name, duration, position, ready, paused, progress, error } = state;
  const left = Math.max(0, Math.ceil(duration - position));
  const percent = ready && duration ? Math.min(100, position / duration * 100) : progress;
  const action = t(paused ? "reading.play" : "reading.pause");
  const Icon = paused ? Play : Pause;
  return (
    <div className="relative z-30 mx-5 h-0 shrink-0">
      <div data-play-bar="" className="mx-auto flex min-h-12 max-w-3xl items-center gap-3 rounded-[18px] border border-hairline/50 bg-raised px-2 py-1.5 text-ink shadow-lg">
        {error ? <span role="alert" className="flex-1 px-2 text-[13px]">{t(`reading.${error}`)}</span> : (
          <>
            <button type="button" onClick={paused ? resumeReading : pauseReading} aria-label={action} title={action}
              className={`flex size-[34px] shrink-0 items-center justify-center rounded-full ${PRIMARY_BUTTON}`}>
              {ready || paused ? <Icon size={14} fill="currentColor" /> : <LoaderCircle size={17} className="animate-spin" />}
            </button>
            <span className="max-w-[48%] truncate text-[14px] font-semibold" aria-live="polite">
              {ready ? name : t(progress === undefined || progress === 100 ? "reading.loading" : "reading.getting")}
            </span>
            <button type="button" disabled={!ready} aria-label={t("reading.back")} title={t("reading.back")}
              onClick={replay} className="flex h-8 min-w-6 flex-1 items-center">
              <span className="h-[3px] w-full overflow-hidden rounded-full bg-ink/20">
                <span className={percent === undefined ? "block h-full w-1/3 animate-pulse rounded-full bg-accent" : "block h-full rounded-full bg-accent"}
                  style={percent === undefined ? undefined : { width: percent + "%" }} />
              </span>
            </button>
            <span className="text-[12px] text-ink-secondary tabular-nums">
              {ready ? Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : progress === undefined ? "" : progress + "%"}
            </span>
          </>
        )}
        <button type="button" onClick={closeReading} aria-label={t("reading.close")} title={t("reading.close")}
          className="-ml-2 flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink">
          <X size={16} />
        </button>
      </div>
    </div>
  );
}
