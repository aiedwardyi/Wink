import { useEffect, useRef, useState } from "react";
import { BrushCleaning, HardDrive, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { startHeadsUpGap, useHeadsUpGap } from "@/lib/heads-up-gap";
import { useI18n } from "@/lib/i18n";
import {
  formatCardSize,
  keptFolderCount,
  publishStorageReport,
  readStorageSnooze,
  snoozeStorageHeadsUp,
  storageWarning,
  subscribeStorageReport,
  wholeGb,
} from "@/lib/storage-headsup";
import { storageReportSchema, type StorageReport } from "@/lib/storage-report";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Presence } from "@/lib/use-presence";
import { api, useOptionalStoreDispatch, useStore } from "@/state/store";

import { BotAvatar } from "./Avatar";
import { ConfirmDialog } from "./ConfirmDialog";
import { UPDATE_CARD, UpdateBanner, useUpdateCard } from "./UpdateBanner";

const POLL_MS = 1_500;
const RECHECK_MS = 30 * 60_000;

const GOLD = "flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-linear-to-b from-warning/25 to-warning/12 py-1.5 text-[13px] font-medium text-warning ring-1 ring-inset ring-warning/35 hover:brightness-110";
const NEUTRAL = "flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-control py-1.5 text-[13px] text-ink hover:bg-raised-hover";
const LATER = "rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-control hover:text-ink";
const CLOSE = "shrink-0 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink";
const CHIP = "flex h-6 items-center gap-1.5 rounded-full bg-raised text-[12px] ring-1 ring-inset ring-hairline/40";

/** Who holds most of the old work: the two biggest bots by name, then +n for the rest. */
function BiggestBots({ bots }: { bots: StorageReport["bots"] }) {
  const { t } = useI18n();
  const { state } = useStore();
  const sorted = [...bots].sort((a, b) => b.bytes - a.bytes).map((each) => ({ ...each, bot: state.bots.find((bot) => bot.id === each.botId) }));
  const shown = sorted.filter((each) => each.bot).slice(0, 2);
  const rest = sorted.filter((each) => !shown.includes(each));
  if (shown.length === 0) return null;
  return (
    <div data-storage-who="" className="mt-3 flex flex-wrap items-center gap-1.5">
      {shown.map(({ bot, bytes }) => (
        <span key={bot!.id} className={cn(CHIP, "pl-1 pr-2")}>
          <BotAvatar bot={bot!} size={16} label="" />
          <span className="font-medium text-ink">{bot!.name}</span>
          <span className="tabular-nums text-ink-secondary">{formatCardSize(bytes)}</span>
        </span>
      ))}
      {rest.length > 0 && (
        <span
          title={rest.map((each) => `${each.bot?.name ?? t("settings.storage.otherBot")} ${formatCardSize(each.bytes)}`).join(" · ")}
          className={cn(CHIP, "px-2 tabular-nums text-ink-secondary")}
        >
          +{rest.length}
        </span>
      )}
    </div>
  );
}

/** Desktop-only storage heads-up card; waits while UpdateBanner has a card to show, then holds its spot until closed. */
export function StorageHeadsUp() {
  const { t } = useI18n();
  const dispatch = useOptionalStoreDispatch();
  const { s: updater, due: updateDue } = useUpdateCard();
  const gap = useHeadsUpGap();
  const phone = useIsPhone();
  const desktop = Boolean(window.ogb);
  const [report, setReport] = useState<StorageReport | null>(null);
  const [snoozedUntil, setSnoozedUntil] = useState<number | null>(() => readStorageSnooze());
  // a first close still watches the drive: the card comes back once when it is almost full, and a second close holds for the session
  const [closed, setClosed] = useState<"once" | "back" | "twice" | null>(null);
  const dismissed = closed === "once" || closed === "twice";
  const done = closed === "twice";
  const [cleaning, setCleaning] = useState(false);
  const [asking, setAsking] = useState(false);
  const [result, setResult] = useState<StorageReport["cleaned"]>(null);
  const [pollTrigger, setPollTrigger] = useState(0);

  const last = useRef<StorageReport | null>(null);
  const cleaningRef = useRef(false);
  const cleanBeforeAt = useRef<number | null>(null);
  const generation = useRef(0);

  const apply = (next: StorageReport, notify = true) => {
    last.current = next;
    setReport(next);
    if (notify) publishStorageReport(next);
    if (storageWarning(next)?.kind === "full") setClosed((was) => (was === "once" ? "back" : was));
    if (cleaningRef.current && !next.cleaning) {
      cleaningRef.current = false;
      setCleaning(false);
      if (next.cleaned && next.cleaned.at !== cleanBeforeAt.current) {
        setResult(next.cleaned);
      }
    }
  };

  useEffect(() => subscribeStorageReport((next) => {
    if (next !== last.current) apply(next, false);
  }), []);

  useEffect(() => {
    if (!desktop || phone || done) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => { void load(); }, ms);
    };

    const load = async () => {
      const now = Date.now();
      if (!cleaningRef.current && snoozedUntil !== null && now < snoozedUntil) {
        schedule(Math.min(RECHECK_MS, snoozedUntil - now));
        return;
      }
      const gen = ++generation.current;
      try {
        const next = storageReportSchema.parse(await api("/api/storage"));
        if (!alive || gen !== generation.current) return;
        apply(next);
        if (next.measuring || next.cleaning || cleaningRef.current) schedule(POLL_MS);
        else schedule(RECHECK_MS);
      } catch {
        if (!alive || gen !== generation.current) return;
        schedule(cleaningRef.current || last.current?.cleaning ? POLL_MS : RECHECK_MS);
      }
    };

    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [desktop, phone, done, snoozedUntil, pollTrigger]);

  const updaterBusy = updater?.status === "downloading" || updater?.status === "installing";
  const warning = desktop && !phone && !dismissed && (snoozedUntil === null || Date.now() >= snoozedUntil)
    ? storageWarning(report)
    : null;
  const active = desktop && !phone && !dismissed && (cleaning || result !== null);
  // The almost-full card skips the quiet hour after a close.
  const showing = !updateDue && (active || (!updaterBusy && warning !== null && (!gap || warning.kind === "full")));

  const kept = result ? keptFolderCount(result) : 0;
  const state = cleaning
    ? "cleaning"
    : result
      ? (kept > 0 ? "stayed" : "done")
      : warning?.kind ?? null;
  const ask = state === "big" || state === "full";
  const freed = state === "done" || state === "stayed";

  const [title, note] =
    state === "big"
      ? [t("storageCard.big", { gb: wholeGb(warning?.kind === "big" ? warning.bytes : 0) }), t("storageCard.note")]
      : state === "full"
        ? [t("storageCard.full", { size: formatCardSize(warning?.kind === "full" ? warning.free : 0) }), t("storageCard.note")]
        : state === "cleaning"
          ? [t("settings.storage.cleaning"), t("storageCard.cleaningNote")]
          : state === "done"
            ? [t("storageCard.freed", { size: formatCardSize(result!.freed) }), t("storageCard.freedNote")]
            : state === "stayed"
              ? [t("storageCard.freed", { size: formatCardSize(result!.freed) }), kept === 1 ? t("storageCard.stayedOne") : t("storageCard.stayed", { count: kept })]
              : ["", ""];

  const later = () => {
    setSnoozedUntil(snoozeStorageHeadsUp());
    startHeadsUpGap();
  };

  const close = () => {
    setResult(null);
    setClosed((was) => (was === null ? "once" : "twice"));
    startHeadsUpGap();
  };

  const seeWhy = () => {
    close();
    dispatch?.({ type: "toggleAppSettings", open: true, section: "general", storage: true });
  };

  const clean = async () => {
    if (cleaningRef.current) return;
    cleaningRef.current = true;
    cleanBeforeAt.current = last.current?.cleaned?.at ?? null;
    setCleaning(true);
    const gen = ++generation.current;
    try {
      const next = storageReportSchema.parse(await api("/api/storage/clean", { method: "POST" }));
      if (gen !== generation.current) return;
      apply(next);
      if (next.cleaning) setPollTrigger((n) => n + 1);
    } catch {
      if (gen !== generation.current) return;
      // Confirm whether clean actually started; otherwise return to asking instead of hanging.
      try {
        const next = storageReportSchema.parse(await api("/api/storage"));
        if (gen !== generation.current) return;
        apply(next);
        if (next.cleaning) setPollTrigger((n) => n + 1);
      } catch {
        if (gen !== generation.current) return;
        cleaningRef.current = false;
        setCleaning(false);
      }
    }
  };

  return (
    <>
      {showing && state && (
        <div data-storage-card={state} className={UPDATE_CARD}>
          <div className="flex items-start gap-2.5">
            <span
              data-update-logo=""
              className={cn(
                "storage-glow mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg",
                freed ? "bg-success/15 text-success" : "bg-warning/15 text-warning",
              )}
            >
              <HardDrive size={16} aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold text-ink">{title}</div>
              <div className="mt-0.5 text-pretty text-[12.5px] text-ink-secondary">{note}</div>
            </div>
            {state !== "cleaning" && (
              <button
                type="button"
                onClick={ask ? later : close}
                className={CLOSE}
                title={t(ask ? "update.later" : "importCard.close")}
              >
                <X size={14} />
              </button>
            )}
          </div>
          {state === "cleaning" && (
            <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-control">
              <div className="h-full w-1/4 animate-pulse rounded-full bg-warning" />
            </div>
          )}
          {/* Names come from the store, so the chips only show inside it. */}
          {ask && dispatch && report && <BiggestBots bots={report.bots} />}
          {ask && (
            <div className="mt-3 flex gap-2">
              <button type="button" onClick={() => setAsking(true)} className={GOLD}>
                <BrushCleaning size={13} aria-hidden="true" /> {t("settings.storage.clean")}
              </button>
              <button type="button" onClick={later} className={LATER}>
                {t("update.later")}
              </button>
            </div>
          )}
          {state === "stayed" && (
            <div className="mt-2.5 flex gap-2">
              <button type="button" onClick={seeWhy} className={NEUTRAL}>
                {t("storageCard.seeWhy")}
              </button>
            </div>
          )}
        </div>
      )}
      <Presence open={asking}>
        {(leaving) => <ConfirmDialog closing={leaving} title={t("settings.storage.confirmTitle")}
          body={<>
            {report && report.at !== null && !report.failed && <>{t("settings.storage.confirmSize", { size: formatCardSize(report.total) })}<br /></>}
            {t("settings.storage.confirmBody")}
          </>}
          confirmLabel={t("settings.storage.clean")} confirmDisabled={cleaning || leaving}
          onConfirm={() => { setAsking(false); void clean(); }} onCancel={() => setAsking(false)} />}
      </Presence>
      <UpdateBanner hidden={showing} />
    </>
  );
}
