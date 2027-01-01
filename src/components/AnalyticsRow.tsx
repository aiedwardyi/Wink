import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { api, useConnected } from "@/state/store";
import { Card, ROW_BUTTON } from "./SettingsPrimitives";
import { usageStatsSwitched, watchStatsSwitch } from "@/lib/usage-stats";
import { useWhenBack } from "@/lib/use-when-back";

// The last save, which may land after its row has closed.
let pending: { save: Promise<void>; wanted: boolean } | undefined;

export function AnalyticsRow() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [error, setError] = useState<"read" | "save" | null>(null);
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const saves = useRef(0);
  useEffect(() => watchStatsSwitch(() => setRefresh((n) => n + 1)), []);
  useEffect(() => {
    let gone = false;
    const opened = saves.current;
    const active = () => !gone && opened === saves.current;
    // Shown only: the stats on this screen learn the switch for themselves.
    const read = (waiting?: boolean) => api("/api/analytics").then((body) => {
      if (!active()) return;
      if (typeof body.enabled !== "boolean") throw new Error("Missing reporting preference");
      // Read before a save still on its way reached the PC: stale until that save settles.
      if (waiting !== undefined && body.enabled !== waiting) return;
      setEnabled(body.enabled);
      setError(null);
    }).catch(() => {
      if (!active()) return;
      setEnabled(null);
      setError("read");
    });
    const last = pending;
    const first = read(last?.wanted);
    if (last) void Promise.all([first, last.save]).then(() => { if (active()) void read(); });
    return () => { gone = true; };
  }, [refresh]);
  const readAgain = () => { setError(null); setRefresh((n) => n + 1); };
  const connected = useConnected();
  useWhenBack(connected, readAgain);
  const toggle = () => {
    if (saving || enabled === null) return;
    const wanted = !enabled;
    saves.current++;
    setSaving(true);
    const save = api("/api/analytics", { method: "PUT", body: JSON.stringify({ enabled: wanted }) }).then((body) => {
      if (body.enabled !== wanted) throw new Error("Reporting preference unconfirmed");
      setEnabled(wanted);
      usageStatsSwitched(body.capture === true, body.period);
    }).catch(() => {
      // Unconfirmed: this screen stops its stats until the PC says otherwise.
      usageStatsSwitched(false);
      setEnabled(null);
      setError("save");
    }).finally(() => setSaving(false));
    pending = { save, wanted };
    void save.then(() => { if (pending?.save === save) pending = undefined; });
  };
  return (
    <Card>
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="text-[14px] font-medium text-ink">{t("settings.errorReports.title")}</div>
          <div className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t("settings.errorReports.help")}</div>
        </div>
        {enabled !== null && <button type="button" role="switch" aria-label={t("settings.errorReports.title")} aria-checked={enabled}
          disabled={saving} onClick={toggle}
          className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${enabled ? "bg-accent" : "bg-control"} disabled:opacity-50`}>
          <span className={`absolute top-[3px] h-[18px] w-[18px] rounded-full bg-white transition-all ${enabled ? "left-[21px]" : "left-[3px]"}`} />
        </button>}
      </div>
      {error && connected && <div role="alert" className="mt-2 flex items-center justify-between gap-3 text-[12px] text-danger">
        <span>{t(error === "read" ? "settings.errorReports.readFailed" : "settings.errorReports.unconfirmed")}</span>
        <button type="button" className={ROW_BUTTON} onClick={readAgain}>{t("viewer.retry")}</button>
      </div>}
    </Card>
  );
}
