import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import { flushSync } from "react-dom";

import { useStore } from "@/state/store";

import { request } from "./api-request";
import { captureTranscriptAnchor, restoreTranscriptAnchor } from "./bottom-follow";
import { useChatPreview } from "./chat-preview";
import { afterFirstList } from "./first-list";
import type { LocaleId } from "./i18n";

export { alreadyInLanguage } from "../../shared/message-language";

// This PC saves every translation and whether it shows; the maps here only spare a wait when a chat or row comes back.
type Translation = { visible: boolean; pending: boolean; failed: boolean; text?: string };
type Status = { available: boolean; auto: boolean };
const NONE: Translation = { visible: false, pending: false, failed: false };
const UNKNOWN: Status = { available: false, auto: false };
const held = new Map<string, Translation>();
const statuses = new Map<string, Status>();
const watchers = new Map<string, Set<() => void>>();
/** What was pressed and is not on this PC yet. */
const saving = new Map<string, Promise<void>>();

/** Presses reach the PC in the order they were made. */
function save(key: string, path: string, body: { auto?: boolean; lang?: LocaleId; shown?: boolean }): Promise<void> {
  const put = async () => { await request(path, { method: "PUT", body: JSON.stringify(body) }); };
  const before = saving.get(key);
  const sent = (before ? before.then(put) : put()).finally(() => { if (saving.get(key) === done) saving.delete(key); });
  const done: Promise<void> = sent.catch(() => {});
  saving.set(key, done);
  return sent;
}

function watch(key: string, watcher: () => void): () => void {
  const set = watchers.get(key) ?? new Set();
  watchers.set(key, set.add(watcher));
  return () => {
    set.delete(watcher);
    if (set.size) return;
    watchers.delete(key);
    const now = held.get(key);
    if (now && held.delete(key)) held.set(key, now);
    if (!tidying) queueMicrotask(tidy);
    tidying = true;
  };
}

/** How many lines off the screen stay held, so a chat left a moment ago comes back in one paint. */
const KEPT = 400;
let tidying = false;

/** Forgets the lines that left the screen longest ago; the PC has them saved. */
function tidy(): void {
  tidying = false;
  for (const lines of queues.size ? [held] : [held, tried]) {
    if (lines.size <= KEPT) continue;
    const gone = [...lines.keys()].filter((key) => !watchers.has(key) && !saving.has(key) && !held.get(key)?.pending);
    for (const key of gone.slice(0, -KEPT)) lines.delete(key);
  }
}

const notify = (key: string) => { for (const watcher of watchers.get(key) ?? []) watcher(); };

function put(key: string, patch: Partial<Translation>): void {
  held.set(key, { ...(held.get(key) ?? NONE), ...patch });
  notify(key);
}

function putStatus(base: string, patch: Partial<Status>): void {
  const before = statuses.get(base) ?? UNKNOWN;
  const next = { ...before, ...patch };
  if (statuses.has(base) && next.available === before.available && next.auto === before.auto) return;
  statuses.set(base, next);
  notify(base);
}

/** Each room's Auto translate as its PC last said, and how often it was pressed here. */
const onPc = new Map<string, boolean>();
const presses = new Map<string, number>();

/** What the PC was asked before a press, or while it saved one, says nothing about the switch. */
async function readStatus(base: string, current = () => true): Promise<void> {
  const asked = saving.has(base) ? null : presses.get(base);
  const body = await afterFirstList(() => request(`${base}/translate`));
  if (!current()) return;
  const known = asked === presses.get(base);
  if (known) onPc.set(base, body.auto === true);
  putStatus(base, { available: body.available === true, ...(known && { auto: body.auto === true }) });
}

/** @public Forgets everything held here, as a restart does. */
export function forgetTranslations(): void {
  for (const map of [held, statuses, onPc, presses, saving, looks, queues]) map.clear();
  tried.clear();
}

/** @public */
export function translateLine(base: string, entryId: string, lang: LocaleId): Promise<{ text: string }> {
  return request(`${base}/entries/${entryId}/translate`, { method: "POST", body: JSON.stringify({ lang }) });
}

type Row = { key: string; id: string; size: number };
const looks = new Map<string, Row[]>();
const queues = new Map<string, Row[]>();
/** Lines Auto translate already asked about: one that failed keeps its normal button. */
const tried = new Set<string>();
/** The most one request carries, so its answer fits the server's time limit. */
const TOGETHER = { rows: 20, chars: 6_000 };

/** Applies translations nobody tapped for, so what someone reads further up stays where it is. */
function keepingPlace(apply: () => void): void {
  const pane = document.querySelector<HTMLElement>("[data-orbit-transcript]");
  const anchor = captureTranscriptAnchor(pane, true) ?? captureTranscriptAnchor(pane);
  flushSync(apply);
  if (pane && anchor) restoreTranscriptAnchor(pane, anchor);
}

async function askSaved(base: string, lang: LocaleId, rows: Row[], auto: boolean): Promise<{ lines?: Record<string, { text: string; shown: boolean }>; wanted?: string[] } | null> {
  const before = rows.map((row) => saving.has(row.key) ? null : held.get(row.key));
  const answer: { lines?: Record<string, { text: string; shown: boolean }>; wanted?: string[] } | null =
    await request(`${base}/translate`, { method: "POST", body: JSON.stringify({ lang, ids: rows.map((row) => row.id), auto: auto || undefined }) }).catch(() => null);
  const found = rows.flatMap((row, index) => {
    const line = answer?.lines?.[row.id];
    const now = held.get(row.key);
    // A tap made meanwhile or still under way wins.
    return !line || now?.pending || now !== before[index] || (now?.text === line.text && now.visible === line.shown) ? [] : [{ key: row.key, line }];
  });
  if (found.length) keepingPlace(() => { for (const { key, line } of found) put(key, { text: line.text, visible: line.shown, pending: false, failed: false }); });
  return answer;
}

/** Newest first: those are on screen. Lines that come in meanwhile share the next request. */
async function translateQueued(base: string, lang: LocaleId, group: string, queue: Row[]): Promise<void> {
  while (queue.length) {
    const rows = [queue.pop()!];
    let chars = rows[0]!.size;
    while (queue.length && rows.length < TOGETHER.rows && chars + queue.at(-1)!.size <= TOGETHER.chars) {
      chars += queue.at(-1)!.size;
      rows.push(queue.pop()!);
    }
    const answer = await askSaved(base, lang, rows.reverse(), true);
    for (const row of rows) if (!answer || answer.lines?.[row.id]) tried.delete(row.key);
  }
  queues.delete(group);
}

/** Rows shown in one paint ask together for what is saved, then for what Auto translate still has to do. */
function look(base: string, lang: LocaleId, row: Row): void {
  const group = JSON.stringify([base, lang]);
  const waiting = looks.get(group);
  if (waiting) return void waiting.push(row);
  const rows = [row];
  looks.set(group, rows);
  queueMicrotask(() => {
    looks.delete(group);
    for (let start = 0; start < rows.length; start += 100) {
      const some = rows.slice(start, start + 100);
      void askSaved(base, lang, some, false).then((answer) => {
        const wanted = some.filter((each) => answer?.wanted?.includes(each.id) && !tried.has(each.key));
        if (!wanted.length) return;
        for (const each of wanted) tried.add(each.key);
        const queue = queues.get(group);
        if (queue) return void queue.push(...wanted);
        queues.set(group, wanted);
        void translateQueued(base, lang, group, wanted);
      });
    }
  });
}

function useStatus(base: string): Status {
  const preview = useChatPreview();
  const status = useSyncExternalStore(useCallback((watcher: () => void) => watch(base, watcher), [base]), () => statuses.get(base) ?? UNKNOWN, () => UNKNOWN);
  return preview ? UNKNOWN : status;
}

/** The chat asks; its details read the same answer. */
export function useTranslationAvailable(base: string): boolean {
  const preview = useChatPreview();
  const { state } = useStore(["config", "instances"]);
  // A usage report lands on every bot turn and cannot change whether an engine translates.
  const engines = useMemo(() => JSON.stringify([state.config?.gemini?.configured, state.instances.map(({ rateLimits: _rateLimits, ...instance }) => instance)]), [state.instances, state.config?.gemini?.configured]);
  useEffect(() => {
    if (preview || !base) return;
    let current = true;
    const check = () => {
      void readStatus(base, () => current).catch(() => { if (current) putStatus(base, { available: false }); });
    };
    check();
    window.addEventListener("focus", check);
    return () => { current = false; window.removeEventListener("focus", check); };
  }, [base, engines, preview]);
  return useStatus(base).available;
}

export function useAutoTranslate(base: string) {
  const { available, auto } = useStatus(base);
  const toggle = () => {
    const next = !(statuses.get(base) ?? UNKNOWN).auto;
    const press = (presses.get(base) ?? 0) + 1;
    presses.set(base, press);
    putStatus(base, { auto: next });
    void save(base, `${base}/translate`, { auto: next }).then(() => { onPc.set(base, next); }, () => {
      if (presses.get(base) !== press) return;
      putStatus(base, { auto: onPc.get(base) ?? false });
      void readStatus(base).catch(() => {});
    });
  };
  return { shown: available || auto, on: auto, toggle };
}

/** `foreign`: someone else's finished line in another language, so it can have a translation. */
export function useRoomTranslation(base: string, entryId: string, lang: LocaleId, text: string, foreign: boolean) {
  const preview = useChatPreview();
  const key = JSON.stringify([base, entryId, lang, text]);
  const current = useSyncExternalStore(useCallback((watcher: () => void) => watch(key, watcher), [key]), () => held.get(key) ?? NONE, () => NONE);
  const asks = foreign && !preview && Boolean(base);
  useEffect(() => {
    if (!asks) return;
    if (held.get(key)?.failed) put(key, NONE);
    look(base, lang, { key, id: entryId, size: text.length });
  }, [key, asks]);
  const remember = (shown: boolean) =>
    void save(key, `${base}/entries/${entryId}/translate`, { lang, shown }).catch(() => {});
  const retry = async () => {
    if (held.get(key)?.pending) return;
    put(key, { visible: true, pending: true, failed: false });
    try {
      const result = await translateLine(base, entryId, lang);
      put(key, { text: result.text, pending: false });
      if (!held.get(key)!.visible) remember(false);
    } catch { put(key, { failed: true, pending: false }); }
  };
  const toggle = () => {
    const now = held.get(key) ?? NONE;
    if (!now.visible && !now.text && !now.pending) return void retry();
    put(key, { visible: !now.visible });
    if (now.text || now.pending) remember(!now.visible);
  };
  return { ...current, toggle, retry };
}
