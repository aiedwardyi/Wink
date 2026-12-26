import { VISITOR_DOOR, type VisitorError, type VisitorFile, type VisitorFrame, type VisitorJoined, type VisitorLine, type VisitorLook } from "../../shared/visitors";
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

async function ask(path: string, init: RequestInit = {}, ms = ANSWER_MS): Promise<Response> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), ms);
  try {
    const answer = await fetch(VISITOR_DOOR + path, { ...init, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: late.signal });
    if (!answer.ok) throw refusal(answer.status, await answer.json().catch(() => null));
    return answer;
  } catch (error) {
    throw error instanceof DoorError ? error : silence();
  } finally {
    clearTimeout(timer);
  }
}

async function body<T>(answer: Response): Promise<T> {
  try {
    return await answer.json() as T;
  } catch {
    throw silence();
  }
}

const post = (fields: object, key?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
  body: JSON.stringify(fields),
});

export const look = async (link: GuestLink) => body<VisitorLook>(await ask("look", post(link)));
export const join = async (link: GuestLink, name: string, joinId: string) => body<VisitorJoined>(await ask("join", post({ ...link, name, joinId })));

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
  async stream(after: number | undefined, signal: AbortSignal, beat: () => void, take: (frame: VisitorFrame) => void): Promise<void> {
    const answer = await fetch(`${VISITOR_DOOR}stream${after === undefined ? "" : `?after=${after}`}`, { headers: this.headers, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal });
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
    return body<{ lines: VisitorLine[]; more: boolean }>(await ask(`lines?before=${before}`, { headers: this.headers }));
  }

  async send(line: { sendId: string; text: string; fileIds?: string[] }) {
    return (await body<{ line: VisitorLine }>(await ask("send", post(line, this.key)))).line;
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
    return (await ask(path, { headers: this.headers }, 60_000)).blob();
  }

  async open(fileId: string): Promise<string> {
    const { url } = await body<{ url: string }>(await ask(`files/${encodeURIComponent(fileId)}/open`, { method: "POST", headers: this.headers }));
    const target = new URL(url, location.href);
    if (target.origin !== location.origin) throw new DoorError("bad request");
    return target.href;
  }

  async leave(): Promise<void> {
    await ask("leave", { method: "POST", headers: this.headers });
  }
}
