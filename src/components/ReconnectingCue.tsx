import { createContext, memo, useContext, useEffect, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { relayStatusUrl } from "@/lib/devices-setup";
import { localeTag, useI18n } from "@/lib/i18n";

// A woken phone or a network blip reconnects well inside this; a PC that went away does not.
const GRACE_MS = 2_000;
const ASLEEP_RECHECK_MS = 10_000;

type Asleep = { since?: number };
type Props = { connected: boolean; hasConnected: boolean; chatOpen: boolean; children?: ReactNode };
const Cue = createContext<"updating" | "reconnecting" | Asleep | null>(null);

// Chats can mount late or switch while the same live connection is still waiting.
export const ReconnectingCueProvider = memo(function ReconnectingCueProvider({ connected, hasConnected, chatOpen, children }: Props) {
  const waiting = !connected;
  const [shown, setShown] = useState(false);
  const [stale, setStale] = useState(false);
  const [asleep, setAsleep] = useState<Asleep | null>(null);
  const checkRelay = chatOpen && waiting && stale;
  useEffect(() => {
    const url = checkRelay ? relayStatusUrl() : null;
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
  }, [checkRelay]);
  useEffect(() => {
    setShown(false);
    setStale(false);
    if (!waiting) return;
    const id = window.setTimeout(() => setShown(true), GRACE_MS);
    const stuck = window.setTimeout(() => setStale(true), 10_000);
    return () => { window.clearTimeout(id); window.clearTimeout(stuck); };
  }, [waiting]);
  const cue = !waiting || !shown ? null : !hasConnected && !stale ? "updating" : asleep ?? "reconnecting";
  return <Cue.Provider value={cue}>{children}</Cue.Provider>;
});

export function ReconnectingCue() {
  const { t, locale } = useI18n();
  const cue = useContext(Cue);
  if (!cue) return null;
  if (cue === "updating") return <div role="status" className="mb-2 px-5 text-center text-[13px] text-ink-secondary">{t("activity.updating")}</div>;
  const asleep = cue !== "reconnecting" && cue;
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
