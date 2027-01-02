import { VISITOR_DOOR, type VisitorError, type VisitorFile, type VisitorFrame, type VisitorJoined, type VisitorLine, type VisitorLineMarks, type VisitorLook, type VisitorMedia, type VisitorMediaKind } from "../../shared/visitors";
import type { GuestLink } from "./seat";

/** Why there is no answer yet: too many ask, this phone has no net, or the PC behind the link is silent. Each passes by itself. */
export type Wait = "busy" | "offline" | "away";

export class DoorError extends Error {
  readonly code: VisitorError | Wait;
  constructor(code: VisitorError | Wait) {
    super(code);
    this.code = code;
  }
}

const silence = () => new DoorError(navigator.onLine === false ? "offline" : "away");
export const doorCode = (error: unknown): VisitorError | Wait => (error instanceof DoorError ? error : silence()).code;
export function waitOf(error: unknown): Wait | null {
  const code = doorCode(error);
  return code === "busy" || code === "offline" || code === "away" ? code : null;
}

/** Ends early when the net is back, when the page is looked at again, or on the signal. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const seen = () => document.visibilityState === "visible" && done();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      window.removeEventListener("online", done);
      document.removeEventListener("visibilitychange", seen);
      resolve();
    };
    const timer = setTimeout(done, signal.aborted ? 0 : ms);
    signal.addEventListener("abort", done);
    window.addEventListener("online", done);
    document.addEventListener("visibilitychange", seen);
  });
}

export const BUSY_MS = 4_000;
const SILENT_MS = 3_000;

/** Asks until there is an answer, a yes or a no, and tells meanwhile what it waits for. */
export async function untilAnswered<T>(request: () => Promise<T>, waiting: (why: Wait) => void, signal: AbortSignal): Promise<T> {
  for (;;) {
    try {
      return await request();
    } catch (error) {
      const why = waitOf(error);
      if (!why || signal.aborted) throw error;
      waiting(why);
      await pause(why === "busy" ? BUSY_MS : SILENT_MS, signal);
      if (signal.aborted) throw error;
    }
  }
}

export const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const ANSWER_MS = 20_000;
const CODES: ReadonlySet<string> = new Set(["link-ended", "name-taken", "bad-name", "busy", "ended", "bad request", "not found", "too-big", "type"] satisfies VisitorError[]);

function refusal(status: number, body: unknown): DoorError {
  const code = (body as { error?: unknown } | null)?.error;
  if (typeof code === "string" && CODES.has(code)) return new DoorError(code as VisitorError);
  return new DoorError(status === 429 ? "busy" : status === 413 ? "too-big" : "away");
}

async function ask<T>(path: string, init: RequestInit, read: (answer: Response) => Promise<T> = (answer) => answer.json(), ms = ANSWER_MS): Promise<T> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), ms);
  try {
    const answer = await fetch(VISITOR_DOOR + path, { ...init, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: late.signal });
    if (!answer.ok) throw refusal(answer.status, await answer.json().catch(() => null));
    return await read(answer);
  } catch (error) {
    throw error instanceof DoorError ? error : silence();
  } finally {
    clearTimeout(timer);
  }
}

const post = (fields: object, key?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
  body: JSON.stringify(fields),
});

export const look = (link: GuestLink) => ask<VisitorLook>("look", post(link));
export const join = (link: GuestLink, name: string, joinId: string) => ask<VisitorJoined>("join", post({ ...link, name, joinId }));

/** One guest's way through the door. */
export class Door {
  private readonly key: string;
  constructor(key: string) {
    this.key = key;
  }

  private get headers() {
    return { authorization: `Bearer ${this.key}` };
  }

  /** Reads frames until the stream ends. `beat` hears every byte, also the comment lines that only say "still here". */
  async stream(after: number | undefined, signal: AbortSignal, beat: () => void, take: (frame: VisitorFrame) => void, first = 0): Promise<void> {
    const answer = await fetch(`${VISITOR_DOOR}stream?marks=${first}${after === undefined ? "" : `&after=${after}`}`, { headers: this.headers, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal });
    if (!answer.ok) throw refusal(answer.status, await answer.json().catch(() => null));
    if (!answer.body || !answer.headers.get("content-type")?.startsWith("text/event-stream")) throw new DoorError("away");
    const reader = answer.body.getReader();
    const text = new TextDecoder();
    let rest = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      beat();
      rest += text.decode(value, { stream: true });
      const rows = rest.split(/\r?\n/);
      rest = rows.pop()!;
      for (const row of rows) if (row.startsWith("data:")) take(JSON.parse(row.slice(5)) as VisitorFrame);
    }
  }

  async older(before: number) {
    return ask<{ lines: VisitorLine[]; more: boolean; marks?: VisitorLineMarks[] }>(`lines?before=${before}`, { headers: this.headers });
  }

  media(kind: VisitorMediaKind, before?: number) {
    return ask<VisitorMedia>(`media?kind=${kind}${before ? "&before=" + before : ""}`, { headers: this.headers });
  }

  async page(id: string) {
    const { url } = await ask<{ url: string }>(`files/${encodeURIComponent(id)}/page`, { method: "POST", headers: this.headers });
    if (!url.startsWith(VISITOR_DOOR) || !/^page\/[A-Za-z0-9_-]{43}\/$/.test(url.slice(VISITOR_DOOR.length))) throw new DoorError("bad request");
    return url;
  }

  async send(line: { sendId: string; text: string; fileIds?: string[] }) {
    return (await ask<{ line: VisitorLine }>("send", post(line, this.key))).line;
  }

  async react(mark: { lineId: string; emoji: string; on: boolean }): Promise<void> {
    await ask("react", post(mark, this.key));
  }

  /** XMLHttpRequest, because fetch does not tell how much of an upload is out. */
  upload(file: Blob, name: string, progress: (part: number) => void, signal: AbortSignal): Promise<VisitorFile> {
    return new Promise((resolve, reject) => {
      const call = new XMLHttpRequest();
      let quiet: ReturnType<typeof setTimeout>;
      const heard = () => {
        clearTimeout(quiet);
        quiet = setTimeout(() => call.abort(), 40_000);
      };
      const done = (act: () => void) => () => {
        clearTimeout(quiet);
        act();
      };
      call.open("POST", `${VISITOR_DOOR}files?name=${encodeURIComponent(name)}`);
      call.setRequestHeader("authorization", `Bearer ${this.key}`);
      call.setRequestHeader("content-type", file.type || "application/octet-stream");
      call.responseType = "json";
      call.upload.onprogress = (event) => {
        heard();
        if (event.lengthComputable) progress(event.loaded / event.total);
      };
      call.onload = done(() => {
        const answer = call.response as { file?: VisitorFile } | null;
        if (call.status === 200 && answer?.file) resolve(answer.file);
        else reject(refusal(call.status, answer));
      });
      call.onerror = call.onabort = done(() => reject(silence()));
      signal.addEventListener("abort", () => call.abort());
      heard();
      call.send(file);
    });
  }

  async picture(path: string): Promise<Blob> {
    return ask(path, { headers: this.headers }, (answer) => answer.blob(), 60_000);
  }

  async open(fileId: string, how: "open" | "play" = "open"): Promise<string> {
    const { url } = await ask<{ url: string }>(`files/${encodeURIComponent(fileId)}/${how}`, { method: "POST", headers: this.headers });
    const target = new URL(url, location.href);
    if (target.origin !== location.origin) throw new DoorError("bad request");
    return target.href;
  }

  async leave(): Promise<void> {
    await ask("leave", { method: "POST", headers: this.headers });
  }
}
