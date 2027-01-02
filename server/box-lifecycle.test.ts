import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

describe("cloud computer lifecycle", () => {
  let api: Server;
  let sleepBox: typeof import("./box.ts").sleepBox;
  let screenshotBox: typeof import("./box.ts").screenshotBox;
  let desktop = "";
  const requests: Array<{ method: string; path: string; command?: string }> = [];
  const botId = "browser-session-test";

  beforeAll(async () => {
    const hash = createHash("sha256").update(botId).digest("hex").slice(0, 6);
    const prefix = botId.slice(0, 8).toLowerCase().replace(/[^a-z0-9]/g, "");
    const machineName = `ogb-${prefix}-${hash}`;
    api = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://box.test");
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : {};
        requests.push({ method: req.method ?? "GET", path: url.pathname, command: parsed.command });
        if (desktop && url.pathname.endsWith("/artifacts")) return res.end(readFileSync(join(desktop, "ogb-panel.jpg")));
        res.writeHead(200, { "content-type": "application/json" });
        if (desktop && parsed.command) {
          const at = desktop.replace(/\\/g, "/").replace(/^(\w):/, (_, drive: string) => `/${drive.toLowerCase()}`);
          const run = spawnSync(process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash", ["--noprofile", "--norc", "-s"], {
            input: `PATH="${at}:/usr/bin:/bin"; ${parsed.command.replaceAll("/tmp/", `${at}/`)}`, encoding: "utf8", windowsHide: true,
          });
          res.end(JSON.stringify({ exitCode: run.status, stdout: run.stdout, stderr: run.stderr }));
        } else if (url.pathname === "/api/box/v1/boxes") {
          res.end(JSON.stringify({ boxes: [{ id: "box-1", name: machineName, state: "ready" }] }));
        } else if (url.pathname.endsWith("/commands")) {
          res.end(JSON.stringify({ exitCode: 0, stdout: "", stderr: "" }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const port = (api.address() as any).port;
    vi.stubEnv("OMB_BOX_API", `http://127.0.0.1:${port}/api/box/v1`);
    vi.resetModules();
    ({ sleepBox, screenshotBox } = await import("./box.ts"));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  it("asks Chrome to exit before archiving the computer", async () => {
    await sleepBox({ box: { token: "box_test" } } as any, botId);

    const commandIndex = requests.findIndex((request) => request.path.endsWith("/commands"));
    const stopIndex = requests.findIndex((request) => request.path.endsWith("/stop"));
    expect(commandIndex).toBeGreaterThan(-1);
    expect(stopIndex).toBeGreaterThan(commandIndex);
    expect(requests[commandIndex]?.command).toContain("kill -TERM");
    expect(requests[commandIndex]?.command).toContain("pgrep -o -x");
  });

  it("never hands out the picture of an earlier capture", async () => {
    desktop = mkdtempSync(join(tmpdir(), "wink-desktop-"));
    try {
      const shot = () => screenshotBox({ box: { token: "box_test" } } as any, botId, "box-1");
      writeFileSync(join(desktop, "ogb-panel.jpg"), "yesterday");
      await expect(shot()).rejects.toThrow("screen capture failed on the box");
      writeFileSync(join(desktop, "scrot"), '#!/bin/sh\nprintf now > "$4"\n', { mode: 0o755 });
      expect(Buffer.from((await shot()).png, "base64").toString()).toBe("now");
    } finally {
      rmSync(desktop, { recursive: true, force: true });
      desktop = "";
    }
  });
});

describe("a cloud computer whose answers stall", () => {
  const cfg = { box: { token: "box_test" } } as any;
  const json = (res: ServerResponse, body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  const asked: string[] = [];
  const limits: number[] = [];
  let api: Server;
  let box: typeof import("./box.ts");
  let answer: (what: string, res: ServerResponse) => unknown;

  beforeAll(async () => {
    api = createServer((req, res) => {
      const what = `${req.method} ${req.url!.replace("/api/box/v1", "")}`;
      asked.push(what);
      req.resume().on("end", () => answer(what, res));
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    vi.stubEnv("OMB_BOX_API", `http://127.0.0.1:${(api.address() as any).port}/api/box/v1`);
    vi.resetModules();
    box = await import("./box.ts");
    // The same waits, 100 times faster: a call's limit, and the 2.5 s between two questions.
    const limit = AbortSignal.timeout.bind(AbortSignal), sleep = setTimeout;
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { limits.push(ms); return limit(ms / 100); });
    vi.stubGlobal("setTimeout", (run: () => void, ms?: number, ...rest: []) => sleep(run, ms === 2500 ? 25 : ms, ...rest));
  });
  beforeEach(() => { asked.length = limits.length = 0; });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    api.closeAllConnections();
    api.close();
  });

  it("ends the call", async () => {
    answer = () => {};
    await expect(box.boxStatus(cfg, "bot-1")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(limits).toEqual([20_000]);
  });

  it("never makes a second computer from half a list", async () => {
    answer = (_what, res) => res.writeHead(200, { "content-type": "application/json" }).write('{"boxes":[{"id":"box-1",');
    await expect(box.provisionBox(cfg, "bot-2", "Bot")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(asked).toEqual(["GET /boxes"]);
  });

  it("gives a new computer the whole 90 s to be made", async () => {
    answer = (what, res) => what === "GET /boxes" && json(res, { boxes: [] });
    await expect(box.provisionBox(cfg, "bot-3", "Bot")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(asked).toEqual(["GET /boxes", "POST /boxes"]);
    expect(limits).toEqual([20_000, 90_000]);
  });

  it("goes on after stalled answers: wakes, then opens the desktop the second way", async () => {
    const name = `ogb-bot4-${createHash("sha256").update("bot-4").digest("hex").slice(0, 6)}`;
    const states = ["archived", "", "archived", "ready"];
    answer = (what, res) => {
      if (what === "GET /boxes") return json(res, { boxes: [{ id: "box-1", name, state: "archived" }] });
      if (what === "POST /boxes/box-1/resume" || what.endsWith("vnc=1")) return;
      if (what !== "GET /boxes/box-1") return json(res, what.endsWith("/desktop") ? { desktopUrl: "https://desk.example" } : { exitCode: 0 });
      const state = states.shift();
      return state && json(res, { box: { id: "box-1", state } });
    };
    expect(await box.joinBox(cfg, "bot-4")).toEqual({ joinUrl: "https://desk.example", state: "ready" });
    expect(states).toEqual([]);
  });
});
