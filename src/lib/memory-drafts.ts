// Unsaved bot memory, one draft per bot, kept outside the editor so a closed
// or reopened panel shares it. Saves go out one at a time per bot and carry
// the revision their text was edited from: the server refuses a save that
// would overwrite memory changed elsewhere. The draft also sits in
// localStorage until a save of exactly that text lands, so a closed page
// keeps it.
import { z } from "zod";
import { saveField } from "../../shared/saved-field";

import { fetchResponse, responseBody } from "./api-request";
import type { TypedKey } from "./drafts";
import { t } from "./i18n";
import { keepSaved } from "./memory-last";
import { holdReload } from "./reload-hold";

export interface MemoryLatest {
  text: string;
  revision: string;
}

/** What the open editor hears about its bot's saves. */
export interface MemoryView {
  saved(truncated: boolean, pending: boolean): void;
  failed(message: string, pending: boolean): void;
  conflict(latest: MemoryLatest): void;
}

const draftSchema = z.object({ text: z.string(), base: z.string().optional() });
const latestSchema = z.object({ text: z.string(), revision: z.string().min(1) });
const savedSchema = z.object({ revision: z.string().min(1), truncated: z.boolean() });
const readSchema = z.object({ text: z.string(), revision: z.string().min(1), truncated: z.boolean() });
type Draft = z.infer<typeof draftSchema>;

interface Slot {
  revision?: string;
  draft: Draft | null;
  sending: boolean;
  saves: number;
  edits: number;
  reads: number;
  // the newest read that landed
  landed: number;
  // a refused save waits for Load latest or Keep mine
  held: boolean;
  pause: ReturnType<typeof setTimeout> | null;
  view: MemoryView | null;
}

const slots = new Map<string, Slot>();
const key = (botId: string): TypedKey => `omb-memory-draft:${botId}`;

function readStored(botId: string, here = false): Draft | null {
  try {
    const parsed = draftSchema.safeParse(JSON.parse((here ? sessionStorage : localStorage).getItem(key(botId)) ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function slot(botId: string): Slot {
  let found = slots.get(botId);
  if (!found) {
    found = { draft: readStored(botId, true) ?? readStored(botId), sending: false, saves: 0, edits: 0, reads: 0, landed: 0, held: false, pause: null, view: null };
    slots.set(botId, found);
  }
  return found;
}

function setDraft(botId: string, draft: Draft | null, typed = false): void {
  const s = slot(botId);
  const before = s.draft;
  s.draft = draft;
  try {
    const held = readStored(botId);
    const own = saveField(() => JSON.stringify(held), JSON.stringify(before));
    // A conflict belongs to the other window even after this window's last save finished.
    if (held && !own.current() && (!typed || before || held.base !== s.revision)) {
      if (draft) sessionStorage.setItem(key(botId), JSON.stringify(draft));
      else sessionStorage.removeItem(key(botId));
      return;
    }
    if (draft) localStorage.setItem(key(botId), JSON.stringify(draft));
    else localStorage.removeItem(key(botId));
    sessionStorage.removeItem(key(botId));
  } catch {
    /* quota / private mode - the draft still lives for this page */
  }
}

export function memoryDraft(botId: string): string | null {
  return slot(botId).draft?.text ?? null;
}

/** Counts saves started, so a read sent before one can be told apart. */
export function memorySaves(botId: string): number {
  return slot(botId).saves;
}

/** Counts draft changes, so an in-flight Load Latest never drops newer edits. */
export function memoryEdits(botId: string): number {
  return slot(botId).edits;
}

/** Numbers a read as it goes out. */
export function askMemory(botId: string): number {
  return ++slot(botId).reads;
}

/** Whether a read asked for later has landed, so this one is old. */
export function memoryOvertaken(botId: string, asked: number): boolean {
  return asked < slot(botId).landed;
}

export function watchMemory(botId: string, view: MemoryView | null): void {
  slot(botId).view = view;
}

/** Takes a fresh read. Returns the draft to show instead, if any, and whether it conflicts. */
export function openMemory(botId: string, latest: MemoryLatest, asked: number): { text: string; conflict: boolean } | null {
  const s = slot(botId);
  s.landed = Math.max(s.landed, asked);
  s.revision = latest.revision;
  const draft = s.draft;
  if (draft && !s.sending && draft.text === latest.text) saveField(() => s.draft, draft).settle(() => setDraft(botId, null));
  if (!s.draft) {
    s.held = false;
    return null;
  }
  // the save in flight settles this draft's base
  if (s.sending) return { text: s.draft.text, conflict: false };
  s.held = s.draft.base !== latest.revision;
  if (!s.held) void flushMemory(botId);
  return { text: s.draft.text, conflict: s.held };
}

export function editMemory(botId: string, text: string): void {
  const s = slot(botId);
  s.edits++;
  setDraft(botId, { text, base: s.draft ? s.draft.base : s.revision }, true);
  if (s.held) return;
  if (s.pause !== null) clearTimeout(s.pause);
  s.pause = setTimeout(() => void flushMemory(botId), 800);
}

/** Keep mine: the draft goes over the newer file. */
export function keepMemory(botId: string, latest: MemoryLatest): void {
  const s = slot(botId);
  s.edits++;
  s.held = false;
  s.revision = latest.revision;
  if (s.draft) setDraft(botId, { text: s.draft.text, base: latest.revision });
  void flushMemory(botId);
}

/** Load latest: the draft is dropped unless a newer edit arrived first. */
export function dropMemory(botId: string, latest: MemoryLatest, expectedEdits?: number): boolean {
  const s = slot(botId);
  return saveField(() => s.edits, expectedEdits).settle(() => {
    s.edits++;
    s.held = false;
    s.revision = latest.revision;
    setDraft(botId, null);
  });
}

function applySaved(botId: string, s: Slot, sent: Draft, revision: string, truncated: boolean): void {
  s.revision = revision;
  keepSaved(botId, sent.text, truncated);
  const cleared = saveField(() => s.draft, sent).settle(() => setDraft(botId, null));
  if (!cleared && s.draft) setDraft(botId, { text: s.draft.text, base: revision });
  s.view?.saved(truncated, s.draft !== null);
}

async function readLatest(botId: string): Promise<z.infer<typeof readSchema> | null> {
  try {
    const res = await fetchResponse(`/api/bots/${botId}/memory`);
    if (!res.ok) return null;
    const parsed = readSchema.safeParse(await responseBody(res));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function flushMemory(botId: string): Promise<void> {
  const s = slot(botId);
  if (s.pause !== null) clearTimeout(s.pause);
  s.pause = null;
  const sent = s.draft;
  // a save without a base would overwrite the file unchecked
  if (s.sending || s.held || !sent || sent.base === undefined) return;
  s.sending = true;
  s.saves++;
  const body = JSON.stringify({ text: sent.text, baseRevision: sent.base });
  try {
    const res = await holdReload(
      fetchResponse(`/api/bots/${botId}/memory`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body,
        // keepalive outlives a closing page, but the browser rejects bodies over 64 KB
        keepalive: new TextEncoder().encode(body).length <= 64 * 1024,
      }),
    );
    const result = await responseBody(res);
    const latest = latestSchema.safeParse(result);
    if (res.status === 409 && latest.success) {
      s.held = true;
      s.revision = latest.data.revision;
      s.view?.conflict(latest.data);
    } else if (!res.ok) {
      if (result.code === "INTERNAL_ERROR") throw new Error(t("errors.request"));
      throw new Error(/^memory is capped at 256KB/.test(result.error ?? "") ? t("errors.memoryLimit") : result.error ?? `${res.status} ${res.statusText}`);
    } else {
      const receipt = savedSchema.safeParse(result);
      if (receipt.success) {
        applySaved(botId, s, sent, receipt.data.revision, receipt.data.truncated);
      } else {
        const fresh = await readLatest(botId);
        if (fresh && fresh.text === sent.text) {
          applySaved(botId, s, sent, fresh.revision, fresh.truncated);
        } else if (fresh && fresh.revision !== sent.base) {
          s.held = true;
          s.revision = fresh.revision;
          s.view?.conflict({ text: fresh.text, revision: fresh.revision });
        } else {
          throw new Error(t("errors.request"));
        }
      }
    }
  } catch (e) {
    s.view?.failed(e instanceof Error ? e.message : String(e), s.draft !== sent);
  }
  s.sending = false;
  if (s.draft && s.draft !== sent && s.pause === null) void flushMemory(botId);
}
