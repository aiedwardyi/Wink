import { useRef, useState, useSyncExternalStore } from "react";
import { LoaderCircle, Pause, Play, X } from "lucide-react";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { useI18n } from "@/lib/i18n";
import { closeReading, currentReading, pauseReading, playReading, resumeReading, seekReading, subscribeReading, type Reading } from "@/lib/tts/reading";

function timeAt(track: HTMLElement, clientX: number, duration: number) {
  const rect = track.getBoundingClientRect();
  if (!(rect.width > 0 && duration > 0)) return 0;
  return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * duration;
}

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
  const [drag, setDrag] = useState<number>();
  const pointer = useRef<number | null>(null);
  const handled = useRef(false);
  if (!state) return null;
  const { name, duration, position, ready, waiting, paused, progress, error } = state;
  const seekable = Boolean(ready && duration > 0);
  const shown = seekable && drag !== undefined ? drag : position;
  const left = Math.max(0, Math.ceil(duration - shown));
  const percent = ready && duration ? Math.min(100, shown / duration * 100) : progress;
  const action = t(paused ? "reading.play" : "reading.pause");
  const Icon = paused ? Play : Pause;
  return (
    <div className="relative z-30 mx-5 h-0 shrink-0">
      <div data-play-bar="" className="mx-auto flex min-h-12 max-w-3xl items-center gap-3 rounded-[18px] border border-hairline/50 bg-raised px-2 py-1.5 text-ink shadow-lg">
        {error ? <span role="alert" className="flex-1 px-2 text-[13px]">{t(`reading.${error}`)}</span> : (
          <>
            <button type="button" onClick={paused ? resumeReading : pauseReading} aria-label={action} title={action}
              className={`flex size-[34px] shrink-0 items-center justify-center rounded-full ${PRIMARY_BUTTON}`}>
              {(ready && !waiting) || paused ? <Icon size={14} fill="currentColor" /> : <LoaderCircle size={17} className="animate-spin" />}
            </button>
            <span className="max-w-[48%] truncate text-[14px] font-semibold" aria-live="polite">
              {ready ? name : t(progress === undefined || progress === 100 ? "reading.loading" : "reading.getting")}
            </span>
            <div role="slider" tabIndex={seekable ? 0 : -1} aria-label={t("reading.seek")}
              aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(shown)} aria-disabled={!seekable}
              onPointerDown={(e) => {
                if (!seekable || (e.pointerType === "mouse" && e.button !== 0)) return;
                pointer.current = e.pointerId;
                handled.current = true;
                try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
                setDrag(timeAt(e.currentTarget, e.clientX, duration));
              }}
              onPointerMove={(e) => {
                if (pointer.current !== e.pointerId || !seekable) return;
                setDrag(timeAt(e.currentTarget, e.clientX, duration));
              }}
              onPointerUp={(e) => {
                if (pointer.current !== e.pointerId) return;
                pointer.current = null;
                const target = timeAt(e.currentTarget, e.clientX, duration);
                setDrag(undefined);
                seekReading(target);
              }}
              onPointerCancel={(e) => {
                if (pointer.current !== e.pointerId) return;
                pointer.current = null;
                handled.current = false;
                setDrag(undefined);
              }}
              onClick={(e) => {
                if (handled.current) { handled.current = false; return; }
                if (!seekable) return;
                seekReading(timeAt(e.currentTarget, e.clientX, duration));
              }}
              onKeyDown={(e) => {
                if (!seekable) return;
                const step = e.key === "ArrowRight" ? 5 : e.key === "ArrowLeft" ? -5
                  : e.key === "PageUp" ? 10 : e.key === "PageDown" ? -10 : 0;
                const next = step ? shown + step : e.key === "Home" ? 0 : e.key === "End" ? duration : undefined;
                if (next === undefined) return;
                e.preventDefault();
                seekReading(next);
              }}
              className={`flex h-8 min-w-6 flex-1 items-center ${seekable ? "cursor-pointer touch-none select-none" : "pointer-events-none"}`}>
              <span className="h-[3px] w-full overflow-hidden rounded-full bg-ink/20">
                <span className={percent === undefined ? "block h-full w-1/3 animate-pulse rounded-full bg-accent" : "block h-full rounded-full bg-accent"}
                  style={percent === undefined ? undefined : { width: percent + "%" }} />
              </span>
            </div>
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
