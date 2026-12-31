import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

import { waitForFirstPage } from "./renderer-ready.ts";

afterEach(() => vi.useRealTimers());

describe("renderer startup", () => {
  it("leaves health and the first HTML response ahead of the fat import", async () => {
    const source = readFileSync(new URL("./packaged-boot.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const statement = source.split("\n").find((line) => line.startsWith('await startupTiming.track("firstPage"')) ?? "";
    const server = new EventEmitter() as Server;
    const response = new EventEmitter() as ServerResponse;
    let imported = false;
    const boot = runInNewContext(`(async () => { ${statement}; imported(); })()`, {
      startupTiming: { track: (_name: string, work: () => Promise<void>) => work() },
      waitForFirstPage, early: { server }, imported: () => { imported = true; },
    }) as Promise<void>;
    try {
      for (const url of ["/api/health", "/assets/index.js", "/api/internal/google-account"]) {
        server.emit("request", { method: "GET", url }, response);
      }
      server.emit("request", { method: "GET", url: "/" }, response);
      await Promise.resolve();
      expect(imported).toBe(false);
    } finally {
      response.emit("finish");
      await boot;
    }
    expect(imported).toBe(true);
    expect(server.listenerCount("request")).toBe(0);
  });

  it("accepts a direct index page too", async () => {
    const server = new EventEmitter() as Server;
    const response = new EventEmitter() as ServerResponse;
    const ready = waitForFirstPage(server);
    server.emit("request", { method: "GET", url: "/index.html?bot=b1" }, response);
    response.emit("finish");
    await ready;
    expect(server.listenerCount("request")).toBe(0);
  });

  it("sends a new page its files before the fat import, and does not wait for a page the window kept", async () => {
    const staticDir = mkdtempSync(join(tmpdir(), "wink-first-page-"));
    try {
      writeFileSync(join(staticDir, "index.html"), '<script src="/assets/index-a.js"></script><link rel="stylesheet" href="/assets/index-b.css"><link href="/app-icon.svg">');
      const open = async (status: number) => {
        const server = new EventEmitter() as Server;
        const ready = vi.fn();
        const done = waitForFirstPage(server, staticDir).then(ready);
        const send = async (url: string) => {
          const response = Object.assign(new EventEmitter(), { statusCode: url === "/" ? status : 200 }) as unknown as ServerResponse;
          server.emit("request", { method: "GET", url }, response);
          response.emit("finish");
          await Promise.resolve();
          await Promise.resolve();
        };
        await send("/");
        return { server, ready, done, send };
      };

      const fresh = await open(200);
      expect(fresh.ready).not.toHaveBeenCalled();
      await fresh.send("/assets/index-b.css");
      expect(fresh.ready).not.toHaveBeenCalled();
      await fresh.send("/assets/index-a.js");
      await fresh.done;
      expect(fresh.server.listenerCount("request")).toBe(0);

      const kept = await open(304);
      await kept.done;
      expect(kept.server.listenerCount("request")).toBe(0);
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  it("starts with the page's first question for its chats when the window kept some files of a changed page", async () => {
    vi.useFakeTimers();
    const staticDir = mkdtempSync(join(tmpdir(), "wink-first-page-"));
    try {
      writeFileSync(join(staticDir, "index.html"), '<script src="/assets/index-new.js"></script><link rel="stylesheet" href="/assets/kept.css">');
      const server = new EventEmitter() as Server;
      const ready = vi.fn();
      void waitForFirstPage(server, staticDir).then(ready);
      const ask = async (url: string) => {
        const response = Object.assign(new EventEmitter(), { statusCode: 200 }) as unknown as ServerResponse;
        server.emit("request", { method: "GET", url }, response);
        response.emit("finish");
        await Promise.resolve();
        await Promise.resolve();
      };
      for (const url of ["/api/bots?messages=0", "/", "/api/internal/google-account", "/assets/index-new.js"]) await ask(url);
      expect(ready).not.toHaveBeenCalled();
      await ask("/api/bots?messages=30");
      expect(ready).toHaveBeenCalledOnce();
      expect(server.listenerCount("request")).toBe(0);
    } finally {
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  describe("a page still loading here", () => {
    const here = { host: "127.0.0.1:8799", "user-agent": "Wink" };
    const phone = { host: "pc.example.ts.net", "user-agent": "Phone" };
    const page = '<script src="/assets/index-new.js"></script><link rel="stylesheet" href="/assets/index-new.css">';

    async function boot(run: (f: { ready: ReturnType<typeof vi.fn>; ask: (url: string, headers?: object, end?: "finish" | "close" | null) => Promise<EventEmitter> }) => Promise<void>) {
      vi.useFakeTimers();
      const staticDir = mkdtempSync(join(tmpdir(), "wink-first-page-"));
      try {
        writeFileSync(join(staticDir, "index.html"), page);
        const server = new EventEmitter() as Server;
        const ready = vi.fn();
        void waitForFirstPage(server, staticDir).then(ready);
        await run({
          ready,
          ask: async (url, headers = here, end = "finish") => {
            const response = Object.assign(new EventEmitter(), { statusCode: 200 });
            server.emit("request", { method: "GET", url, headers }, response as unknown as ServerResponse);
            if (end) response.emit(end);
            await Promise.resolve();
            await Promise.resolve();
            return response;
          },
        });
        expect(server.listenerCount("request")).toBe(0);
      } finally {
        rmSync(staticDir, { recursive: true, force: true });
      }
    }

    it.each([
      ["a phone", phone, ["/api/bots"]],
      ["a phone that loaded the page too", phone, ["/", "/api/bots"]],
      ["another PC's Wink", { ...here, host: "pc.example.ts.net" }, ["/api/bots"]],
      ["a browser tab open here", { ...here, "user-agent": "Browser" }, ["/api/bots"]],
    ])("gets its files first when %s asks for its chats", (_name, headers, urls) => boot(async ({ ask, ready }) => {
      await ask("/");
      for (const url of urls) await ask(url, headers);
      expect(ready).not.toHaveBeenCalled();
      await ask("/assets/index-new.js");
      await ask("/api/bots");
      expect(ready).toHaveBeenCalledOnce();
    }));

    it("starts for a phone when no window here loads", () => boot(async ({ ask, ready }) => {
      await ask("/", phone);
      await ask("/api/bots", phone);
      expect(ready).toHaveBeenCalledOnce();
    }));

    it.each(["finish", "close"])("starts at the %s of the file under way when its chats were asked for", (end) => boot(async ({ ask, ready }) => {
      await ask("/");
      const file = await ask("/assets/index-new.js", here, null);
      await ask("/api/bots");
      expect(ready).not.toHaveBeenCalled();
      file.emit(end);
      await Promise.resolve();
      await Promise.resolve();
      expect(ready).toHaveBeenCalledOnce();
    }));

    it("is not held by a phone's slow file", () => boot(async ({ ask, ready }) => {
      await ask("/");
      await ask("/assets/index-new.js", phone, null);
      await ask("/api/bots");
      expect(ready).toHaveBeenCalledOnce();
    }));
  });

  it("still starts when no renderer reaches the listener", async () => {
    vi.useFakeTimers();
    const server = new EventEmitter() as Server;
    const ready = vi.fn();
    void waitForFirstPage(server).then(ready);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toHaveBeenCalledOnce();
    expect(server.listenerCount("request")).toBe(0);
  });
});
