import { formatSize } from "./composer-attachments";
import type { StorageReport } from "./storage-report";

const GB = 1024 ** 3;
const STORAGE_BIG_BYTES = 20 * GB;
const STORAGE_LATER_MS = 7 * 24 * 60 * 60 * 1000;
const STORAGE_LATER_KEY = "omb-storage-headsup-until";

export type StorageWarning =
  | { kind: "big"; bytes: number }
  | { kind: "full"; free: number };

const listeners = new Set<(report: StorageReport, confirmed: boolean) => void>();

/** Same threshold for the popup card and Settings > Storage: drive under 10% free, or leftover work past 20 GB. */
export function storageWarning(report: StorageReport | null | undefined, keepBig = false): StorageWarning | null {
  if (!report || report.at === null || report.failed) return null;
  const big = report.total > STORAGE_BIG_BYTES;
  if (!(keepBig && big) && report.drive && report.drive.total > 0 && report.drive.free * 10 < report.drive.total) {
    return { kind: "full", free: report.drive.free };
  }
  if (big) return { kind: "big", bytes: report.total };
  return null;
}

/** Whole gigabytes at 10 GB and above ("42 GB"); below 10 GB keeps one decimal ("2.4 GB"). */
export function formatCardSize(bytes: number): string {
  return bytes >= 10 * GB ? `${Math.round(bytes / GB)} GB` : formatSize(bytes);
}

/** Whole gigabytes for the > 20 GB heads-up copy. */
export function wholeGb(bytes: number): number {
  return Math.round(bytes / GB);
}

export function keptFolderCount(cleaned: NonNullable<StorageReport["cleaned"]>): number {
  return cleaned.kept.reduce((sum, group) => sum + group.count, 0);
}

export function readStorageSnooze(): number | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_LATER_KEY);
    if (!raw) return null;
    const until = Number(raw);
    return Number.isFinite(until) && until > 0 ? until : null;
  } catch {
    return null;
  }
}

export function snoozeStorageHeadsUp(now = Date.now()): number {
  const until = now + STORAGE_LATER_MS;
  try {
    globalThis.localStorage?.setItem(STORAGE_LATER_KEY, String(until));
  } catch {}
  return until;
}

export function publishStorageReport(report: StorageReport, confirmed = false): void {
  for (const listener of listeners) listener(report, confirmed);
}

export function subscribeStorageReport(listener: (report: StorageReport, confirmed: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
