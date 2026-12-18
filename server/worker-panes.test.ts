import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { terminalPaneCountsGrant } from "./terminal-grant.ts";
import * as panes from "./worker-panes.ts";

const ACCESS = { url: "http://127.0.0.1:52150", token: "bridge-secret" };
const RUN = { botId: "bot-1", paneId: "pane", label: "builder", engine: "claude", accountId: "claude.fixture", accountGeneration: 3, state: "busy" };

it("checks engine starts from an idle shell without intercepting running command input", async () => {
  const source = readFileSync(new URL("../electron/terminal-host.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("      if (!person && workerLaunch", source.indexOf("    sendBot(botId,"));
  const body = source.slice(start, source.indexOf("\n    },", start));
  const workerLaunch = vi.fn(async () => { throw new Error("updating"); });
  const write = vi.fn();
  const session = { worker: false, shellExecuting: false, commandInput: "gr" };
  const send = new Function("person", "workerLaunch", "workerAccountsEnabled", "botId", "input", "session", "terminalEnvironment", "env", "botWrite", "snapshot", body);
  const run = async () => send(false, workerLaunch, false, "bot", { text: "ok\r" }, session, () => ({}), {}, write, () => ({}));
  await expect(run()).rejects.toThrow("updating");
  expect(write).not.toHaveBeenCalled();
  session.shellExecuting = true;
  await run();
  expect(workerLaunch).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledWith(session, "ok\r");
});

it("counts local openings and active panes without blocking on remote engines", () => {
  const source = readFileSync(new URL("../electron/terminal-host.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const body = source.split("activeWorkerEngines() {")[1].split("\n    },")[0];
  const engines = new Function("openingEngines", "sessions", "active", body);
  const local = { botPane: true, key: "here", id: "1", exitCode: null, engine: "grok" };
  const remote = { ...local, key: "there", id: "2", engine: "claude", remote: { host: "work" } };
  const active = new Map([[local.key, local.id], [remote.key, remote.id]]);
  expect(engines([{ engine: "muse" }], [local, remote], active)).toEqual(["muse", "grok"]);
});

it("checks workers across engines and skips updates if the desktop cannot confirm", async () => {
  const workers = async () => Response.json({ engines: ["muse", "agy", "grok"] });
  expect(await panes.workerEngineInUse(ACCESS, "muse", workers)).toBe(true);
  expect(await panes.workerEngineInUse(ACCESS, "codex", workers)).toBe(false);
  expect(await panes.workerEngineInUse(ACCESS, "codex", async () => Response.json({}))).toBe(true);
  expect(await panes.workerEngineInUse(ACCESS, "codex", async () => { throw Error(); })).toBe(true);
  expect(await panes.workerEngineInUse(null, "muse", workers)).toBe(false);
});

describe("live worker runs", () => {
  it("reports an old host as unknown, not empty", async () => {
    expect(panes).toHaveProperty("liveWorkerRuns");
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 404 }));
    expect(await panes.liveWorkerRuns(ACCESS, {}, 5_000, fetchImpl)).toEqual({ known: false, reason: "old-host" });
  });

  it("reports a timeout as unknown", async () => {
    expect(panes).toHaveProperty("liveWorkerRuns");
    const fetchImpl: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    });
    expect(await panes.liveWorkerRuns(ACCESS, {}, 10, fetchImpl)).toEqual({ known: false, reason: "timeout" });
  });

  it("validates live runs and sends filters with the pane-counts grant", async () => {
    expect(panes).toHaveProperty("liveWorkerRuns");
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ runs: [RUN] })));
    expect(await panes.liveWorkerRuns(ACCESS, { botId: "bot-1", engine: "claude" }, 5_000, fetchImpl)).toEqual({ known: true, runs: [RUN] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${ACCESS.url}/v1/terminal/account-runs?botId=bot-1&engine=claude`);
    expect(init?.headers).toEqual({ authorization: `Bearer ${terminalPaneCountsGrant(ACCESS.token)}` });
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps no host, bad responses and fetch errors unknown", async () => {
    expect(panes).toHaveProperty("liveWorkerRuns");
    const never = vi.fn();
    expect(await panes.liveWorkerRuns(null, {}, 5_000, never)).toEqual({ known: false, reason: "no-host" });
    expect(never).not.toHaveBeenCalled();
    for (const response of [new Response("{}", { status: 503 }), new Response("{}"), new Response("not json"),
      new Response(JSON.stringify({ runs: [{ ...RUN, accountGeneration: -1 }] })), new Response(JSON.stringify({ runs: [{ ...RUN, state: "exited" }] }))]) {
      expect(await panes.liveWorkerRuns(ACCESS, {}, 5_000, async () => response)).toEqual({ known: false, reason: "error" });
    }
    expect(await panes.liveWorkerRuns(ACCESS, {}, 5_000, async () => { throw new Error("disconnected"); })).toEqual({ known: false, reason: "error" });
    expect(await panes.liveWorkerRuns(ACCESS, {}, 5_000, async () => new Response('{"runs":[]}'))).toEqual({ known: true, runs: [] });
  });
});
