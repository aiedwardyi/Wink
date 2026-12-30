import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

import { createTerminalHost } from "../electron/terminal-host.mjs";
import { terminalPaneCountsGrant } from "./terminal-grant.ts";
import * as panes from "./worker-panes.ts";

const ACCESS = { url: "http://127.0.0.1:52150", token: "bridge-secret" };
const RUN = { botId: "bot-1", paneId: "pane", label: "builder", engine: "claude", accountId: "claude.fixture", accountGeneration: 3, state: "busy" };

it.each([{ text: "ok\r" }, { text: "ok", enter: true }])("checks engine starts from an idle shell without intercepting running command input: %j", async (input) => {
  const workerLaunch = vi.fn(async () => { throw new Error("updating"); });
  const writes: string[] = [];
  let output = (_data: string) => {};
  const host = createTerminalHost({
    authorize() {}, owner: () => ({ id: 1, isDestroyed: () => false, send() {} }), resolveCwd: async () => tmpdir(),
    workerLaunch, workerAccountsEnabled: false, setPriority() {}, freeMemory: () => 1024 ** 4,
    loadPty: () => ({ spawn: () => ({
      onData(handler?: (data: string) => void) { if (handler) output = handler; },
      onExit() {}, write(data: string) { writes.push(data); if (data === "ok") output(data); }, resize() {}, kill() {},
    }) }),
  });
  try {
    const { sessionId, generation } = await host.openForBot("bot", { label: "Shell" });
    const send = async (sent: { text: string; enter?: boolean }) => host.sendBot("bot", { sessionId, generation, ...sent });
    await send({ text: "gr" });
    await expect(send(input)).rejects.toThrow("updating");
    expect(writes).toEqual(["gr"]);
    output(`\x1b]133;C;${sessionId};\x07`);
    await send(input);
    expect(workerLaunch).toHaveBeenCalledOnce();
    expect(writes.join("")).toBe("grok\r");
  } finally {
    await host.dispose();
  }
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

  it("keeps every run when one is on an engine named later", async () => {
    const runs = [RUN, { ...RUN, paneId: "pane-m", engine: "muse", accountId: "muse", accountGeneration: 0 }, { ...RUN, paneId: "pane-g", engine: "grok" }, { ...RUN, paneId: "pane-n", engine: "nova" }];
    expect(await panes.liveWorkerRuns(ACCESS, {}, 5_000, async () => Response.json({ runs }))).toEqual({ known: true, runs });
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
