import { useEffect, useRef, useState } from "react";
import { trackButton } from "@/lib/usage-stats";
import { HardDrive, Info } from "lucide-react";

import { formatSize } from "@/lib/composer-attachments";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { reducedMotion } from "@/lib/phone-swipe";
import { formatCardSize, publishStorageReport, storageWarning } from "@/lib/storage-headsup";
import { storageReportSchema, type StorageReport } from "@/lib/storage-report";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Presence } from "@/lib/use-presence";
import { useWhenBack } from "@/lib/use-when-back";
import { api, useStore } from "@/state/store";

import { ConfirmDialog } from "./ConfirmDialog";
import { Card, ROW_BUTTON } from "./SettingsPrimitives";

type Reason = NonNullable<StorageReport["cleaned"]>["kept"][number]["reason"];

const POLL_MS = 1_500;
const REASON = {
  inUse: "settings.storage.reason.inUse",
  dirty: "settings.storage.reason.dirty",
  unpushed: "settings.storage.reason.unpushed",
  pinned: "settings.storage.reason.pinned",
  unsure: "settings.storage.reason.unsure",
} satisfies Record<Reason, MessageKey>;

/** Leftover bot folders on this PC and one Clean up that runs the auto-clean's own checks. */
export function StorageRow({ reveal = false }: { reveal?: boolean }) {
  const { t } = useI18n();
  const { state } = useStore();
  const phone = useIsPhone();
  const [report, setReport] = useState<StorageReport | null>(null);
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [rules, setRules] = useState(false);
  const [asking, setAsking] = useState(false);
  const cleanResult = useRef<ReturnType<typeof trackButton> | null>(null);
  const [asked, setAsked] = useState(0);
  const last = useRef<StorageReport | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const revealed = useRef(false);
  const show = (next: StorageReport, confirmed = false) => { last.current = next; setReport(next); publishStorageReport(next, confirmed); };
  const cleaning = report?.cleaning ?? false;
  const waiting = !report || (report.measuring && (report.at === null || report.failed));
  // A read that failed, or a measure the desktop could not finish, shows as an error rather than "Measuring…".
  const broken = failed || (!!report?.failed && !report.measuring);
  const measured = !broken && !waiting && report.at !== null;
  const empty = measured && report.total === 0;
  const busy = cleaning || !report || empty;
  if (asking && empty) setAsking(false);
  useEffect(() => {
    if (!reveal) { revealed.current = false; return; }
    if (missing || !report || revealed.current) return;
    revealed.current = true;
    rowRef.current?.parentElement?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "instant" : "smooth" });
  }, [reveal, missing, report]);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const next = storageReportSchema.parse(await api("/api/storage"));
        if (!alive) return;
        setMissing(false);
        setFailed(false);
        show(next);
        if (next.measuring || next.cleaning) timer = setTimeout(() => void load(), POLL_MS);
      } catch {
        // Only a first read that fails hides the row; a later one shows the error and asks again while work runs.
        if (!alive) return;
        if (!last.current) return setMissing(true);
        setFailed(true);
        if (last.current.measuring || last.current.cleaning) timer = setTimeout(() => void load(), POLL_MS);
      }
    };
    void load();
    return () => { alive = false; clearTimeout(timer); };
  }, [asked]);
  useWhenBack(state.connected, () => { if (missing || failed) setAsked((count) => count + 1); });
  const clean = async () => {
    if (busy) return;
    const result = cleanResult.current;
    cleanResult.current = null;
    try {
      show(storageReportSchema.parse(await api("/api/storage/clean", { method: "POST", body: JSON.stringify({ at: report.at }) })), true);
      result?.("ok");
    } catch { result?.("error"); }
    setAsked((count) => count + 1);
  };
  if (missing) return null;
  const botName = (botId: string | null) => state.bots.find((bot) => bot.id === botId)?.name ?? t("settings.storage.otherBot");
  const kept = report?.cleaned?.kept ?? [];
  const warning = !broken && !waiting && !cleaning ? storageWarning(report) : null;
  return (
    <Card>
      <div ref={rowRef} data-storage-row className="flex min-w-0 items-center justify-between gap-3 max-md:flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[14px] font-medium text-ink">
            {t("settings.storage.title")}
            <button
              type="button"
              aria-label={t("settings.storage.infoLabel")}
              aria-expanded={phone ? rules : undefined}
              title={phone ? undefined : t("settings.storage.info")}
              onClick={() => { if (phone) setRules((open) => !open); }}
              className="relative rounded p-0.5 text-ink-secondary hover:text-ink pointer-coarse:after:absolute pointer-coarse:after:-inset-3"
            >
              <Info size={13} />
            </button>
          </div>
          {report?.drive && (
            <div data-storage-free className="mt-1 text-[12px] text-ink">
              {t("settings.storage.driveFree", { free: formatCardSize(report.drive.free), total: formatCardSize(report.drive.total) })}
            </div>
          )}
          <div className={`${report?.drive ? "mt-0.5" : "mt-1"} text-[12px] text-ink-secondary`}>
            {broken ? t("settings.storage.failed")
              : waiting ? t("settings.storage.measuring")
              : empty ? t("settings.storage.nothing")
              : t("settings.storage.total", { size: formatSize(report.total) })}
          </div>
          {measured && !empty && report.bots.length > 0 && (
            <div data-storage-bots className="mt-0.5 break-words text-[12px] text-ink-secondary">
              {report.bots.map((bot) => `${botName(bot.botId)} ${formatSize(bot.bytes)}`).join(" · ")}
            </div>
          )}
        </div>
        {warning && (
          <span data-storage-warning={warning.kind} className="storage-glow ml-auto flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-warning/12 pl-2 pr-2.5 text-[12px] font-medium text-warning">
            <HardDrive size={12} aria-hidden="true" />
            {warning.kind === "big" ? t("settings.storage.gettingBig") : t("storageCard.full", { size: formatCardSize(warning.free) })}
          </span>
        )}
        <button type="button" disabled={busy} onClick={() => { cleanResult.current = trackButton("clean-up"); setAsking(true); }} className={ROW_BUTTON}>
          {t(cleaning ? "settings.storage.cleaning" : "settings.storage.clean")}
        </button>
      </div>
      <Presence open={asking}>
        {(leaving) => <ConfirmDialog closing={leaving} title={measured && !empty ? t("settings.storage.confirmTitleSize", { size: formatSize(report.total) }) : t("settings.storage.confirmTitle")}
          body={t("settings.storage.confirmBody")}
          confirmLabel={t("settings.storage.clean")} confirmDisabled={busy || leaving}
          onConfirm={() => { setAsking(false); void clean(); }} onCancel={() => { cleanResult.current?.("cancelled"); setAsking(false); }} />}
      </Presence>
      {phone && rules && <p data-storage-rules className="mt-2 whitespace-pre-line text-[12px] leading-relaxed text-ink-secondary">{t("settings.storage.info")}</p>}
      {report?.cleaned && !report.cleaning && (
        <div role="status" data-storage-cleaned className="mt-2 text-[12px] leading-relaxed text-ink-secondary">
          <div className="text-ink">{report.cleaned.freed === 0 ? t("settings.storage.nothing") : t("settings.storage.freed", { size: formatSize(report.cleaned.freed) })}</div>
          {kept.length > 0 && <div className="mt-1">{t("settings.storage.stayed")}</div>}
          {kept.map(({ reason, count, names }) => (
            <div key={reason} data-storage-reason={reason} className="break-words">
              {t(REASON[reason])} ({count}): {count > names.length ? t("settings.storage.more", { names: names.join(", "), count: count - names.length }) : names.join(", ")}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
