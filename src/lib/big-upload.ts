// Resumable upload of one big file to the PC, in chunks that each finish
// well inside the relay's request timeout. The server's offset is the truth:
// after any error the client asks for it and carries on from there.
import { z } from "zod";

import { holdReload } from "./reload-hold.js";
import { shrunkPicture } from "./shrink-image.js";
import { screenLock } from "./screen-lock.js";
import { noAnswer, relayError, uploadLink, uploadsWaiting, whenBack } from "./upload-link.js";

const UPLOAD_CHUNK_BYTES = 8 * 1024 ** 2;
// a digest needs its bytes whole in memory, and four run at once
const COMPARE_BYTES = 16 * 1024 ** 2;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 30000];
export const MAX_FAILURES = 10;

type UploadPhase = "uploading" | "resuming";
export type UploadDone = { path: string; name: string; size: number; type: string; preview?: string };
export type UploadErrorKey =
  | "composer.uploadDiskFull"
  | "composer.uploadBusy"
  | "composer.uploadFailed"
  | "composer.uploadSaveFailed"
  | "composer.uploadSaveDenied"
  | "composer.uploadTooBig"
  | "composer.uploadKind"
  | "composer.uploadNoAnswer"
  | "composer.uploadFileChanged";

/** A failure retrying will not fix by itself. `key` is what the user reads. */
export class UploadError extends Error {
  constructor(readonly key: UploadErrorKey) {
    super(key);
  }
}

export function uploadErrorKey(code: string | undefined, status?: number): UploadErrorKey {
  if (status === 413) return "composer.uploadTooBig";
  if (status === 415 || code === "unsupported_type") return "composer.uploadKind";
  if (code === "disk_full" || status === 507) return "composer.uploadDiskFull";
  if (code === "busy") return "composer.uploadBusy";
  if (code === "save_denied") return "composer.uploadSaveDenied";
  if (code === "save_failed" || status === 500) return "composer.uploadSaveFailed";
  return "composer.uploadFailed";
}

type UploadFile = Pick<File, "name" | "size" | "type" | "lastModified" | "slice">;

export type UploadOptions = {
  onProgress?: (sent: number) => void;
  /** `refused`: the PC answered the last try but could not take the bytes. */
  onPhase?: (phase: UploadPhase, refused?: boolean) => void;
  onId?: (id: string) => void;
  signal?: AbortSignal;
  /** An earlier session for this file: continue it instead of creating one. */
  uploadId?: string;
};

class Retry extends Error {
  constructor(status: number, readonly refused?: UploadErrorKey) {
    super(String(status));
  }
}

const FATAL_STATUS = new Set([400, 401, 403, 404, 413, 415, 429, 507]);

const Failure = z.object({ code: z.string().optional() }).catch({});
const Created = z.object({ id: z.string(), offset: z.number(), chunkBytes: z.number().optional() });
const Progress = z.object({
  offset: z.number(),
  shared: z.boolean().optional(),
  done: z.boolean().optional(),
  path: z.string().optional(),
  name: z.string().optional(),
  size: z.number().optional(),
  type: z.string().optional(),
});
type Progress = z.infer<typeof Progress>;
const Compared = z.object({ sha256: z.string() });

// A File edited or still being written after it was picked can never be read again; fetch only says "Failed to fetch".
async function unreadable(file: UploadFile, offset: number): Promise<boolean> {
  try {
    await file.slice(offset, offset + 1).arrayBuffer();
    return false;
  } catch {
    return true;
  }
}

async function fail(response: Response): Promise<never> {
  const body = Failure.parse(await response.json().catch(() => ({})));
  const key = uploadErrorKey(body.code, response.status);
  if (FATAL_STATUS.has(response.status)) throw new UploadError(key);
  throw new Retry(response.status, relayError(response.status) ? undefined : key);
}

function done(body: Progress, file: UploadFile): UploadDone {
  return { path: body.path ?? "", name: body.name ?? file.name, size: body.size ?? file.size, type: body.type ?? file.type };
}

/** Whether the PC's first `offset` bytes are this file's: another file can have the same name, size and date. */
async function sameStart(file: UploadFile, id: string, offset: number, signal: AbortSignal): Promise<boolean> {
  const same = async (lane: number) => {
    for (let from = lane * COMPARE_BYTES; from < offset; from += 4 * COMPARE_BYTES) {
      const to = Math.min(offset, from + COMPARE_BYTES);
      const [response, own] = await Promise.all([
        fetch(`/api/uploads/${encodeURIComponent(id)}?from=${from}&to=${to}`, { signal }),
        file.slice(from, to).arrayBuffer().then((bytes) => crypto.subtle.digest("SHA-256", bytes)),
      ]);
      if (!response.ok) await fail(response);
      const { sha256 } = Compared.parse(await response.json());
      if (sha256 !== Array.from(new Uint8Array(own), (byte) => byte.toString(16).padStart(2, "0")).join("")) return false;
    }
    return true;
  };
  return (await Promise.all([0, 1, 2, 3].map(same))).every(Boolean);
}

export function startUpload(file: UploadFile, options: UploadOptions = {}): Promise<UploadDone> {
  return holdReload(run(file, options));
}

async function cancelUpload(id: string): Promise<void> {
  await fetch(`/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
}

async function run(file: UploadFile, options: UploadOptions): Promise<UploadDone> {
  const { onProgress, onPhase, onId, signal } = options;
  let id = options.uploadId ?? "";
  let offset = 0;
  let chunkBytes = UPLOAD_CHUNK_BYTES;
  let failures = 0;
  let resync = Boolean(id);
  // a session from before a reload may be gone; only then does it start over
  let saved = Boolean(id);
  let own = false;
  const others: string[] = [];
  const lock = screenLock();
  // a wake from hiding or a network change skips the back-off and the stale chunk
  let inner = new AbortController();
  let nudged = false;
  let wake: (() => void) | null = null;
  const nudge = () => {
    if (document.visibilityState === "hidden") return;
    lock.take();
    nudged = true;
    inner.abort();
    wake?.();
  };
  const onAbort = () => {
    inner.abort();
    wake?.();
  };
  document.addEventListener("visibilitychange", nudge);
  window.addEventListener("online", nudge);
  signal?.addEventListener("abort", onAbort);
  const pause = (ms: number, link: AbortSignal) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
      link.addEventListener("abort", wake);
    }).finally(() => {
      link.removeEventListener("abort", wake!);
      wake = null;
    });
  const aborted = () => {
    if (id) void cancelUpload(id);
    return new DOMException("upload cancelled", "AbortError");
  };
  try {
    for (;;) {
      if (uploadsWaiting()) await whenBack(signal);
      if (signal?.aborted) throw aborted();
      if (inner.signal.aborted) inner = new AbortController();
      const { current: link, signal: attempt, release } = uploadLink(inner.signal);
      nudged = false;
      let ended: Progress | undefined;
      try {
        if (!id) {
          const response = await fetch("/api/uploads", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: file.name, size: file.size, type: file.type, lastModified: file.lastModified, ...(others.length > 0 && { except: others }) }),
            signal: attempt,
          });
          if (!response.ok) await fail(response);
          const created = Created.parse(await response.json());
          id = created.id;
          offset = created.offset;
          if (created.chunkBytes) chunkBytes = created.chunkBytes;
          onId?.(id);
          onProgress?.(offset);
          if (signal?.aborted) throw aborted();
        } else if (resync) {
          const response = await fetch(`/api/uploads/${encodeURIComponent(id)}`, { signal: attempt, cache: "no-store" });
          if (saved && (response.status === 404 || response.status === 410)) {
            id = "";
            saved = resync = false;
            continue;
          }
          saved = false;
          if (!response.ok) await fail(response);
          const status = Progress.parse(await response.json());
          if (status.done) ended = status;
          if (status.done || status.shared || status.offset >= offset + chunkBytes) own = false;
          offset = status.offset;
          onProgress?.(offset);
          resync = false;
        }
        own ||= await sameStart(file, id, offset, attempt);
        if (!own) {
          others.push(id);
          id = "";
          continue;
        }
        if (ended) return done(ended, file);
        const response = await fetch(`/api/uploads/${encodeURIComponent(id)}/chunk?offset=${offset}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: file.slice(offset, Math.min(file.size, offset + chunkBytes)),
          signal: attempt,
        });
        if (response.status === 409) {
          own = false;
          const busy = Progress.parse(await response.json());
          if (!busy.shared || signal?.aborted) throw new Retry(409);
          others.push(id);
          id = "";
          continue;
        }
        if (!response.ok) await fail(response);
        const body = Progress.parse(await response.json());
        if (failures) onPhase?.("uploading");
        failures = 0;
        offset = body.offset;
        onProgress?.(offset);
        if (body.done) return done(body, file);
      } catch (err) {
        if (signal?.aborted) throw aborted();
        if (err instanceof UploadError) throw err;
        if (!(err instanceof Retry) && (await unreadable(file, offset))) throw new UploadError("composer.uploadFileChanged");
        resync = Boolean(id);
        if (nudged || link.aborted || uploadsWaiting()) continue;
        failures += 1;
        const refused = err instanceof Retry ? err.refused : undefined;
        if (failures >= MAX_FAILURES) throw new UploadError(refused ?? "composer.uploadNoAnswer");
        onPhase?.("resuming", Boolean(refused));
        await pause(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]!, link);
      } finally {
        release();
      }
    }
  } finally {
    lock.release();
    document.removeEventListener("visibilitychange", nudge);
    window.removeEventListener("online", nudge);
    signal?.removeEventListener("abort", onAbort);
  }
}

export type UploadJob = {
  file: UploadFile;
  uploadId?: string;
  sent: number;
  phase: "queued" | UploadPhase | "failed" | "done";
  /** Why it failed, in words the user reads. */
  error?: UploadErrorKey;
  /** It failed because the PC did not answer, not because the PC refused it. */
  unreachable?: boolean;
  refused?: boolean;
  result?: UploadDone;
  controller: AbortController;
  /** Stores the finished chip in its draft before the reload hold lets go. */
  save?: (result: UploadDone, uploadId?: string) => void;
  shrink?: boolean;
  /** Sends the file some other way than in chunks. */
  send?: (signal: AbortSignal) => Promise<UploadDone>;
};

// Module-level so an upload keeps going while its composer is unmounted;
// keyed by chip id. One chunked upload runs at a time; a whole-file send never waits behind it.
let jobs: ReadonlyMap<string, UploadJob> = new Map();
let running: string | null = null;
const sending = new Set<string>();
const listeners = new Set<() => void>();

function setJob(id: string, patch: Partial<UploadJob> | null) {
  const next = new Map(jobs);
  const job = next.get(id);
  if (patch === null) next.delete(id);
  else if (job) next.set(id, { ...job, ...patch });
  else return;
  jobs = next;
  listeners.forEach((listener) => listener());
}

export function uploadJobs(): ReadonlyMap<string, UploadJob> {
  return jobs;
}

export function onUploadJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function pump() {
  for (const [id, job] of jobs) if (job.send && job.phase === "queued" && !sending.has(id)) start(id, job);
  if (running) return;
  const [id, job] = [...jobs].find(([, candidate]) => candidate.phase === "queued" && !candidate.send) ?? [];
  if (id && job) start(id, job);
}

function start(id: string, job: UploadJob) {
  if (job.send) sending.add(id);
  else running = id;
  setJob(id, { phase: "uploading" });
  let uploadId = job.uploadId;
  const base = Promise.all([
    job.send?.(job.controller.signal) ?? startUpload(job.file, {
      uploadId,
      signal: job.controller.signal,
      onId: (next) => {
        uploadId = next;
        setJob(id, { uploadId });
      },
      onProgress: (sent) => setJob(id, { sent }),
      onPhase: (phase, refused) => setJob(id, { phase, refused }),
    }),
    job.shrink && job.file instanceof Blob ? shrunkPicture(job.file, job.controller.signal, id) : undefined,
  ]).then(([done, preview]) => (preview ? { ...done, preview } : done));
  const upload = base.then((result) => {
    if (jobs.get(id)?.controller === job.controller) job.save?.(result, uploadId);
    return result;
  });
  holdReload(upload)
    .then(
      (result) => {
        if (jobs.get(id)?.controller === job.controller) setJob(id, { phase: "done", result, sent: result.size });
      },
      (err) => {
        if (jobs.get(id)?.controller !== job.controller) return;
        const changed = err instanceof DOMException && err.name === "NotReadableError";
        const unreachable = noAnswer(err) || (err instanceof UploadError && err.key === "composer.uploadNoAnswer");
        const error = err instanceof UploadError ? err.key : changed ? "composer.uploadFileChanged" : uploadErrorKey(err?.code, err?.status);
        setJob(id, { phase: "failed", unreachable, error });
      },
    )
    .finally(() => {
      if (job.send) sending.delete(id);
      else running = null;
      pump();
    });
}

export function queueUpload(id: string, file: UploadFile, uploadId?: string, save?: UploadJob["save"], shrink = false, send?: UploadJob["send"]): void {
  const next = new Map(jobs);
  next.set(id, { file, uploadId, sent: 0, phase: "queued", controller: new AbortController(), save, shrink, send });
  jobs = next;
  listeners.forEach((listener) => listener());
  pump();
}

export function retryUpload(id: string): void {
  const job = jobs.get(id);
  if (job?.phase !== "failed") return;
  queueUpload(id, job.file, job.uploadId, job.save, job.shrink, job.send);
}

/** Stops and forgets an upload. Shared parts stay until the PC's idle sweep. */
export function dropUpload(id: string, uploadId?: string): void {
  const job = jobs.get(id);
  setJob(id, null);
  if (job && (running === id || sending.has(id))) {
    job.controller.abort();
    return;
  }
  const target = job?.uploadId ?? uploadId;
  if (target) void cancelUpload(target);
}

/** Forgets a finished upload once its chip holds the result. */
export function forgetUpload(id: string): void {
  setJob(id, null);
}
