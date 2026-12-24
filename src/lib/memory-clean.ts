import { useCallback, useEffect, useRef, useState } from "react";
import { fetchResponse } from "./api-request";
import { watchMemoryChange } from "./memory-clean-events";
import { forgetMemory } from "./memory-last";
import type { Translate } from "./i18n";
import type { Message } from "@/state/store";

type CleanFile = "MEMORY.md" | `memory/${string}.md`;
type MemoryCleanSummary = { run: MemoryCleanRun | null };
/** What a night put to rest and brought back, with the bytes of notes and choices that load before and after it. */
export type RestCounts = { goAheads: number; choices: number; notes: number; back: number; beforeBytes: number; afterBytes: number; kept?: number };
/** text is null for a line that may hold a login or code */
export type RestRun = RestCounts & { items: { text: string | null; back: boolean; kind?: "go-ahead" | "choice" | "note" }[] };
export type MemoryCleanRun = {
  runId: string;
  at: number;
  files: CleanFile[];
  beforeBytes: number;
  afterBytes: number;
  merged: number;
  replaced: number;
  moved: number;
  undoneAt: number | null;
  undoable: boolean;
  rest?: RestRun;
  /** earlier nights that can still be undone */
  older?: string[];
  /** dreaming's practice run: what the pass would do, nothing changed */
  dream?: DreamRun;
};
export type DreamPr = { repo?: string; number: number; mergedAt: number };
export type DreamRun = {
  mode: "dry";
  notes: {
    state: "checked" | "unchanged" | "off-here" | "no-model" | "stopped" | "conflict" | "error";
    /** the first judge that could not run or answer; until is when its usage resets */
    reason?: { judge: "claude" | "gemini"; why: "off" | "unavailable" | "usage" | "signed-out" | "failed" | "unreadable"; until?: number | null };
    items: { op: "move"; target: string; text: string | null; by: string | null; why: "duplicate" | "replaced" | "expired"; history: string }[];
  };
  asks: {
    threads: number;
    skipped: number;
    unchecked: number;
    items: { op: "close" | "ask" | "fall-out"; target: string; ask: string; prs: DreamPr[]; lands?: "stays" | "leaves-now" | "leaves-next"; closedAt?: number }[];
  };
  rest?: RestRun;
  runUntil: number;
  dropUntil: number;
};
type MemoryCleanUndoResult =
  | { ok: true; revision: string; restored: number; skipped: number }
  | { ok: false; error: "no-run" | "not-newest" | "undone" | "busy" };

export const restCount = ({ goAheads, choices, notes }: RestCounts) => goAheads + choices + notes;

/** A practice night: "116 old go-aheads and 1 small note would no longer load (86 to 48 KB). Nothing deleted." */
export function restLine(t: Translate, rest: RestCounts): string {
  const { goAheads, choices, notes, back } = rest;
  const parts = [
    goAheads ? t(goAheads === 1 ? "bot.restGoAhead" : "bot.restGoAheads", { count: goAheads }) : "",
    choices ? t(choices === 1 ? "bot.restChoice" : "bot.restChoices", { count: choices }) : "",
    notes ? t(notes === 1 ? "bot.restNote" : "bot.restNotes", { count: notes }) : "",
  ].filter(Boolean);
  const items = [parts.slice(0, -1).join(", "), parts.at(-1)].filter(Boolean).join(t("bot.restAnd"));
  const [before, after] = [rest.beforeBytes, rest.afterBytes].map((bytes) => Math.round(bytes / 1024));
  const size = before === after ? "" : ` ${t("bot.restSize", { before: before!, after: after! })}`;
  return [
    items ? t("bot.restWould", { items, size }) : "",
    back ? t("bot.restBackWould", { count: back }) : "",
  ].filter(Boolean).join(" ");
}

const listeners = new Map<string, Set<() => void>>();
const pending = new Map<string, { signature: string; read: Promise<MemoryCleanRun | null> }>();
// the last read per bot, so a page opens with its night in place instead of moving down for it
const last = new Map<string, MemoryCleanRun | null>();

function readSummary(botId: string, signature: string): Promise<MemoryCleanRun | null> {
  const current = pending.get(botId);
  if (current?.signature === signature) return current.read;
  const read = fetchResponse(`/api/bots/${botId}/memory/clean`).then(async (response) =>
    response.status === 200 ? ((await response.json()) as MemoryCleanSummary).run : null,
  ).catch(() => null).finally(() => {
    if (pending.get(botId)?.read === read) pending.delete(botId);
  });
  pending.set(botId, { signature, read });
  return read;
}

export function useMemoryClean(botId: string, messages: readonly Message[], active = true) {
  const [run, setRun] = useState<MemoryCleanRun | null>(last.get(botId) ?? null);
  const generation = useRef(0);
  const busy = useRef(false);
  const signature = messages.filter((message) => message.tool?.tidy).map((message) => `${message.id}:${message.tool!.tidy!.runId}:${message.tool!.tidy!.undoneAt ?? ""}`).join("|");
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const next = await readSummary(botId, signature);
    if (generation.current !== request) return;
    last.set(botId, next);
    setRun(next);
  }, [botId, signature]);
  useEffect(() => {
    const set = listeners.get(botId) ?? new Set<() => void>();
    const read = () => { void refresh(); };
    listeners.set(botId, set);
    set.add(read);
    const unwatch = watchMemoryChange(botId, read);
    return () => {
      unwatch();
      set.delete(read);
      if (!set.size) listeners.delete(botId);
      generation.current++;
    };
  }, [botId, refresh]);
  const seenSignature = useRef(signature);
  useEffect(() => {
    const changed = seenSignature.current !== signature;
    seenSignature.current = signature;
    if (active || changed) void refresh();
  }, [active, botId, signature, refresh]);
  const undo = async (runId = run?.runId) => {
    if (!run || busy.current || !(runId === run.runId ? run.undoable : run.older?.includes(runId!))) return;
    busy.current = true;
    try {
      const response = await fetchResponse(`/api/bots/${botId}/memory/clean/undo`, { method: "POST", body: JSON.stringify({ runId }) });
      const body = await response.json() as MemoryCleanUndoResult;
      if (response.status === 409 && !body.ok && body.error === "busy") return;
      setRun(response.status !== 200 || !body.ok ? null : runId === run.runId ? { ...run, undoneAt: Date.now(), undoable: false } : { ...run, older: run.older!.filter((id) => id !== runId) });
      if ((response.status === 200 && body.ok) || response.status === 404 || response.status === 409) {
        pending.delete(botId);
        forgetMemory(botId);
        listeners.get(botId)?.forEach((listener) => listener());
      }
    } catch { setRun(null); }
    finally { busy.current = false; }
  };
  return { run, undo };
}
