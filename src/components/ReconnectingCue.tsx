import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { relayStatusUrl } from "@/lib/devices-setup";
import { localeTag, useI18n } from "@/lib/i18n";
import { useStore } from "@/state/store";

// A woken phone or a network blip reconnects well inside this; a PC that went away does not.
const GRACE_MS = 2_000;
const ASLEEP_RECHECK_MS = 10_000;

export function useReconnectGrace(waiting: boolean) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!waiting) return setElapsed(false);
    const timer = window.setTimeout(() => setElapsed(true), GRACE_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  return waiting && elapsed;
}

export function ReconnectingCue() {
  const { t, locale } = useI18n();
  const { state } = useStore();
  const waiting = !state.connected;
  const shown = useReconnectGrace(waiting);
  const [stale, setStale] = useState(false);
  const [asleep, setAsleep] = useState<{ since?: number } | null>(null);
  useEffect(() => {
    const url = stale ? relayStatusUrl() : null;
    if (!url) return setAsleep(null);
    let alive = true;
    const check = async () => {
      try {
        const status = await (await fetch(url, { cache: "no-store", credentials: "omit" })).json();
        if (alive) setAsleep(status.online === false ? { since: typeof status.since === "number" ? status.since : undefined } : null);
      } catch {
        if (alive) setAsleep(null);
      }
    };
    void check();
    const id = window.setInterval(() => void check(), ASLEEP_RECHECK_MS);
    return () => { alive = false; window.clearInterval(id); };
  }, [stale]);
  useEffect(() => {
    setStale(false);
    if (!waiting) return;
    const stuck = window.setTimeout(() => setStale(true), 10_000);
    return () => clearTimeout(stuck);
  }, [waiting]);
  if (!shown) return null;
  if (!state.hasConnected && !stale) return <div role="status" className="mb-2 px-5 text-center text-[13px] text-ink-secondary">{t("activity.updating")}</div>;
  return (
    <div className="flex w-full flex-col items-center px-5">
      <div role="status" className="mb-2 flex items-center gap-2 rounded-full border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
        <Loader2 size={13} className="animate-spin" />
        {t("activity.reconnecting")}
      </div>
      {asleep && <p role="status" className="-mt-1 mb-2 max-w-[28rem] text-center text-[12px] text-ink-secondary">{asleep.since === undefined ? t("activity.pcAsleep") : t("activity.pcAsleepSince", { time: new Date(asleep.since).toLocaleTimeString(localeTag(locale), { hour: "2-digit", minute: "2-digit" }) })}</p>}
    </div>
  );
}
