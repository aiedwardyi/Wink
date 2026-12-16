// Unsaved text of the files open in the pane, one draft per file, kept outside the editor so a closed or reopened tab
// shares it. It lives only in this window: while any file has some, Reload, closing and quitting ask first.
// A file's reads and saves take turns, so a read sent before a save never lands after it.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { z } from "zod";

import { fetchResponse, responseBody } from "./api-request";
import { fallbackError } from "./error-text";
import { t } from "./i18n";
import { holdReload } from "./reload-hold";

/** A version on disk: its text as the editor holds it, and as the file does. */
interface Disk {
  raw: string;
  text: string;
  revision: string;
}

export interface FileState {
  /** "other": a file the tab shows but cannot save */
  kind: "reading" | "text" | "other" | "failed";
  dirty: boolean;
  /** a newer version waits for Use theirs or Keep my edits */
  changed: boolean;
  /** the disk holds the last text saved here */
  mine: boolean;
  /** where it sits on this PC */
  path: string | null;
  error: string | null;
}

interface Slot {
  src: string;
  /** the version the draft was typed over */
  base?: Disk;
  draft: string | null;
  /** a newer version under the draft; null: one the tab cannot edit */
  theirs?: Disk | null;
  /** what a save sent, until its answer or a read says whether it landed */
  sent?: string;
  own?: string;
  other: boolean;
  failed: boolean;
  path: string | null;
  error: string | null;
  turn: Promise<void>;
  waiting?: Promise<void>;
  state: FileState;
  views: Set<() => void>;
  hears: Set<() => void>;
}

const savedSchema = z.object({ revision: z.string().min(1) });
const theirsSchema = z.object({ text: z.string(), revision: z.string().min(1) });

const reading: FileState = { kind: "reading", dirty: false, changed: false, mine: false, path: null, error: null };
const slots = new Map<string, Slot>();
let release: (() => void) | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

const flat = (raw: string) => raw.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");

/** The edited text with the file's own byte order mark and line ends back on it. */
export function withEnds(raw: string, text: string): string {
  const mark = raw.startsWith("\ufeff") ? "\ufeff" : "";
  if (!raw.includes("\r")) return mark + text;
  const parts = raw.slice(mark.length).split(/(\r\n|\r|\n)/);
  const old = parts.filter((_, at) => at % 2 === 0);
  const ends = parts.filter((_, at) => at % 2 === 1);
  const counts = new Map<string, number>();
  for (const end of ends) counts.set(end, (counts.get(end) ?? 0) + 1);
  const usual = [...counts].reduce((most, next) => next[1] > most[1] ? next : most)[0];
  const lines = text.split("\n");
  let after = 0;
  while (after < Math.min(old.length, lines.length) && old.at(-1 - after) === lines.at(-1 - after)) after += 1;
  let previous = "";
  return mark + lines.map((line, at) => {
    if (at === lines.length - 1) return line;
    const was = lines.length - at <= after ? old.length - lines.length + at : at < old.length - after ? at : -1;
    const end = ends[was] ?? usual;
    // A bare return followed by a blank line must still reopen as two breaks.
    previous = !line && previous === "\r" && end === "\n" ? "\r\n" : end;
    return line + previous;
  }).join("");
}

function slot(src: string): Slot {
  let found = slots.get(src);
  if (!found) {
    found = { src, draft: null, other: false, failed: false, path: null, error: null, turn: Promise.resolve(), state: reading, views: new Set(), hears: new Set() };
    slots.set(src, found);
  }
  return found;
}

function forget(s: Slot) {
  if (!s.views.size && !s.hears.size && s.draft === null && slots.get(s.src) === s) slots.delete(s.src);
}

function publish(s: Slot) {
  const { state } = s;
  const held = s.base || s.theirs || (s.draft !== null && (s.failed || s.other));
  const kind = held ? "text" : s.other ? "other" : s.failed ? "failed" : "reading";
  const dirty = s.draft !== null;
  const changed = s.theirs !== undefined;
  const mine = s.own !== undefined && s.own === s.base?.revision;
  const { error } = s;
  if (kind === state.kind && dirty === state.dirty && changed === state.changed && mine === state.mine && s.path === state.path && error === state.error) return;
  s.state = { kind, dirty, changed, mine, path: s.path, error };
  if (state.dirty && !dirty) forget(s);
  for (const view of s.views) view();
  for (const listener of listeners) listener();
}

function setDraft(s: Slot, text: string | null) {
  s.draft = text;
  if (text === null) s.error = null;
  guard();
}

const ask = (event: BeforeUnloadEvent) => event.preventDefault();

/** While any file has typed text, the update reload waits, and Reload, closing and quitting ask. */
function guard() {
  const open = [...slots.values()].some(slot => slot.draft !== null);
  if (open === (release !== undefined)) return;
  window.ogb?.setUnsaved?.(open);
  if (open) {
    void holdReload(new Promise<void>(resolve => (release = resolve)));
    // the desktop app answers this with its Unsaved changes prompt
    window.addEventListener("beforeunload", ask);
  } else {
    release?.();
    release = undefined;
    window.removeEventListener("beforeunload", ask);
  }
}

/** Once it is known whether a save landed: text typed back to the version under one that did not is no draft. */
function settle(s: Slot, landed: boolean) {
  if (!landed && s.sent !== undefined && s.draft === s.base?.text) setDraft(s, null);
  s.sent = undefined;
}

/** A version the disk holds now: under a draft it waits for Use theirs or Keep my edits, else the tab takes it. */
function take(s: Slot, disk: Disk) {
  const landed = disk.raw === s.sent;
  settle(s, landed);
  s.other = false;
  if (landed) s.own = disk.revision;
  if (s.draft === null || s.draft === disk.text) {
    s.base = disk;
    s.theirs = undefined;
    setDraft(s, null);
    for (const hear of s.hears) hear();
  } else if (landed || disk.revision === s.base?.revision) {
    s.base = disk;
    s.theirs = undefined;
    if (landed) setDraft(s, s.draft);
  } else s.theirs = disk;
}

/** The newest version the draft can go over. */
const latest = (s: Slot) => s.theirs === null ? undefined : s.theirs ?? s.base;

async function read(s: Slot) {
  const at = latest(s);
  try {
    const res = await fetch(s.src, at && { headers: { "if-none-match": `"${at.revision}"` } });
    if (res.status === 304) settle(s, false);
    else if (!res.ok) {
      // a file that is gone has no version for the draft to give way to, or to be typed back to
      if (res.status === 404) s.base = s.theirs = undefined;
      throw new Error(String(res.status));
    }
    else {
      s.path = decodeURIComponent(res.headers.get("x-file-path") ?? "") || null;
      const revision = res.headers.get("etag")?.replaceAll('"', "");
      if (revision) {
        const raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());
        take(s, { raw, text: flat(raw), revision });
      } else {
        void res.body?.cancel();
        if (s.draft === null) s.base = undefined;
        else if (!s.other) s.theirs = null;
        s.other = true;
      }
    }
    s.failed = false;
  } catch {
    s.failed = true;
  }
  publish(s);
}

async function save(s: Slot) {
  if (s.draft !== null && (s.sent !== undefined || !s.base)) await read(s);
  const { base, draft } = s;
  if (draft === null || s.theirs !== undefined) return;
  if (!base || s.sent !== undefined) { s.error ??= t("code.saveFailed"); return publish(s); }
  s.error = null;
  const raw = withEnds(base.raw, draft);
  s.sent = raw;
  try {
    const res = await holdReload(fetchResponse(s.src, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: raw, baseRevision: base.revision }) }));
    const body = await responseBody(res);
    const saved = res.ok ? savedSchema.safeParse(body) : null;
    const theirs = res.status === 409 ? theirsSchema.safeParse(body) : null;
    if (saved?.success) take(s, { raw, text: draft, revision: saved.data.revision });
    else if (theirs?.success) take(s, { raw: theirs.data.text, text: flat(theirs.data.text), revision: theirs.data.revision });
    else s.error = t("code.saveFailed");
  } catch (error) {
    s.error = fallbackError(error, t("code.saveFailed"));
  }
  if (s.draft === null) s.error = null;
  publish(s);
}

function inTurn(s: Slot, work: () => Promise<void>): Promise<void> {
  return s.turn = s.turn.then(work, work);
}

/** Reads the file again; a read still waiting its turn answers for this one too. */
export function readDisk(src: string): Promise<void> {
  const s = slot(src);
  return s.waiting ??= inTurn(s, () => { s.waiting = undefined; return read(s); });
}

/** Saves against the revision the draft started from. */
export function saveDraft(src: string): Promise<void> {
  const s = slot(src);
  return inTurn(s, () => save(s));
}

/** The text the editor shows. */
export function fileText(src: string): string {
  const s = slots.get(src);
  return s?.draft ?? s?.base?.text ?? "";
}

/** Hears text the editor did not type itself. */
export function watchFileText(src: string, hear: () => void): () => void {
  const s = slot(src);
  s.hears.add(hear);
  return () => { s.hears.delete(hear); forget(s); };
}

export function editFile(src: string, text: string) {
  const s = slot(src);
  const at = latest(s);
  if (text === at?.text && s.sent === undefined) {
    s.base = at;
    s.theirs = undefined;
    setDraft(s, null);
  } else {
    setDraft(s, text);
    // typed back to the version under a save: the disk tells whether that one landed
    if (text === at?.text) void readDisk(src);
  }
  publish(s);
}

/** The draft goes; the tab shows the file as it is on disk. */
export function loadTheirs(src: string) {
  const s = slot(src);
  if (s.theirs !== undefined) s.base = s.theirs ?? undefined;
  s.theirs = undefined;
  setDraft(s, null);
  publish(s);
  for (const hear of s.hears) hear();
}

/** The draft stays unsaved, and its next save goes over the newer file. */
export function keepMine(src: string) {
  const s = slot(src);
  if (s.theirs === undefined) return;
  // over a newer file the tab cannot edit there is no version left to type back to
  s.base = s.theirs ?? undefined;
  s.theirs = undefined;
  setDraft(s, s.draft);
  publish(s);
}

export function useFileState(src: string): FileState {
  const watch = useCallback((view: () => void) => {
    const s = slot(src);
    s.views.add(view);
    return () => { s.views.delete(view); forget(s); };
  }, [src]);
  const state = () => slots.get(src)?.state ?? reading;
  return useSyncExternalStore(watch, state, state);
}

/** Which of these files hold text not saved yet. */
export function useDirtyFiles(srcs: readonly string[]): ReadonlySet<string> {
  const list = () => srcs.filter(src => slots.get(src)?.state.dirty).join("\n");
  const dirty = useSyncExternalStore(subscribe, list, list);
  return useMemo(() => new Set(dirty ? dirty.split("\n") : []), [dirty]);
}
