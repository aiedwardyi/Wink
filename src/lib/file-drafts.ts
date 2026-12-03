// Unsaved text of the files open in the pane, one draft per file, kept outside the editor so a closed or reopened tab
// shares it. It also sits in IndexedDB until a save of exactly that text lands, so a closed app keeps it; localStorage's
// few megabytes would refuse a long one.
// A file's reads and saves take turns, so a read sent before a save never lands after it.
import { useMemo, useSyncExternalStore } from "react";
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
  /** that version's revision, stored with a draft from before a restart */
  from?: string;
  draft: string | null;
  /** a newer version under the draft; null: one the tab cannot edit */
  theirs?: Disk | null;
  /** what a save sent, until its answer or a read says whether it landed */
  sent?: string;
  own?: string;
  other: boolean;
  failed: boolean;
  /** storage refused the draft: this window holds the only copy */
  unstored: boolean;
  /** the draft is in storage, or there is none */
  stored: boolean;
  /** drafts sent to storage, so only the last one's answer counts */
  writes: number;
  path: string | null;
  error: string | null;
  turn: Promise<void>;
  waiting?: Promise<void>;
  state: FileState;
  hears: Set<() => void>;
}

const draftSchema = z.object({ text: z.string(), base: z.string().optional() });
const savedSchema = z.object({ revision: z.string().min(1) });
const theirsSchema = z.object({ text: z.string(), revision: z.string().min(1) });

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
  return mark + lines.map((line, at) => {
    if (at === lines.length - 1) return line;
    const was = lines.length - at <= after ? old.length - lines.length + at : at < old.length - after ? at : -1;
    return line + (ends[was] ?? usual);
  }).join("");
}

let opened: Promise<IDBDatabase> | undefined;

function inStore(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest): Promise<IDBRequest> {
  opened ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("omb-file-drafts", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("drafts");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return opened.then(db => new Promise((resolve, reject) => {
    const tx = db.transaction("drafts", mode);
    const req = work(tx.objectStore("drafts"));
    tx.oncomplete = () => resolve(req);
    tx.onerror = tx.onabort = () => reject(tx.error ?? req.error);
  }));
}

/** The draft kept from before a restart, unless one was typed or dropped since. */
async function load(s: Slot) {
  const kept = draftSchema.safeParse(await inStore("readonly", store => store.get(s.src)).then(req => req.result, () => null));
  if (kept.success && s.writes === 0) {
    s.draft = kept.data.text;
    s.from = kept.data.base;
  }
  publish(s);
}

function slot(src: string): Slot {
  let found = slots.get(src);
  if (!found) {
    const state: FileState = { kind: "reading", dirty: false, changed: false, mine: false, path: null, error: null };
    found = { src, draft: null, other: false, failed: false, unstored: false, stored: true, writes: 0, path: null, error: null, turn: Promise.resolve(), state, hears: new Set() };
    found.turn = load(found);
    slots.set(src, found);
  }
  return found;
}

function publish(s: Slot) {
  const { state } = s;
  const held = s.base || s.theirs || (s.draft !== null && (s.failed || s.other));
  const kind = held ? "text" : s.other ? "other" : s.failed ? "failed" : "reading";
  const dirty = s.draft !== null;
  const changed = s.theirs !== undefined;
  const mine = s.own !== undefined && s.own === s.base?.revision;
  const error = s.error ?? (s.unstored ? t("code.saveFailed") : null);
  if (kind === state.kind && dirty === state.dirty && changed === state.changed && mine === state.mine && s.path === state.path && error === state.error) return;
  s.state = { kind, dirty, changed, mine, path: s.path, error };
  for (const listener of listeners) listener();
}

function setDraft(s: Slot, text: string | null) {
  s.draft = text;
  if (text === null) s.error = null;
  const write = ++s.writes;
  const kept = { text, base: s.base?.revision ?? s.from };
  s.stored = text === null;
  guard();
  // an update reload waits for the draft to reach storage
  void holdReload(inStore("readwrite", store => text === null ? store.delete(s.src) : store.put(kept, s.src))).then(() => true, () => false).then(stored => {
    if (write !== s.writes) return;
    s.stored = text === null || stored;
    s.unstored = !s.stored;
    publish(s);
    guard();
  });
}

const ask = (event: BeforeUnloadEvent) => event.preventDefault();

/** While text is only in this window, refused by storage or not in it yet, reloads wait and closing asks. */
function guard() {
  const open = [...slots.values()].some(slot => !slot.stored);
  if (open === (release !== undefined)) return;
  window.ogb?.setUnsaved?.(open);
  if (open) {
    void holdReload(new Promise<void>(resolve => (release = resolve)));
    // the desktop app asks in its own close prompt, and a page that blocks unload would stop that close
    if (!window.ogb) window.addEventListener("beforeunload", ask);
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
  } else if (landed || disk.revision === (s.base?.revision ?? s.from)) {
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
      if (res.status === 404) {
        s.from = s.base?.revision ?? s.from;
        s.base = s.theirs = undefined;
      }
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

/** Saves over the version the text was typed from, and over nothing newer. */
export function saveDraft(src: string): Promise<void> {
  const s = slot(src);
  return inTurn(s, () => save(s));
}

/** The text the editor shows. */
export function fileText(src: string): string {
  const s = slot(src);
  return s.draft ?? s.base?.text ?? "";
}

/** Hears text the editor did not type itself. */
export function watchFileText(src: string, hear: () => void): () => void {
  const { hears } = slot(src);
  hears.add(hear);
  return () => { hears.delete(hear); };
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
  s.from = undefined;
  s.theirs = undefined;
  setDraft(s, s.draft);
  publish(s);
}

export function useFileState(src: string): FileState {
  const state = () => slot(src).state;
  return useSyncExternalStore(subscribe, state, state);
}

/** Which of these files hold text not saved yet. */
export function useDirtyFiles(srcs: readonly string[]): ReadonlySet<string> {
  const list = () => srcs.filter(src => slot(src).state.dirty).join("\n");
  const dirty = useSyncExternalStore(subscribe, list, list);
  return useMemo(() => new Set(dirty.split("\n")), [dirty]);
}
