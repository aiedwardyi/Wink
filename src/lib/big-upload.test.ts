// @vitest-environment happy-dom
import { mkdtempSync, readFileSync, rmSync, truncateSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createUploads } from "../../server/uploads.ts";
import { dropUpload, forgetUpload, MAX_FAILURES, queueUpload, startUpload, uploadJobs, UploadError, uploadErrorKey } from "./big-upload";

const ID = "0f0e0d0c-0b0a-4000-8000-000000000001";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const file = () => new File([new TextEncoder().encode("0123456789")], "meeting.mp4", { type: "video/mp4", lastModified: 7 });

describe("startUpload", () => {
  it("sends file.slice bodies and resumes from the server offset after a failed chunk", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const arrayBuffer = vi.spyOn(Blob.prototype, "arrayBuffer");
    const chunks: Array<{ offset: number; body: unknown; size: number }> = [];
    let failed = false;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/uploads") {
        expect(JSON.parse(String(init?.body))).toEqual({ name: "meeting.mp4", size: 10, type: "video/mp4", lastModified: 7 });
        return Response.json({ id: ID, offset: 0, chunkBytes: 4 }, { status: 201 });
      }
      if (url === `/api/uploads/${ID}`) return Response.json({ offset: 6, size: 10, done: false });
      const offset = Number(new URL(url, "http://x").searchParams.get("offset"));
      const body = init?.body;
      const size = body instanceof Blob ? body.size : -1;
      chunks.push({ offset, body, size });
      if (offset === 4 && !failed) {
        failed = true;
        throw new TypeError("network down");
      }
      const next = offset + size;
      return next === 10
        ? Response.json({ offset: 10, done: true, path: "C:\\Wink\\meeting.mp4", name: "meeting.mp4", size: 10, type: "video/mp4" })
        : Response.json({ offset: next });
    });
    vi.stubGlobal("fetch", fetcher);
    const phases: string[] = [];
    const run = startUpload(file(), { onPhase: (phase) => phases.push(phase) });
    await vi.runAllTimersAsync();
    await expect(run).resolves.toEqual({ path: "C:\\Wink\\meeting.mp4", name: "meeting.mp4", size: 10, type: "video/mp4" });
    expect(chunks.map((chunk) => chunk.offset)).toEqual([0, 4, 6]);
    expect(chunks.every((chunk) => chunk.body instanceof Blob)).toBe(true);
    expect(chunks.map((chunk) => chunk.size)).toEqual([4, 4, 4]);
    expect(fetcher).toHaveBeenCalledWith(`/api/uploads/${ID}`, expect.anything());
    expect(phases).toEqual(["resuming", "uploading"]);
    // only a 1-byte probe after the network error; chunks stream as slices
    expect(arrayBuffer.mock.contexts.every((blob) => blob instanceof Blob && blob.size <= 1)).toBe(true);
  });

  it("deletes the session when aborted", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/uploads") return Promise.resolve(Response.json({ id: ID, offset: 0, chunkBytes: 4 }, { status: 201 }));
      if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });
    vi.stubGlobal("fetch", fetcher);
    const run = startUpload(file(), { signal: controller.signal });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).toHaveBeenCalledWith(`/api/uploads/${ID}`, { method: "DELETE" });
  });

  it("maps a 507 disk_full to the disk-full message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ code: "disk_full", error: "No space left" }, { status: 507 })));
    const run = startUpload(file());
    await expect(run).rejects.toBeInstanceOf(UploadError);
    await expect(run).rejects.toMatchObject({ key: "composer.uploadDiskFull" });
    expect(uploadErrorKey("busy")).toBe("composer.uploadBusy");
  });

  it.each([
    [{ code: "save_denied" }, "composer.uploadSaveDenied"],
    [{ code: "save_failed" }, "composer.uploadSaveFailed"],
    [{ code: "INTERNAL_ERROR" }, "composer.uploadSaveFailed"],
  ] as const)("tries HTTP 500 (%o) again and names the PC's reason once the tries are used up", async (body, expectedKey) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let chunks = 0;
    const phases: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/uploads") return Response.json({ id: ID, offset: 0, chunkBytes: 16 }, { status: 201 });
      if (url === `/api/uploads/${ID}`) return Response.json({ offset: 0, size: 10, done: false });
      chunks++;
      return Response.json(body, { status: 500 });
    }));
    const run = startUpload(file(), { onPhase: (phase, refused) => phases.push([phase, refused]) });
    const settled = expect(run).rejects.toMatchObject({ key: expectedKey });
    await vi.runAllTimersAsync();
    await settled;
    expect(chunks).toBe(MAX_FAILURES);
    expect(phases).toEqual(Array(MAX_FAILURES - 1).fill(["resuming", true]));
  });

  it.each([408, 500, 502])("gets a file through a passing HTTP %i", async (status) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let chunks = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/uploads") return Response.json({ id: ID, offset: 0, chunkBytes: 16 }, { status: 201 });
      if (url === `/api/uploads/${ID}`) return Response.json({ offset: 0, size: 10, done: false });
      if (++chunks < 3) return Response.json({ code: "save_denied" }, { status });
      return Response.json({ offset: 10, done: true, path: "C:\\Wink\\meeting.mp4" });
    }));
    const run = expect(startUpload(file())).resolves.toMatchObject({ path: "C:\\Wink\\meeting.mp4" });
    await vi.runAllTimersAsync();
    await run;
    expect(chunks).toBe(3);
  });

  it("says the PC stopped answering when the last try got no answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let chunks = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/uploads") return Response.json({ id: ID, offset: 0, chunkBytes: 16 }, { status: 201 });
      if (url === `/api/uploads/${ID}`) return Response.json({ offset: 0, size: 10, done: false });
      if (++chunks < MAX_FAILURES) return Response.json({ code: "save_denied" }, { status: 500 });
      throw new TypeError("network down");
    }));
    const run = expect(startUpload(file())).rejects.toMatchObject({ key: "composer.uploadNoAnswer" });
    await vi.runAllTimersAsync();
    await run;
  });

  it("starts an upload past 10 GB and leaves the size to the disk", async () => {
    const size = 11 * 1024 ** 3;
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ code: "disk_full" }, { status: 507 }));
    vi.stubGlobal("fetch", fetcher);
    const huge = { name: "meeting.mp4", type: "video/mp4", lastModified: 7, size, slice: () => new Blob([]) };
    await expect(startUpload(huge)).rejects.toMatchObject({ key: "composer.uploadDiskFull" });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toMatchObject({ name: "meeting.mp4", size });
  });

  it("keeps one screen lock across a reconnect and takes a new one only after the browser drops it", async () => {
    class FakeSentinel extends EventTarget {
      released = false;
      release = vi.fn(async () => this.revoke());
      revoke() {
        this.released = true;
        this.dispatchEvent(new Event("release"));
      }
    }
    const locks: FakeSentinel[] = [];
    Object.defineProperty(navigator, "wakeLock", {
      configurable: true,
      value: { request: vi.fn(async () => locks[locks.push(new FakeSentinel()) - 1]) },
    });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    let chunks = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/uploads") return Response.json({ id: ID, offset: 0, chunkBytes: 16 }, { status: 201 });
      if (url === `/api/uploads/${ID}`) return Response.json({ offset: 0, size: 10, done: false });
      if (chunks++ < 2) {
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        );
      }
      return Response.json({ offset: 10, done: true, path: "C:\\Wink\\meeting.mp4" });
    }));
    try {
      const run = startUpload(file());
      await vi.waitFor(() => expect(chunks).toBe(1));
      window.dispatchEvent(new Event("online"));
      await vi.waitFor(() => expect(chunks).toBe(2));
      expect(locks).toHaveLength(1);
      locks[0]!.revoke();
      document.dispatchEvent(new Event("visibilitychange"));
      await run;
      expect(locks).toHaveLength(2);
      expect(locks[0]!.release).not.toHaveBeenCalled();
      expect(locks[1]!.release).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(navigator, "wakeLock");
      Reflect.deleteProperty(document, "visibilityState");
    }
  });
});

describe("a file picked while another one's upload is unfinished", () => {
  const LEFT = 40;
  const dirs: string[] = [];
  let sent: number[] = [];
  let compare: () => void = () => {};
  afterEach(() => {
    compare = () => {};
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** The page's fetch, answered by the PC's own upload routes. */
  function openPc() {
    const dir = mkdtempSync(join(tmpdir(), "picked-again-"));
    dirs.push(dir);
    sent = [];
    const uploads = createUploads({ dir: () => dir, statfs: () => ({ bavail: 2 ** 50, bsize: 1 }) });
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
      const url = new URL(path, "http://wink.test");
      if (url.searchParams.has("from")) compare();
      if (url.searchParams.has("offset")) sent.push(Number(url.searchParams.get("offset")));
      const body = init.body instanceof Blob ? Buffer.from(await init.body.arrayBuffer()) : Buffer.from(String(init.body ?? ""));
      return new Promise<Response>((resolve, reject) => {
        let status = 200;
        const res = { writeHead: (code: number) => (status = code), end: (text?: string) => resolve(new Response(text, { status })) };
        const req = Object.assign(Readable.from([body]), { headers: {} });
        uploads.handle(req as unknown as IncomingMessage, res as unknown as ServerResponse, init.method ?? "GET", url.pathname, url).catch(reject);
      });
    });
  }

  /** Same name, size and date for every one; only `at` holds another byte. */
  const pick = (at: number) => new File([Uint8Array.from({ length: 100 }, (_, i) => (i === at ? 0 : i + 1))], "disk.img", { lastModified: 7 });
  const bytesOf = async (file: File) => Buffer.from(await file.arrayBuffer());

  it("keeps both files when another device finishes before the first chunk arrives", async () => {
    openPc();
    const [first, second] = [pick(0), pick(1)];
    const send = fetch;
    let other: string | undefined;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path.includes("/chunk")) {
        vi.stubGlobal("fetch", send);
        other = (await startUpload(second)).path;
      }
      const response = await send(path, init);
      if (response.status === 409) window.dispatchEvent(new Event("online"));
      return response;
    });
    const original = await startUpload(first);
    expect(readFileSync(original.path)).toEqual(await bytesOf(first));
    expect(readFileSync(other!)).toEqual(await bytesOf(second));
  });

  /** An upload of `file` whose page closed after `bytes` arrived. */
  async function leave(file: File, bytes: number, except: string[] = []): Promise<string> {
    const { name, size, type, lastModified } = file;
    const { id } = await (await fetch("/api/uploads", { method: "POST", body: JSON.stringify({ name, size, type, lastModified, except }) })).json();
    await fetch(`/api/uploads/${id}/chunk?offset=0`, { method: "POST", body: file.slice(0, bytes) });
    sent = [];
    return id;
  }

  it("leaves a busy upload to its sender even while the two files still match", async () => {
    openPc();
    const [first, second] = [pick(98), pick(99)];
    const id = await leave(first, LEFT);
    const send = fetch;
    let conflicts = 0;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (path.startsWith(`/api/uploads/${id}/chunk`)) {
        const at = LEFT + conflicts++;
        await send(path, { method: "POST", body: first.slice(at, at + 1) });
        window.dispatchEvent(new Event("online"));
      }
      return send(path, init);
    });
    const done = await startUpload(second);
    expect(readFileSync(done.path)).toEqual(await bytesOf(second));
    expect(conflicts).toBe(1);
    vi.stubGlobal("fetch", send);
    expect(readFileSync((await startUpload(first)).path)).toEqual(await bytesOf(first));
  });

  it("checks even one part that arrived while the first request was lost", async () => {
    openPc();
    const file = pick(0);
    const send = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      if (!path.includes("/chunk")) return send(path, init);
      vi.stubGlobal("fetch", send);
      await leave(pick(1), LEFT);
      window.dispatchEvent(new Event("online"));
      throw new TypeError("network down");
    });
    expect(readFileSync((await startUpload(file)).path)).toEqual(await bytesOf(file));
  });

  it.each([["in the box", false], ["on the first one's chip", true]])("sends every byte of a second file that only looks the same, picked %s", async (_where, onChip) => {
    openPc();
    const [first, second] = [pick(LEFT / 2), pick(LEFT / 2 + 1)];
    const id = await leave(first, LEFT);
    const done = await startUpload(second, onChip ? { uploadId: id } : {});
    expect(readFileSync(done.path)).toEqual(await bytesOf(second));
    sent = [];
    const again = await startUpload(first);
    expect(sent).toEqual([LEFT]);
    expect(readFileSync(again.path)).toEqual(await bytesOf(first));
  });

  it("goes on with the same file where it stopped, also after the line drops while the two compare", async () => {
    openPc();
    const file = pick(0);
    await leave(file, LEFT);
    compare = () => {
      compare = () => {};
      window.dispatchEvent(new Event("online"));
      throw new TypeError("network down");
    };
    const done = await startUpload(file);
    expect(sent).toEqual([LEFT]);
    expect(readFileSync(done.path)).toEqual(await bytesOf(file));
  });

  it("does not take the line dropping while the two compare for a match", async () => {
    openPc();
    const second = pick(LEFT / 2);
    await leave(pick(0), LEFT);
    compare = () => {
      compare = () => {};
      window.dispatchEvent(new Event("online"));
      throw new TypeError("network down");
    };
    expect(readFileSync((await startUpload(second)).path)).toEqual(await bytesOf(second));
  });

  it.each([0, 1, 2, 3, 4])("sees one other byte in the 16 MB after %i times 16 MB", async (nth) => {
    openPc();
    const part = 16 * 1024 ** 2;
    const file = {
      name: "disk.img", size: 5 * part + 1, type: "", lastModified: 7,
      slice: (from = 0, to = 0) => {
        const bytes = new Uint8Array(to - from);
        bytes[nth * part + 9 - from] = 1;
        return new Blob([bytes]);
      },
    };
    const id = await leave(file as File, 0);
    truncateSync(join(dirs[0]!, ".uploading", `${id}.part`), 5 * part);
    const stop = new AbortController();
    const onProgress = (at: number) => at === 0 && stop.abort();
    await expect(startUpload(file, { signal: stop.signal, onProgress })).rejects.toThrow("upload cancelled");
  });

  it("finds its own part among two that look the same", async () => {
    openPc();
    const [first, second] = [pick(0), pick(1)];
    await leave(second, LEFT + 10, [await leave(first, LEFT)]);
    await startUpload(second);
    expect(sent).toEqual([LEFT + 10]);
    sent = [];
    await startUpload(first);
    expect(sent).toEqual([LEFT]);
  });

  it("hands back a finished file only to the pick it came from", async () => {
    openPc();
    const [first, second] = [pick(0), pick(1)];
    const id = await leave(first, first.size);
    const done = await startUpload(first, { uploadId: id });
    expect(sent).toEqual([]);
    const other = await startUpload(second, { uploadId: id });
    expect(readFileSync(done.path)).toEqual(await bytesOf(first));
    expect(readFileSync(other.path)).toEqual(await bytesOf(second));
  });
});

describe("queueUpload", () => {
  it("saves a big picture whole and its smaller copy, and hands back both paths", async () => {
    vi.stubGlobal("OffscreenCanvas", class {});
    vi.stubGlobal("Worker", class {
      onmessage: ((event: { data: Blob }) => void) | null = null;
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: new Blob([new Uint8Array(3)], { type: "image/webp" }) }));
      }
      terminate() {}
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/uploads") return Response.json({ id: ID, offset: 0, chunkBytes: 16 }, { status: 201 });
      if (url === "/api/attachments") {
        expect(new Headers(init?.headers).get("content-type")).toBe("image/webp");
        return Response.json({ path: "/data/attachments/small.webp", mime: "image/webp", bytes: 3 }, { status: 201 });
      }
      return Response.json({ offset: 10, done: true, path: "/Downloads/Wink/big.png", name: "big.png", size: 10, type: "image/png" });
    }));
    const save = vi.fn();
    queueUpload("chip", new File([new Uint8Array(10)], "big.png", { type: "image/png" }), undefined, save, true);
    await vi.waitFor(() => expect(uploadJobs().get("chip")?.phase).toBe("done"));
    expect(save).toHaveBeenCalledWith({ path: "/Downloads/Wink/big.png", name: "big.png", size: 10, type: "image/png", preview: "/data/attachments/small.webp" }, ID);
    forgetUpload("chip");
  });

  it("goes on with the next file when a picture is taken away before its smaller copy is made", async () => {
    const terminate = vi.fn();
    vi.stubGlobal("OffscreenCanvas", class {});
    vi.stubGlobal("Worker", class {
      postMessage() {}
      terminate = terminate;
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url === "/api/uploads"
        ? Response.json({ id: ID, offset: 0, chunkBytes: 16 }, { status: 201 })
        : Response.json({ offset: 10, done: true, path: "/Downloads/Wink/a", name: "a", size: 10, type: "image/png" })));
    queueUpload("big", new File([new Uint8Array(10)], "big.png", { type: "image/png" }), undefined, undefined, true);
    queueUpload("next", file());
    await vi.waitFor(() => expect(uploadJobs().get("big")?.sent).toBe(10));
    dropUpload("big");
    await vi.waitFor(() => expect(uploadJobs().get("next")?.phase).toBe("done"));
    expect(terminate).toHaveBeenCalledOnce();
    forgetUpload("next");
  });
});

describe("upload lanes and unreadable files", () => {
  it("sends a picture while a big upload in another chat is still going", async () => {
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/uploads") return Promise.resolve(Response.json({ id: ID, offset: 0, chunkBytes: 4 }, { status: 201 }));
      return new Promise<Response>(() => {});
    }));
    const video = new AbortController();
    queueUpload("video", file(), undefined, undefined, false);
    const picture = vi.fn(async () => ({ path: "/data/attachments/a.png", name: "image.png", size: 3, type: "image/png" }));
    queueUpload("picture", new File([new Uint8Array(3)], "image.png", { type: "image/png" }), undefined, undefined, false, picture);
    await vi.waitFor(() => expect(uploadJobs().get("picture")?.phase).toBe("done"));
    expect(picture).toHaveBeenCalledTimes(1);
    expect(uploadJobs().get("video")?.phase).toBe("uploading");
    video.abort();
    dropUpload("video");
    forgetUpload("picture");
  });

  it("stops at once and says why when the file changed after it was picked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const changed = new DOMException("The requested file could not be read", "NotReadableError");
    class Stale extends Blob {
      override arrayBuffer(): Promise<ArrayBuffer> {
        return Promise.reject(changed);
      }
    }
    const stale = { name: "showreel.mp4", type: "video/mp4", lastModified: 7, size: 10, slice: () => new Stale([]) };
    let chunks = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/uploads") return Response.json({ id: ID, offset: 0, chunkBytes: 4 }, { status: 201 });
      if (url === `/api/uploads/${ID}`) return Response.json({ offset: 0, size: 10, done: false });
      chunks++;
      throw new TypeError("Failed to fetch");
    }));
    const run = startUpload(stale);
    const settled = expect(run).rejects.toMatchObject({ key: "composer.uploadFileChanged" });
    await vi.runAllTimersAsync();
    await settled;
    expect(chunks).toBe(1);
  });
});
