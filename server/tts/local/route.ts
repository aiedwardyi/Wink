import type { IncomingMessage, ServerResponse } from "node:http";
import { byteRange } from "../../byte-range.ts";
import { phrases, type Phrase } from "./text.ts";

type Update = { progress: number } | { total: number } | { bytes: Buffer; duration?: number };
export type Produce = (parts: Phrase[], send: (update: Update) => void, signal: AbortSignal) => Promise<void>;
type Source = (thread: string, message: string, joined: boolean) => string | undefined;

export function readable(row?: { role: string; kind: string; text?: string; author?: { kind: string } }) {
  if (row?.role === "bot" && row.kind === "text" && (!row.author || row.author.kind === "bot")) return row.text;
}

function reply(res: ServerResponse, status: number, body: { error?: string; progress?: number; total?: number; length?: number; duration?: number; done?: boolean } = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function reading(text: string, remove: () => void, reserve: (size: number) => void) {
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  const audio: Buffer[] = [];
  let length = 0;
  let total = 0;
  let duration: number | undefined;
  let progress: number | undefined;
  let error: string | undefined;
  let done = false;
  let timer: NodeJS.Timeout | undefined;
  function dispose() {
    clearTimeout(timer);
    remove();
    controller.abort();
    for (const update of listeners) update();
  }
  function schedule() {
    clearTimeout(timer);
    // Safari closes its two-byte probe before opening the media request.
    if (!listeners.size) timer = setTimeout(dispose, done ? 900_000 : 30_000).unref();
  }
  function publish(update: Update) {
    if (controller.signal.aborted) return;
    if ("progress" in update) progress = update.progress;
    else if ("total" in update) {
      total = update.total;
      if (total > 8_000_000) throw Error("length");
      reserve(total);
      progress = undefined;
    } else {
      audio.push(update.bytes);
      length += update.bytes.length;
      duration = update.duration;
    }
    for (const update of listeners) update();
  }
  return {
    text, dispose,
    busy: () => !done,
    size: () => total,
    status(res: ServerResponse, wait: boolean) {
      if (!done && !length) schedule();
      function send() {
        if (res.destroyed || res.writableEnded) return;
        if (controller.signal.aborted) return reply(res,404,{error:"missing"});
        reply(res,200,{progress,error,total,length,duration,done});
      }
      if (!wait || done || progress !== undefined || length || listeners.size >= 6) return send();
      const wake = () => {
        if (done || length || progress !== undefined || controller.signal.aborted) send();
      };
      const timeout = setTimeout(send, 10_000);
      listeners.add(wake);
      res.once("close",()=>{
        clearTimeout(timeout);
        listeners.delete(wake);
        if (!controller.signal.aborted) schedule();
      });
    },
    async start(parts: Phrase[], produce: Produce) {
      schedule();
      try {
        await produce(parts, publish, controller.signal);
        if (!total || total !== length) error = "failed";
      } catch (e) {
        const reason = e instanceof Error ? e.message : "";
        error = ["memory","download","length","worker","loading","planning","synthesis","encoding"].includes(reason) ? reason : "failed";
      }
      done = true;
      if (controller.signal.aborted) return;
      if (error) {
        console.warn("[reading] Could not read message (" + error + ")");
        if (!["memory","download","length"].includes(error)) error = "failed";
      }
      for (const update of listeners) update();
      schedule();
    },
    listen(req: IncomingMessage, res: ServerResponse) {
      if (listeners.size >= 6) return reply(res, 429, { error: "failed" });
      clearTimeout(timer);
      let next = 0, offset = 0, start = 0, end = 0;
      const pump = () => {
        if (res.destroyed || res.writableEnded) return;
        if (controller.signal.aborted) return void res.destroy();
        if (error) return res.headersSent ? void res.destroy() : reply(res, 503, { error });
        if (!total || res.writableNeedDrain) return;
        if (!res.headersSent) {
          const range = byteRange(req.headers.range, total);
          if (range === "bad") {
            res.writeHead(416, { "content-range": "bytes */" + total });
            res.end();
            return;
          }
          start = range === "all" ? 0 : range.start;
          end = range === "all" ? total : range.end + 1;
          if (range !== "all") res.setHeader("content-range", "bytes " + start + "-" + (end - 1) + "/" + total);
          res.writeHead(range === "all" ? 200 : 206, {
            "accept-ranges": "bytes", "content-type": "audio/mpeg", "cache-control": "private, no-store",
            "content-length": end - start,
          });
          res.flushHeaders();
          if (req.method === "HEAD") return void res.end();
        }
        while (next < audio.length && offset < end) {
          const chunk = audio[next++];
          const from = Math.max(0, start - offset);
          const to = Math.min(chunk.length, end - offset);
          offset += chunk.length;
          if (to > from && !res.write(chunk.subarray(from, to))) return;
        }
        if (offset >= end) res.end();
      };
      listeners.add(pump);
      res.on("drain", pump);
      res.once("close", () => {
        listeners.delete(pump);
        if (!controller.signal.aborted) schedule();
      });
      pump();
    },
  };
}

export function readingRoute(source: Source, produce: Produce) {
  const jobs = new Map<string, ReturnType<typeof reading>>();
  // A close can overtake the original request on a different connection.
  const stopped = new Set<string>();
  return (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const id = url.pathname.slice("/api/tts/read/".length);
    const thread = url.searchParams.get("thread") ?? "";
    const message = url.searchParams.get("message") ?? "";
    const joined = url.searchParams.has("room");
    if (!/^[\w-]{16,64}$/.test(id) || ![thread,message].every(s => /^[\w.:-]{1,200}$/.test(s))) return reply(res, 400);
    const key = JSON.stringify([id,thread,message,joined]);
    let job = jobs.get(key);
    if (req.method === "DELETE") {
      stopped.add(key);
      if (stopped.size > 64) stopped.delete(stopped.values().next().value!);
      job?.dispose();
      return reply(res, 200);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return reply(res, 405);
    if (stopped.has(key)) return reply(res, 404, {error:"missing"});
    const text = source(thread, message, joined);
    if (!text || (job && text !== job.text)) return reply(res, 404, {error:"missing"});
    if (text.length > 12000) return reply(res, 413, {error:"length"});
    if (url.searchParams.has("status") || (url.searchParams.has("audio") && !job)) {
      return job ? job.status(res, url.searchParams.has("wait")) : reply(res, 404, {error:"missing"});
    }
    if (!job) {
      const parts = phrases(text);
      if (parts.length > 300 || parts.some(p=>p.text.length > 300)) return reply(res, 413, {error:"length"});
      if (!parts.length) return reply(res, 404, {error:"missing"});
      for (const other of jobs.values()) if (other.busy()) other.dispose();
      if (jobs.size >= 4) jobs.values().next().value?.dispose();
      job = reading(text, () => jobs.delete(key), size => {
        const older = [...jobs.values()].filter(other => other !== job);
        let used = older.reduce((n,other)=>n+other.size(),size);
        for (const other of older) {
          if (used <= 8_000_000) break;
          used -= other.size();
          other.dispose();
        }
      });
      jobs.set(key, job);
      void job.start(parts, produce);
    }
    if (url.searchParams.has("start")) return job.status(res,url.searchParams.has("wait"));
    job.listen(req, res);
  };
}
