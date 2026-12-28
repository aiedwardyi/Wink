// ACP driver contract tests, run against the scripted fake ACP CLI in
// server/testing/fake-acp-cli.ts. Covers the shared acp/core.ts runtime via
// grok (fail-closed auth) and a synthetic lenient-auth harness:
// normalize the ACP handshake into canonical events, keep argv/env hygiene,
// broker permission asks, and settle interrupts/crashes cleanly.
//
// The fake CLI is a shebang script Windows cannot exec directly —
// resolveCliSpawn turns it into `node <script>`, so these run everywhere.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs, PROVIDER_CREDENTIAL_ENV, WORKSPACE_CREDENTIAL_ENV } from "../../config.ts";
import type { PrepareTurn, ProviderDriver, ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { applyPicks, currentPicks, picksBlock, type PickChange } from "../../picks.ts";
import { createQuietEnd } from "../../quiet-end.ts";
import { createQuietTurns } from "../../quiet-turn.ts";
import type { Message } from "../../store.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { expectFailedLaunch } from "../../testing/failed-launch.ts";
import { acpChildEnv, createAcpDriver, probeCliVersion, skipSubscriptionAuthForLocalInject, wslSessionPaths, type AcpSupport } from "./core.ts";
import { toWslPath } from "../../env-path.ts";
import { GrokAgentDriver, grokSupport } from "./grok.ts";
import { MuseAgentDriver } from "./muse.ts";
import { readGrokBillingRpc } from "../../usage-refresh.ts";
import { createTempDirs, removeTempDir } from "../../testing/cleanup.ts";
import { ProviderRegistry } from "../../harness/registry.ts";
import * as procs from "../../procs.ts";
import { createWarmPool, type WarmPool } from "../warm-pool.ts";
import { acpConnection } from "./connection.ts";
import { AGENTS_IDENTITY, AGENTS_PROXY, CATALOG_ONLY, listAgentsTools, pickResultBytes, schemaChars } from "../../testing/agents-tools.ts";

const temps = createTempDirs();
afterAll(() => temps.remove());

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const SLOW_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "slow-version-cli.ts");

const acceleratedWarmPool = (ttlMs: number) => {
  let now = 0;
  const pool: WarmPool = createWarmPool({ now: () => now, timers: {
    setInterval(fn) {
      const timer = setInterval(() => {
        // Keep accelerated idle expiry from shortening protocol setup.
        if (pool.stats().idle > 0) now += 60_000;
        fn();
      }, ttlMs / 10);
      timer.unref();
      return timer;
    },
    clearInterval(timer) { clearInterval(timer as ReturnType<typeof setInterval>); },
  } });
  return pool;
};

describe("Grok warm leases (recorded transport)", () => {
  const fixture = JSON.parse(readFileSync("test/fixtures/recorded/grok/prepare-session.json", "utf8"));
  type Message = { id?: number; method?: string; params?: any; result?: any; error?: any };
  type Peer = ReturnType<typeof makePeer>;
  let peers: Peer[];
  let pool: WarmPool;
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let identity: string;
  let incarnation: string;
  let delay: (method: string, child: number) => number;
  let held: Set<string>;
  const shape = (): PrepareTurn => ({
    threadId: "recorded-thread", model: "grok-4.7", effort: "low", cwd: "recorded-workspace", depth: 0,
    captured: { identity, generation: pool.generation({ engine: "grokAgent", instanceId: "recorded-grok" }), incarnation },
  });
  const drain = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };

  function makePeer(index: number) {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null,
      signalCode: null as string | null, killed: false, pid: index + 900_000,
    });
    const requests: Message[] = [];
    const pending = new Map<string, () => void>();
    const inbound: Message[] = [];
    const end = (code: number) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.stdout.end();
      child.emit("close", code);
    };
    const emit = (message: Message) => {
      if (child.exitCode !== null) return;
      inbound.push(message);
      child.stdout.write(JSON.stringify(message) + "\n");
    };
    const stdin = new Writable({ write(chunk, _encoding, done) {
      const message: Message = JSON.parse(String(chunk));
      requests.push(message);
      const method = message.method;
      const recordedMethod = method === "session/load" ? "session/new" : method;
      const start = fixture.reply.wire.findIndex((item: any) => item.dir === "out" && item.msg.method === recordedMethod);
      const block: Message[] = [];
      if (start >= 0) {
        for (const item of fixture.reply.wire.slice(start + 1)) {
          if (item.dir === "out") break;
          block.push(structuredClone(item.msg));
        }
      } else if (method && message.id !== undefined) {
        block.push({ id: message.id, error: { code: -32601, message: "Method not found" } });
      }
      const respond = () => {
        if (method === "session/load" && held.has("load-error")) {
          emit({ id: message.id, error: { code: -32000, message: "Session not found" } });
          return;
        }
        if (method === "session/load") {
          const replay = structuredClone(fixture.reply.wire.find((item: any) =>
            item.msg.params?.update?.sessionUpdate === "agent_message_chunk").msg);
          replay.params.sessionId = message.params.sessionId;
          emit(replay);
        }
        for (const item of block) {
          if (item.id !== undefined) item.id = message.id;
          if (message.params?.sessionId && item.params?.sessionId) item.params.sessionId = message.params.sessionId;
          if (method === "session/prompt" && item.id !== undefined && held.has("prompt-result")) {
            pending.set("prompt-result", () => emit(item));
          } else emit(item);
        }
      };
      if (method && held.has(`${index}:${method}`)) pending.set(method, respond);
      else if (method && delay(method, index)) setTimeout(respond, delay(method, index));
      else void Promise.resolve().then(respond);
      done();
    } });
    stdin.on("finish", () => setTimeout(() => end(0), fixture.reply.exit.stdinCloseMs));
    return { child: Object.assign(child, { stdin }), requests, inbound, pending, end };
  }

  const start = async (support: Partial<AcpSupport> = {}) => {
    const Driver = createAcpDriver({ ...grokSupport, warmPool: pool,
      warmSessionIdentity: () => identity, isAuthenticated: () => true, ...support });
    instance = await Driver.create({ instanceId: "recorded-grok", displayName: "Grok", enabled: true,
      incarnation, environment: {}, config: { cli: "recorded-grok-cli", fullAuto: false } });
    recorder = recordEvents(instance.adapter);
  };
  const send = async (input: Partial<SendTurnInput> = {}) => {
    const turn = await instance.adapter.sendTurn({ ...shape(), text: "Reply only OK.", ...input });
    await drain();
    return turn;
  };
  const methods = (peer: Peer) => peer.requests.map((message) => message.method);
  const prompts = () => peers.flatMap((peer) => peer.requests.filter((message) => message.method === "session/prompt"));

  beforeEach(() => {
    vi.useFakeTimers();
    peers = [];
    identity = "recorded-account";
    incarnation = "grok#7";
    delay = () => 0;
    held = new Set();
    pool = createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 });
    vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _options, callback) => callback(null, fixture.stamp.cliVersion));
    vi.spyOn(procs, "spawnCli").mockImplementation(() => {
      const peer = makePeer(peers.length);
      peers.push(peer);
      return peer.child as unknown as ReturnType<typeof procs.spawnCli>;
    });
    vi.spyOn(procs, "killCliTree").mockImplementation((child) => {
      const peer = peers.find((peer) => peer.child === child as unknown);
      if (peer) { peer.child.killed = true; peer.end(0); }
    });
  });
  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    await pool.closeAll("test complete", { final: true });
    for (const peer of peers) peer.end(0);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("an instruction added under one heading reaches the warm session differently than under another", async () => {
    const common = "Keep the existing project instructions. ".repeat(30);
    const original = common + "\n## Atlas\nUse metric units.\n## Beacon\nUse imperial units.";
    const a = original.replace("Use metric units.", "Use metric units.\nRound to two decimals.");
    const b = original + "\nRound to two decimals.";
    await start();
    await send({ system: original, text: "begin" });
    const warm = async (system: string) => {
      await send({ system, text: "continue", resumeCursor: "recorded-session" });
      return prompts().at(-1)!.params.prompt[0].text;
    };
    const first = await warm(a);
    await warm(original);
    const second = await warm(b);
    expect(peers).toHaveLength(1);
    expect(first).not.toEqual(second);
  });

  it("the same rule added under two nested-bullet projects reaches the warm session differently", async () => {
    const common = "Keep the existing project instructions. ".repeat(30);
    const original = common + "\n# Memory\n- Project Atlas\n  - Use metric units.\n- Project Beacon\n  - Use imperial units.";
    await start();
    await send({ system: original, text: "begin" });
    const warm = async (system: string) => {
      await send({ system, text: "continue", resumeCursor: "recorded-session" });
      return prompts().at(-1)!.params.prompt[0].text;
    };
    const first = await warm(original.replace("  - Use metric units.", "  - Use metric units.\n  - Round to two decimals."));
    await warm(original);
    const second = await warm(original + "\n  - Round to two decimals.");
    expect(peers).toHaveLength(1);
    expect(first).toContain('[Added above the line "- Project Beacon":]\n  - Round to two decimals.');
    expect(second).toContain('[Added below the line "  - Use imperial units.":]\n  - Round to two decimals.');
  });

  it("a new pick reaches the warm session beside the other picks, not under the last memory section", async () => {
    const pick = (i: number, key: string, picked: string): PickChange => ({ kind: "pick", at: Date.UTC(2026, 10, 1, 9, i), key, picked, said: "go with " + picked });
    const one = applyPicks("", [pick(0, "Shipping choice", "send the blue crate")])!.text;
    const two = applyPicks(one, [pick(1, "Label choice", "printed labels")])!.text;
    const memory = "# Memory\n\n## Project Atlas\n- Use metric units.\n\n## Project Beacon\n- Use imperial units.";
    const system = (timeline: string) => "Keep the existing project instructions. ".repeat(30) + "\n\nYour memory (MEMORY.md):\n" + memory + "\n\n" + picksBlock(timeline);
    await start();
    await send({ system: system(one), text: "begin" });
    await send({ system: system(two), text: "continue", resumeCursor: "recorded-session" });
    expect(peers).toHaveLength(1);
    expect(prompts().at(-1)!.params.prompt[0].text).toContain('[Added above the line "- Shipping choice (11-01): send the blue crate":]\n- Label choice (11-01): printed labels');
  });

  it("a compaction on a prewarmed, loaded session before its first turn restores every pick", async () => {
    const pick = "- Shipping choice (11-01): send the blue crate.";
    const original = "Keep these project decisions. ".repeat(40) + "\n" + pick;
    await start();
    await send({ system: original });
    peers[0].end(0);
    await drain();
    await instance.prepare!({ ...shape(), resumeCursor: "recorded-session" });
    await drain();
    expect(methods(peers[1])).toContain("session/load");
    peers[1].child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/session/update", params: { sessionId: "recorded-session", update: { sessionUpdate: "auto_compact_completed" } } }) + "\n");
    await drain();
    await send({ resumeCursor: "recorded-session", text: "continue", system: original + "\n- Label choice (11-02): printed labels." });
    expect(peers).toHaveLength(2);
    expect(prompts().at(-1)!.params.prompt[0].text).toContain(pick);
  });

  const loadWithCompaction = async (during: "prewarm" | "turn", system: string) => {
    held.add("1:session/load");
    const prepared = during === "prewarm" ? instance.prepare!({ ...shape(), resumeCursor: "recorded-session" }) : undefined;
    const turn = during === "turn" ? send({ resumeCursor: "recorded-session", text: "continue", system }) : undefined;
    await drain();
    expect(peers[1].pending.has("session/load")).toBe(true);
    peers[1].child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/session/update", params: { sessionId: "recorded-session", update: { sessionUpdate: "auto_compact_completed" } } }) + "\n");
    await drain();
    peers[1].pending.get("session/load")!();
    held.delete("1:session/load");
    await (prepared ?? turn);
    await drain();
    if (during === "prewarm") await send({ resumeCursor: "recorded-session", text: "continue", system });
  };

  for (const during of ["prewarm", "turn"] as const) {
    it(`a compaction reported while the ${during} loads the session gets the whole changed text`, async () => {
      const original = "Keep these project decisions. ".repeat(40) + "\n- Shipping choice (11-01): send the blue crate.";
      const next = original + "\n- Label choice (11-02): printed labels.";
      await start();
      await send({ system: original });
      peers[0].end(0);
      await drain();
      await loadWithCompaction(during, next);
      expect(peers).toHaveLength(2);
      expect(prompts().at(-1)!.params.prompt[0].text).toBe(next + "\n\ncontinue");
    });
  }

  it("the first changed turn after a load sends the whole text, and later changes on that process only what changed", async () => {
    const original = "Keep these project decisions. ".repeat(40) + "\n- Shipping choice (11-01): send the blue crate.";
    const next = original + "\n- Label choice (11-02): printed labels.";
    const last = next + "\n- Box choice (11-03): double walls.";
    await start();
    await send({ system: original });
    peers[0].end(0);
    await drain();
    await send({ resumeCursor: "recorded-session", text: "same", system: original });
    await send({ resumeCursor: "recorded-session", text: "continue", system: next });
    await send({ resumeCursor: "recorded-session", text: "again", system: last });
    await send({ resumeCursor: "recorded-session", text: "unchanged", system: last });
    expect(peers).toHaveLength(2);
    expect(methods(peers[1])).toContain("session/load");
    const sent = prompts().map((p) => p.params.prompt[0].text as string);
    expect(sent.slice(1, 3)).toEqual(["same", next + "\n\ncontinue"]);
    expect(sent[3]).toContain('[Added below the line "- Label choice (11-02): printed labels.":]\n- Box choice (11-03): double walls.');
    expect(sent[3]!.length).toBeLessThan(1_000);
    expect(sent[4]).toBe("unchanged");
  });

  it("sends a live session only the picks added to its system, and every pick stays in the session", async () => {
    const persona = "You are Testy.";
    const pick = (i: number): PickChange => ({ kind: "pick", at: Date.UTC(2026, 10, 1, 9, i), key: `topic ${String(i).padStart(4, "0")} layout`, picked: `option ${i}: keep the chosen layout for area ${i} intact`, said: `go with option ${i}` });
    let timeline = applyPicks("", Array.from({ length: 160 }, (_, i) => pick(i)))!.text;
    const block = picksBlock(timeline);
    expect(block.length).toBeGreaterThan(12_000);
    await start();
    await send({ text: "one", system: `${persona}\n\n${block}` });
    const sent = [prompts().at(-1)!.params.prompt[0].text as string];
    for (let i = 160; i < 163; i++) {
      timeline = applyPicks(timeline, [pick(i)])!.text;
      await send({ text: `turn ${i}`, system: `${persona}\n\n${picksBlock(timeline)}`, resumeCursor: "recorded-session" });
      const text = prompts().at(-1)!.params.prompt[0].text as string;
      expect(text.length).toBeLessThan(1_000);
      expect(text).toContain(`topic ${String(i).padStart(4, "0")} layout`);
      expect(text.endsWith(`turn ${i}`)).toBe(true);
      sent.push(text);
    }
    for (const entry of currentPicks(timeline)) expect(sent.join("\n")).toContain(`${entry.key} (${entry.id.slice(5, 10)}): ${entry.picked}`);
    await send({ text: "which layout for topic 0003?", system: `${persona}\n\n${picksBlock(timeline)}`, resumeCursor: "recorded-session" });
    expect(prompts().at(-1)!.params.prompt[0].text).toBe("which layout for topic 0003?");
    expect(peers).toHaveLength(1);
  });

  it("a Grok compaction while idle restores every current pick on the next changed turn", async () => {
    const pick = "- Shipping choice (11-01): send the blue crate.";
    const original = "Keep these project decisions. ".repeat(40) + "\n" + pick;
    await start();
    await send({ system: original });
    expect(pool.stats().idle).toBe(1);
    peers[0].child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "recorded-session", update: { sessionUpdate: "auto_compact_completed" } } }) + "\n");
    await drain();
    await send({ resumeCursor: "recorded-session", text: "continue", system: original + "\n- Label choice (11-02): printed labels." });
    expect(prompts().at(-1)!.params.prompt[0].text).toContain(pick);
  });

  it("a prewarm with the bot's shape (nondefault model, effort and cwd) serves the first turn with one process", async () => {
    await start();
    await instance.prepare!(shape());
    const turn = await send();
    expect(recorder.events.find((event) => event.type === "turn.completed" && event.turnId === turn.turnId)).toMatchObject({ ok: true });
    expect(peers).toHaveLength(1);
    expect(procs.spawnCli).toHaveBeenCalledWith("recorded-grok-cli", expect.arrayContaining(["-m", "grok-4.7", "--reasoning-effort", "low"]),
      expect.objectContaining({ cwd: "recorded-workspace" }));
    expect(methods(peers[0]).filter((method) => method === "initialize")).toHaveLength(1);
    expect(methods(peers[0])).toContain("session/set_config_option");
  });

  it("replays every recorded request, reply and notification through acpConnection", async () => {
    await start();
    const received: Message[] = [];
    const connection = acpConnection(procs.spawnCli("recorded-grok-cli", [], {}), (dir, message: any) => {
      if (dir === "in") received.push(message);
    });
    for (const item of fixture.reply.wire.filter((item: any) => item.dir === "out")) {
      const request = connection.request(item.msg.method, item.msg.params, 20_000);
      if (item.msg.method === "ping") await expect(request).rejects.toMatchObject(fixture.reply.ping.error);
      else await request;
    }
    expect(received).toEqual(fixture.reply.wire.filter((item: any) => item.dir === "in").map((item: any) => item.msg));
    expect(fixture.reply.historyBeforePrompt.emptySessionListed).toBe(false);
  });

  it("joins concurrent prepares on one counted lease", async () => {
    await start();
    await Promise.all(Array.from({ length: 8 }, () => instance.prepare!(shape())));
    expect(peers).toHaveLength(1);
    expect(pool.stats()).toMatchObject({ reserved: 1, idle: 1 });
    expect(prompts()).toHaveLength(0);
  });

  it("cachedCapture returns the probe's capture without reading auth again", async () => {
    const readIdentity = vi.fn(() => identity);
    await start({ warmSessionIdentity: readIdentity });
    expect(instance.cachedCapture?.()).toBeNull();
    await instance.snapshot();
    const calls = readIdentity.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) {
      const captured = instance.cachedCapture?.();
      expect(captured).toEqual(shape().captured);
      captured!.identity = "changed-copy";
    }
    expect(readIdentity).toHaveBeenCalledTimes(calls);
  });

  it("a barrier on the instance makes it null until the next capture", async () => {
    await start();
    await instance.snapshot();
    pool.barrier({ instanceId: instance.instanceId }, "test barrier")();
    expect(instance.cachedCapture?.()).toBeNull();
    await instance.prepare!(shape());
    expect(instance.cachedCapture?.()).toEqual(shape().captured);
  });

  it("a signed-out snapshot clears it", async () => {
    const authenticated = vi.fn(() => true);
    await start({ isAuthenticated: authenticated });
    await instance.snapshot();
    expect(instance.cachedCapture?.()).toEqual(shape().captured);
    authenticated.mockReturnValue(false);
    await instance.snapshot();
    expect(instance.cachedCapture?.()).toBeNull();
  });

  it("dispose clears it", async () => {
    await start();
    await instance.snapshot();
    expect(instance.cachedCapture?.()).toEqual(shape().captured);
    await instance.dispose();
    expect(instance.cachedCapture?.()).toBeNull();
  });

  it("leases carry the registry incarnation", async () => {
    held.add("0:initialize");
    const reserve = vi.spyOn(pool, "reserve");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    pool.invalidate({ instanceId: instance.instanceId, incarnation: "grok#7" }, "registry reload");
    const lease = reserve.mock.results[0].value;
    expect(lease.signal.aborted).toBe(true);
    await preparing;
    expect(peers[0].child.killed).toBe(true);
  });

  it("prepare declines a shape from another incarnation", async () => {
    const reserve = vi.spyOn(pool, "reserve");
    await start();
    await instance.prepare!({ ...shape(), captured: { ...shape().captured, incarnation: "grok#6" } });
    expect(reserve).not.toHaveBeenCalled();
    expect(peers).toHaveLength(0);
  });

  it("a stale cached identity declines once, then the next shape prepares", async () => {
    await start();
    await instance.snapshot();
    const captured = instance.cachedCapture?.();
    expect(captured).toEqual(shape().captured);
    identity = "changed-account";
    await instance.prepare!({ ...shape(), captured: captured! });
    expect(peers).toHaveLength(0);
    expect(instance.cachedCapture?.()).toEqual(shape().captured);
    await instance.prepare!({ ...shape(), captured: instance.cachedCapture!()! });
    expect(peers).toHaveLength(1);
  });

  it("an ACP driver without warmSessionIdentity has no cached capture", async () => {
    await start({ warmSessionIdentity: undefined });
    await instance.snapshot();
    expect(instance.cachedCapture?.()).toBeNull();
  });

  it("recovery history is sent only on the turn whose load failed", async () => {
    held.add("load-error");
    await start();
    const resumeFallback = { text: "Recovery history" };
    await send({ resumeCursor: "missing-cursor", resumeFallback });
    expect(JSON.stringify(prompts()[0].params)).toContain(resumeFallback.text);
    await send({ resumeCursor: "recorded-session", resumeFallback, text: "Follow-up" });
    expect(peers).toHaveLength(1);
    expect(JSON.stringify(prompts()[1].params)).toContain("Follow-up");
    expect(JSON.stringify(prompts()[1].params)).not.toContain(resumeFallback.text);
  });

  it("returned leases retain no completed turn's abort listeners", async () => {
    const reserve = vi.spyOn(pool, "reserve");
    await start();
    await instance.prepare!(shape());
    const lease = reserve.mock.results[0].value;
    const baseline = getEventListeners(lease.signal, "abort").length;
    await send();
    expect(pool.stats().idle).toBe(1);
    expect(getEventListeners(lease.signal, "abort")).toHaveLength(baseline);
    for (let i = 0; i < 3; i++) await send({ resumeCursor: "recorded-session" });
    expect(getEventListeners(lease.signal, "abort")).toHaveLength(baseline);
  });

  it("releases every pending joiner when shared preparation fails", async () => {
    held.add("0:ping");
    await start();
    const preparing = Array.from({ length: 8 }, () => instance.prepare!(shape()));
    await drain();
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(preparing);
    expect(peers).toHaveLength(1);
    expect(peers[0].child.killed).toBe(true);
    expect(pool.stats().reserved).toBe(0);
  });

  it("counts a no-shape handshake without creating a session", async () => {
    const priority = vi.spyOn(procs, "setCliPriority");
    await start();
    await instance.prepare!();
    expect(pool.stats()).toMatchObject({ reserved: 1, idle: 1 });
    expect(methods(peers[0])).toEqual(["initialize", "authenticate"]);
    expect(priority.mock.calls).toEqual([[peers[0].child, "low"]]);
  });

  it("Stop aborts authentication waits before any child exists", async () => {
    await start({ requireAuthenticationBeforeSpawn: true, isAuthenticated: () => new Promise(() => {}) });
    const sending = instance.adapter.sendTurn({ ...shape(), text: "OK" });
    await drain();
    await instance.adapter.stopAll();
    await sending;
    expect(peers).toHaveLength(0);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", stopReason: "cancelled" });
  });

  it("dispose aborts a prepare authentication wait before any child exists", async () => {
    await start({ requireAuthenticationBeforeSpawn: true, isAuthenticated: () => new Promise(() => {}) });
    const preparing = instance.prepare!(shape());
    await drain();
    await instance.dispose();
    await preparing;
    expect(peers).toHaveLength(0);
    expect(pool.stats().reserved).toBe(0);
  });

  it("prepare and sendTurn build the same fingerprint for the same shape", async () => {
    const reserve = vi.spyOn(pool, "reserve");
    const take = vi.spyOn(pool, "take");
    await start();
    await instance.prepare!(shape());
    const fingerprint = reserve.mock.calls[0][1];
    await send();
    expect(take.mock.calls[0][1]).toBe(fingerprint);
    expect(take.mock.calls[0][2]).toEqual(reserve.mock.calls[0][2]);
    expect(pool.stats().idle).toBe(1);
  });

  it.each([undefined, "loaded-cursor"])("a turn with a cursor never takes a fresh session; a cursorless turn never takes a loaded one (%s)", async (cursor) => {
    await start();
    await instance.prepare!({ ...shape(), resumeCursor: cursor });
    expect(recorder.events).toHaveLength(0);
    await send({ resumeCursor: cursor ? undefined : "other-cursor" });
    expect(peers).toHaveLength(2);
    expect(peers[0].child.killed).toBe(true);
    expect(methods(peers[1])).toContain(cursor ? "session/new" : "session/load");
  });

  it.each([100, 1000])("a pending prepare never makes the turn later than cold (%i ms)", async (warmMs) => {
    vi.spyOn(os, "cpus").mockReturnValue(Array.from({ length: 16 }, () => ({} as os.CpuInfo)));
    vi.spyOn(os, "totalmem").mockReturnValue(32 * 1024 ** 3);
    delay = (method, child) => method === "initialize" ? child === 0 ? warmMs : 200 : 0;
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    const sent = instance.adapter.sendTurn({ ...shape(), text: "OK" });
    await drain();
    expect(peers).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(Math.min(warmMs, 200) - 1);
    expect(prompts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const turn = await sent;
    await preparing;
    await drain();
    expect(prompts()).toHaveLength(1);
    expect(recorder.events.find((event) => event.type === "turn.completed" && event.turnId === turn.turnId)).toMatchObject({ ok: true });
    expect(peers[warmMs < 200 ? 1 : 0].child.killed).toBe(true);
  });

  it("releases a pending prepare without an unhandled rejection when the cold launch throws", async () => {
    vi.spyOn(os, "cpus").mockReturnValue(Array.from({ length: 16 }, () => ({} as os.CpuInfo)));
    vi.spyOn(os, "totalmem").mockReturnValue(32 * 1024 ** 3);
    held.add("0:initialize");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    vi.mocked(procs.spawnCli).mockImplementationOnce(() => { throw new Error("spawn EINVAL"); });
    const failed = await send();
    await preparing;
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", turnId: failed.turnId, stopReason: "spawn_error" });
    expect(instance.adapter.hasSession(shape().threadId)).toBe(false);
    const next = await send();
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", turnId: next.turnId, ok: true });
  });

  it("cancels pending prepare and runs cold on a smaller PC", async () => {
    vi.spyOn(os, "cpus").mockReturnValue([{} as os.CpuInfo]);
    held.add("0:initialize");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    await send();
    await preparing;
    expect(peers).toHaveLength(2);
    expect(peers[0].child.killed).toBe(true);
    expect(prompts()).toHaveLength(1);
  });

  it("busy take never spawns a second child", async () => {
    await start();
    await instance.prepare!(shape());
    vi.spyOn(pool, "take").mockReturnValue("busy");
    await expect(send()).rejects.toThrow("already in use");
    expect(peers).toHaveLength(1);
  });

  it("busy legacy take never spawns a second child", async () => {
    await start();
    vi.spyOn(pool, "take").mockReturnValueOnce("miss").mockReturnValue("busy");
    await expect(send()).rejects.toThrow("already in use");
    expect(peers).toHaveLength(0);
  });

  it.each(["auth hash", "generation"])("an %s change between prepare and Send drops the child", async (change) => {
    await start();
    await instance.prepare!(shape());
    if (change === "auth hash") identity = "new-account";
    else pool.barrier({ instanceId: instance.instanceId }, "account changed")();
    await send();
    expect(peers).toHaveLength(2);
    expect(peers[0].child.killed).toBe(true);
    expect(prompts()).toHaveLength(1);
  });

  it("sign-out during adoption keeps nothing", async () => {
    held.add("0:initialize");
    held.add("1:initialize");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    const sending = instance.adapter.sendTurn({ ...shape(), text: "OK" });
    await drain();
    pool.barrier({ instanceId: instance.instanceId }, "sign out")();
    peers[1].pending.get("initialize")!();
    await drain();
    await Promise.all([preparing, sending]);
    expect(prompts()).toHaveLength(0);
    expect(pool.stats().reserved).toBe(0);
    expect(peers.every((peer) => peer.child.killed)).toBe(true);
  });

  it.each([8, 1])("a sign-in that changes under a starting turn says so instead of ending as a Stop (%i cores)", async (cores) => {
    vi.spyOn(os, "cpus").mockReturnValue(Array<os.CpuInfo>(cores).fill({} as os.CpuInfo));
    vi.spyOn(os, "totalmem").mockReturnValue(16 * 1024 ** 3);
    held.add("0:initialize");
    held.add("1:initialize");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    const sending = instance.adapter.sendTurn({ ...shape(), text: "OK" });
    await drain();
    pool.barrier({ instanceId: instance.instanceId }, "sign out")();
    peers[1].pending.get("initialize")!();
    await drain();
    await Promise.all([preparing, sending]);
    expect(recorder.events.slice(-2)).toMatchObject([
      { type: "runtime.error", message: "the sign-in changed while the reply was starting" },
      { type: "turn.completed", ok: false, stopReason: "sign_in_changed" },
    ]);
  });

  it("an AI update under a starting turn lets it finish on the old process without a sign-in change", async () => {
    held.add("0:initialize");
    held.add("1:initialize");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    const sending = instance.adapter.sendTurn({ ...shape(), text: "OK" });
    await drain();
    const release = pool.update("grokAgent", "CLI update");
    peers[1].pending.get("initialize")!();
    await drain();
    await Promise.all([preparing, sending]);
    release();
    expect(recorder.events.filter((event) => event.type === "runtime.error")).toEqual([]);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
    expect(prompts()).toHaveLength(1);
    expect(pool.stats().idle).toBe(0);
    expect(peers.every((peer) => peer.child.killed)).toBe(true);
  });

  it.each([
    { change: "a token refresh", user: "one", moved: false },
    { change: "another account", user: "two", moved: true },
  ])("$change while the first Send after launch signs in", async ({ user, moved }) => {
    const home = temps.make(join(tmpdir(), "omb-grok-refresh-"));
    const signIn = (id: string, token: string) => writeFileSync(join(home, "auth.json"), JSON.stringify({
      [`https://auth.x.ai::${id}`]: { key: `access-${token}`, refresh_token: `refresh-${token}`, expires_at: token, user_id: id, email: `${id}@example.test` },
    }));
    signIn("one", "launch");
    vi.stubEnv("GROK_HOME", home);
    held.add("0:authenticate");
    await start({ warmSessionIdentity: grokSupport.warmSessionIdentity });
    const sending = instance.adapter.sendTurn({ ...shape(), text: "OK" });
    await drain();
    signIn(user, "refreshed");
    peers[0].pending.get("authenticate")!();
    await drain();
    await sending;
    await drain();
    const errors = recorder.events.filter((event) => event.type === "runtime.error");
    expect(errors.map((event) => event.message)).toEqual(moved ? ["the sign-in changed while the reply was starting"] : []);
    expect(recorder.events.at(-1)).toMatchObject(moved
      ? { type: "turn.completed", ok: false, stopReason: "sign_in_changed" }
      : { type: "turn.completed", ok: true });
  });

  it.each(["auth hash", "generation"])("a returned old-account turn is closed, not offered (%s)", async (change) => {
    held.add("prompt-result");
    await start();
    await instance.prepare!(shape());
    await send();
    if (change === "auth hash") identity = "new-account";
    else pool.barrier({ instanceId: instance.instanceId }, "account changed")();
    peers[0].pending.get("prompt-result")!();
    await drain();
    expect(pool.stats().idle).toBe(0);
    expect(peers[0].child.killed).toBe(true);
  });

  it("prompt-sent precedes output while the prompt response is pending", async () => {
    held.add("prompt-result");
    await start();
    await send();
    const stage = recorder.events.findIndex((event) => event.type === "turn.stage" && event.stage === "prompt-sent");
    const output = recorder.events.findIndex((event) => event.type === "content.delta");
    expect(stage).toBeGreaterThan(0);
    expect(output).toBeGreaterThan(stage);
    expect(recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
    peers[0].pending.get("prompt-result")!();
    await drain();
  });

  it("method-not-found ping keeps a healthy child", async () => {
    await start();
    await instance.prepare!(shape());
    expect(peers[0].inbound.some((message) => message.error?.code === -32601)).toBe(true);
    expect(pool.stats().idle).toBe(1);
    await send();
    expect(peers).toHaveLength(1);
    expect(methods(peers[0]).filter((method) => method === "ping")).toHaveLength(1);
  });

  it("a timed-out prepare ping closes the child", async () => {
    held.add("0:ping");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    await vi.advanceTimersByTimeAsync(1000);
    await preparing;
    expect(peers[0].child.killed).toBe(true);
    expect(pool.stats().reserved).toBe(0);
  });

  it("rechecks identity immediately before the prompt write", async () => {
    await start();
    await instance.prepare!(shape());
    instance.adapter.onEvent((event) => {
      if (event.type === "session.started") pool.barrier({ instanceId: instance.instanceId }, "sign out")();
    });
    await send();
    expect(prompts()).toHaveLength(0);
    expect(pool.stats().reserved).toBe(0);
  });

  it("falls back to cold if a hit dies before setup selection", async () => {
    await start();
    await instance.prepare!(shape());
    let dropped = false;
    instance.adapter.onEvent((event) => {
      if (event.type === "turn.started" && !dropped) { dropped = true; peers[0].end(0); }
    });
    await send();
    expect(peers).toHaveLength(2);
    expect(prompts()).toHaveLength(1);
    expect(methods(peers[1])).toContain("session/new");
  });

  it("disposal of an old incarnation leaves a replacement's lease alone", async () => {
    await start();
    const old = instance;
    await instance.prepare!(shape());
    incarnation = "grok#8";
    await start();
    await instance.prepare!(shape());
    await old.dispose();
    await send();
    expect(peers).toHaveLength(2);
    expect(peers[0].child.killed).toBe(true);
    expect(peers[1].child.killed).toBe(false);
  });

  it("billing in flight cannot race the next prompt", async () => {
    held.add("0:_x.ai/billing");
    await start();
    await instance.prepare!(shape());
    await send();
    expect(pool.stats().idle).toBe(0);
    await expect(send({ resumeCursor: "recorded-session" })).rejects.toThrow("already running");
    expect(prompts()).toHaveLength(1);
    peers[0].pending.get("_x.ai/billing")!();
    await drain();
    expect(pool.stats().idle).toBe(1);
    await send({ resumeCursor: "recorded-session" });
    expect(prompts()).toHaveLength(2);
  });

  it("keeps a pipe error after Stop out of the turn", async () => {
    held.add("0:session/prompt");
    await start();
    await send();
    await instance.adapter.interruptTurn(shape().threadId);
    peers[0].child.stdin.emit("error", new Error("write EPIPE"));
    await drain();
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toEqual([]);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "interrupted" });
  });

  it("Stop during billing readiness cannot run the canceled prompt", async () => {
    held.add("0:_x.ai/billing");
    await start();
    await instance.prepare!(shape());
    await send();
    await instance.adapter.interruptTurn(shape().threadId);
    await drain();
    expect(pool.stats().reserved).toBe(0);
    expect(peers[0].child.killed).toBe(true);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: false, stopReason: "interrupted" });
    peers[0].pending.get("_x.ai/billing")!();
    await drain();
    expect(prompts()).toHaveLength(1);
  });

  it("Stop during adopted setup kills the child and keeps nothing", async () => {
    held.add("0:initialize");
    held.add("1:initialize");
    await start();
    const preparing = instance.prepare!(shape());
    await drain();
    const sending = instance.adapter.sendTurn({ ...shape(), text: "OK" });
    await drain();
    await instance.adapter.interruptTurn(shape().threadId);
    await Promise.all([preparing, sending]);
    await drain();
    expect(peers.every((peer) => peer.child.killed)).toBe(true);
    expect(pool.stats().reserved).toBe(0);
    expect(prompts()).toHaveLength(0);
  });

  it("keeps the child 10 min after a clean turn and closes it after", async () => {
    await start();
    await send();
    expect(pool.stats().idle).toBe(1);
    await vi.advanceTimersByTimeAsync(599_999);
    expect(peers[0].child.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(peers[0].child.killed).toBe(true);
    expect(pool.stats().reserved).toBe(0);
  });

  it("emits setup then prompt-sent on a cold turn and only prompt-sent on a warm turn", async () => {
    await start();
    const cold = await send();
    const warm = await send({ resumeCursor: "recorded-session" });
    const stages = (turnId: string) => recorder.events.flatMap((event) =>
      event.type === "turn.stage" && event.turnId === turnId ? [event.stage] : []);
    expect(stages(cold.turnId)).toEqual(["setup", "prompt-sent"]);
    expect(stages(warm.turnId)).toEqual(["prompt-sent"]);
    expect(peers).toHaveLength(1);
  });

  it("an idle warm child exits on stdin close within 5 s (real Grok 1.0.70: 3537/3552 ms)", async () => {
    expect(fixture.stamp.cliVersion).toContain("1.0.70");
    expect(fixture.reply.exit).toMatchObject({ code: 0, forced: false, stdinCloseMs: 3537 });
    expect(fixture.reply.exit.stdinCloseMs).toBeLessThan(5000);
    await start();
    await instance.prepare!(shape());
    peers[0].child.stdin.end();
    await vi.advanceTimersByTimeAsync(fixture.reply.exit.stdinCloseMs - 1);
    expect(peers[0].child.exitCode).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(peers[0].child.exitCode).toBe(0);
    expect(peers[0].child.killed).toBe(false);
  });
});

/** Every credential this process could be holding, plus two nobody has heard
 * of yet - the allowlist has to exclude those for the same reason, under
 * whichever name their provider ships them. */
const FOREIGN_CREDENTIALS = [
  ...PROVIDER_CREDENTIAL_ENV,
  ...WORKSPACE_CREDENTIAL_ENV,
  "ACME_API_KEY",
  "NEWPROVIDER_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
];

/** A harness that exists only in tests: it exercises the opt-in session-config
 *  model hook so PR 1 can prove the core capability without shipping a visible
 *  engine. Real harnesses live in their own file. */
const SELECT_MODEL_SUPPORT: AcpSupport = {
  driverKind: "selectModelTest",
  displayName: "Select Model Test",
  models: { default: "m-one", options: [{ id: "m-one", label: "One" }, { id: "m-two", label: "Two" }] },
  defaultCli: "fake-select-model",
  nativeSource: "test.acp",
  loginNote: "never reached",
  selectModel: { configId: "model" },
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
};
const SelectModelDriver = createAcpDriver(SELECT_MODEL_SUPPORT);

/** Proves transformEnv can vary with the instance config. */
const EnvPolicyDriver = createAcpDriver({
  ...SELECT_MODEL_SUPPORT,
  driverKind: "envPolicyTest",
  selectModel: undefined,
  transformEnv: (env, config) => {
    env.TEST_POLICY = config.fullAuto ? "auto" : "ask";
  },
});

/** Proves snapshot() awaits an async isAuthenticated. */
const AsyncAuthDriver = createAcpDriver({
  ...SELECT_MODEL_SUPPORT,
  driverKind: "asyncAuthTest",
  selectModel: undefined,
  isAuthenticated: async () => true,
});

const ClassifiedErrorDriver = createAcpDriver({
  ...SELECT_MODEL_SUPPORT,
  driverKind: "classifiedErrorTest",
  selectModel: undefined,
  classifyError: (error) =>
    error && typeof error === "object" && (error as { code?: unknown }).code === -32000
      ? "invalid_credentials"
      : undefined,
});

/** Lenient auth: proceeds when the agent offers no usable login method. */
const LenientDriver = createAcpDriver({
  ...SELECT_MODEL_SUPPORT,
  driverKind: "lenientTest",
  selectModel: undefined,
  pickAuthMethod: (methods) => methods.find((method) => typeof method.id === "string")?.id ?? null,
});

describe("skipSubscriptionAuthForLocalInject", () => {
  it("is true only for a host:: inject id", () => {
    expect(skipSubscriptionAuthForLocalInject("omlx::MiniMax-M3-4bit")).toBe(true);
    expect(skipSubscriptionAuthForLocalInject("unsloth::orcarouter/Qwen3.8-27B-Uncensored-GGUF")).toBe(true);
    expect(skipSubscriptionAuthForLocalInject("grok-4.6")).toBe(false);
    expect(skipSubscriptionAuthForLocalInject(undefined)).toBe(false);
  });
});

describe("wslSessionPaths", () => {
  const server = (command: string, args: string[] = []) => ({ name: "agents", command, args, env: [] });

  it("maps the session cwd and every server command onto the WSL mount", () => {
    expect(
      wslSessionPaths("C:\\work\\proj", [
        server("C:\\tools\\agent-server.exe", ["--port", "8080"]),
        server("D:/tools/other.exe"),
      ]),
    ).toEqual({
      cwd: "/mnt/c/work/proj",
      servers: [
        { name: "agents", command: "/mnt/c/tools/agent-server.exe", args: ["--port", "8080"], env: [] },
        { name: "agents", command: "/mnt/d/tools/other.exe", args: [], env: [] },
      ],
    });
  });

  it("leaves POSIX values and non-path args alone", () => {
    expect(wslSessionPaths("/home/ed/proj", [server("/usr/local/bin/agent-server", ["--port", "8080"])])).toEqual({
      cwd: "/home/ed/proj",
      servers: [{ name: "agents", command: "/usr/local/bin/agent-server", args: ["--port", "8080"], env: [] }],
    });
  });
});


describe("SPEED4 warm session reuse (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const WarmGrok = createAcpDriver({
    ...grokSupport,
    // Deterministic identity so fake-CLI tests do not depend on ~/.grok/auth.json.
    warmSessionIdentity: () => "speed4-test-identity",

    isAuthenticated: () => true,
  });

  // Dump/late paths via create().env. Leave FAKE_ACP_MODE on live process.env
  // so mid-test mode switches (hang -> happy) reach cold respawns.
  const fakeEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const key of [
      "FAKE_ACP_RPC_DUMP",
      "FAKE_ACP_DUMP",
      "FAKE_ACP_LATE_CHUNK_MS",
      "FAKE_ACP_LATE_SESSION_ID",
      "FAKE_ACP_LATE_REPLAY",
      "FAKE_ACP_LATE_TEXT",
      "FAKE_ACP_BILLING_DELAY_MS",
      "FAKE_ACP_BILLING_END",
      "FAKE_ACP_BILLING_PERCENT",
    ]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    return env;
  };

  const createWarm = async (mode = "happy", fullAuto = false) => {
    if (mode) process.env.FAKE_ACP_MODE = mode;
    instance = await WarmGrok.create({
      instanceId: "speed4-warm",
      displayName: "SPEED4 Warm",
      environment: fakeEnv(),
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto, workspace: scratch },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-speed4-"));
  });

  afterEach(async () => {
    recorder?.stop();
    await instance?.dispose();
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_SESSION_ID;
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.FAKE_ACP_RPC_DUMP;
    delete process.env.FAKE_ACP_LATE_CHUNK_MS;
    delete process.env.FAKE_ACP_LATE_SESSION_ID;
    delete process.env.FAKE_ACP_LATE_REPLAY;
    delete process.env.FAKE_ACP_LATE_TEXT;
    delete process.env.FAKE_ACP_BILLING_DELAY_MS;
    delete process.env.FAKE_ACP_BILLING_END;
    delete process.env.FAKE_ACP_RETRY_METHOD;
    delete process.env.FAKE_ACP_BILLING_PERCENT;
    await removeTempDir(scratch);
  });

  const rpcMethods = () => {
    const raw = readFileSync(process.env.FAKE_ACP_RPC_DUMP!, "utf8").trim();
    if (!raw) return [] as string[];
    try {
      return JSON.parse(raw) as string[];
    } catch {
      return [] as string[];
    }
  };

  const waitForRpc = async (pred: (methods: string[]) => boolean, timeoutMs = 5_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const methods = rpcMethods();
      if (pred(methods)) return methods;
      await new Promise((r) => setTimeout(r, 20));
    }
    return rpcMethods();
  };

  // The driver's post-turn _x.ai/billing request makes the child rewrite the
  // dump while a test reads it; a torn read parses as []. Poll for a complete
  // snapshot that already holds the finished prompt's result.
  const settledRpc = () => waitForRpc((m) => m.includes("session/prompt.result"));

  const sessionIdFor = (turnId: string) => {
    const started = recorder.events.find((e) => e.type === "session.started" && e.turnId === turnId) as any;
    expect(started?.sessionId).toEqual(expect.any(String));
    return started?.sessionId as string;
  };

  it("runs two consecutive prompts on one child without re-initialize/load", async () => {
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "warm-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    const t1 = await instance.adapter.sendTurn({ threadId: "t-warm", text: "one", system: "persona-a" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    const sessionId = sessionIdFor(t1.turnId);

    const t2 = await instance.adapter.sendTurn({
      threadId: "t-warm",
      text: "two",
      system: "persona-b-with-task-state",
      resumeCursor: sessionId,
    });
    expect(t2.turnId).not.toBe(t1.turnId);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);

    const rpc = await waitForRpc((m) => m.filter((x) => x === "session/prompt").length >= 2);
    expect(rpc.filter((m) => m === "initialize")).toHaveLength(1);
    expect(rpc.filter((m) => m === "session/new")).toHaveLength(1);
    expect(rpc.filter((m) => m === "session/load")).toHaveLength(0);
    expect(rpc.filter((m) => m === "session/prompt").length).toBeGreaterThanOrEqual(2);
    // Distinct Orbit turnIds; same provider session; system text change did not invalidate reuse.
    expect(sessionIdFor(t2.turnId)).toBe(sessionId);
    expect(recorder.events.filter((e) => e.type === "content.delta" && e.turnId === t2.turnId).length).toBeGreaterThan(0);
  });

  it("starts fresh when model, effort, approval, cwd, or tools change", async () => {
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "drift-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    const t1 = await instance.adapter.sendTurn({
      threadId: "t-drift",
      text: "one",
      model: "grok-4.6",
      effort: "low",
      approval: "ask",
      cwd: scratch,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    const sessionId = sessionIdFor(t1.turnId);

    // Model change must cold-start.
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    const t2 = await instance.adapter.sendTurn({
      threadId: "t-drift",
      text: "two",
      model: "grok-4.5",
      effort: "low",
      approval: "ask",
      cwd: scratch,
      resumeCursor: sessionId,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    // Model mismatch discards warm and cold-starts (load if resumeCursor set, else new).
    const afterModel = rpcMethods();
    expect(afterModel.filter((m) => m === "initialize").length).toBeGreaterThanOrEqual(1);
    expect(afterModel.includes("session/load") || afterModel.includes("session/new")).toBe(true);

    const session2 = sessionIdFor(t2.turnId);
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    const t3 = await instance.adapter.sendTurn({
      threadId: "t-drift",
      text: "three",
      model: "grok-4.5",
      effort: "high",
      approval: "ask",
      cwd: scratch,
      resumeCursor: session2,
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t3.turnId);
    // Effort drift → another cold session/new (rpc dump rewritten by new process).
    expect(rpcMethods().includes("session/new") || rpcMethods().includes("initialize")).toBe(true);
  });

  it("isolates two bot instances (no cross-bot warm pooling)", async () => {
    process.env.FAKE_ACP_MODE = "happy";
    const a = await WarmGrok.create({
      instanceId: "speed4-a",
      displayName: "A",
      environment: { ...fakeEnv(), FAKE_ACP_SESSION_ID: "fake-session-a" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
    });
    const b = await WarmGrok.create({
      instanceId: "speed4-b",
      displayName: "B",
      environment: { ...fakeEnv(), FAKE_ACP_SESSION_ID: "fake-session-b" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
    });
    const ra = recordEvents(a.adapter);
    const rb = recordEvents(b.adapter);
    try {
      const ta = await a.adapter.sendTurn({ threadId: "thread-a", text: "a1" });
      await ra.until((e) => e.type === "turn.completed" && e.turnId === ta.turnId);
      const tb = await b.adapter.sendTurn({ threadId: "thread-b", text: "b1" });
      await rb.until((e) => e.type === "turn.completed" && e.turnId === tb.turnId);
      const sa = (ra.events.find((e) => e.type === "session.started") as any).sessionId;
      const sb = (rb.events.find((e) => e.type === "session.started") as any).sessionId;
      // Follow-ups stay on their own instance/thread.
      await a.adapter.sendTurn({ threadId: "thread-a", text: "a2", resumeCursor: sa });
      await ra.until((e) => e.type === "turn.completed" && e.turnId !== ta.turnId);
      await b.adapter.sendTurn({ threadId: "thread-b", text: "b2", resumeCursor: sb });
      await rb.until((e) => e.type === "turn.completed" && e.turnId !== tb.turnId);
      expect(sa).toBeTruthy();
      expect(sb).toBeTruthy();
      expect(sa).not.toBe(sb);
    } finally {
      ra.stop();
      rb.stop();
      await a.dispose();
      await b.dispose();
    }
  });

  it("does not reuse when resumeCursor is missing or different", async () => {
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "cursor-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    const t1 = await instance.adapter.sendTurn({ threadId: "t-cursor", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    const sessionId = sessionIdFor(t1.turnId);
    const promptsAfterT1 = (await settledRpc()).filter((m) => m === "session/prompt").length;

    // Missing cursor (compaction) → kill warm + cold respawn. A new process
    // overwrites the rpc dump, so prompt count resets instead of accumulating.
    // Distinct FAKE_ACP_SESSION_ID reaches the cold child via process.env (same
    // mid-test switch pattern as FAKE_ACP_MODE), so we can assert a new session.
    process.env.FAKE_ACP_SESSION_ID = "fake-session-after-compact";
    const t2 = await instance.adapter.sendTurn({ threadId: "t-cursor", text: "compacted" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    const afterMissing = await waitForRpc((m) => m.includes("session/new") || m.includes("initialize"));
    expect(afterMissing.filter((m) => m === "session/prompt").length).toBeLessThanOrEqual(promptsAfterT1);
    expect(afterMissing.includes("session/new") || afterMissing.includes("initialize")).toBe(true);
    expect(sessionIdFor(t2.turnId)).toBeTruthy();
    expect(sessionIdFor(t2.turnId)).not.toBe(sessionId);

    // Different cursor → session/load (or new after failed load) on a fresh child.
    const t3 = await instance.adapter.sendTurn({
      threadId: "t-cursor",
      text: "rewind",
      resumeCursor: "other-session-id",
      resumeFallback: { text: "fallback" },
    });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t3.turnId);
    const afterDiff = await waitForRpc((m) => m.includes("session/load") || m.includes("session/new"));
    expect(afterDiff.includes("session/load") || afterDiff.includes("session/new")).toBe(true);
    expect(sessionId).toBeTruthy();
  });

  it("recovers with a cold spawn after stopAll kills the warm child", async () => {
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "kill-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    const t1 = await instance.adapter.sendTurn({ threadId: "t-kill", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    const sessionId = sessionIdFor(t1.turnId);
    const promptsBeforeKill = (await settledRpc()).filter((m) => m === "session/prompt").length;
    await instance.adapter.stopAll();
    const t2 = await instance.adapter.sendTurn({ threadId: "t-kill", text: "two", resumeCursor: sessionId });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    const rpc = await waitForRpc((m) => m.includes("initialize") || m.includes("session/load") || m.includes("session/new"));
    // New process overwrote the dump (not an accumulated warm follow-up).
    expect(rpc.filter((m) => m === "session/prompt").length).toBeLessThanOrEqual(promptsBeforeKill);
    expect(rpc.includes("session/load") || rpc.includes("session/new") || rpc.includes("initialize")).toBe(true);
  });

  it("recovers after a poisoned RPC failure without duplicate generation", async () => {
    await createWarm("fail-after-text");
    const t1 = await instance.adapter.sendTurn({ threadId: "t-poison", text: "boom" });
    const done1 = await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    expect(done1).toMatchObject({ ok: false });
    process.env.FAKE_ACP_MODE = "happy";
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "poison-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    const t2 = await instance.adapter.sendTurn({ threadId: "t-poison", text: "recover" });
    const done2 = await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    expect(done2).toMatchObject({ ok: true });
    expect((await settledRpc()).filter((m) => m === "session/prompt").length).toBeGreaterThanOrEqual(1);
  });

  it("cancel then send starts a fresh turn", async () => {
    // Use stock hang interrupt path (same as existing ACP suite).
    await createWarm("hang");
    const t1 = await instance.adapter.sendTurn({ threadId: "t-cancel", text: "hang" });
    await recorder.until((e) => e.type === "content.delta" || e.type === "turn.started");
    await instance.adapter.interruptTurn("t-cancel");
    const done1 = await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId, 15_000);
    expect(done1).toMatchObject({ ok: false, stopReason: "interrupted" });
    process.env.FAKE_ACP_MODE = "happy";
    const t2 = await instance.adapter.sendTurn({ threadId: "t-cancel", text: "after" });
    const done2 = await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    expect(done2).toMatchObject({ ok: true });
    expect(t2.turnId).not.toBe(t1.turnId);
  });

  it("cancel while billing readiness is pending does not retry the canceled prompt", async () => {
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "billing-stop.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm("billing-hang");
    const t1 = await instance.adapter.sendTurn({ threadId: "t-bill-cancel", text: "one" });
    await waitForRpc((m) => m.includes("_x.ai/billing"));
    await instance.adapter.interruptTurn("t-bill-cancel");
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(rpcMethods().filter((m) => m === "session/prompt")).toHaveLength(1);
  });

  it("allows an immediate follow-up send from a turn.completed listener", async () => {
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "sync-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    let follow: Promise<{ turnId: string }> | null = null;
    let sessionId = "";
    const unsub = instance.adapter.onEvent((e) => {
      if (e.type === "session.started") sessionId = (e as any).sessionId;
      if (e.type === "turn.completed" && (e as any).ok && !follow && sessionId) {
        follow = instance.adapter.sendTurn({
          threadId: "t-sync",
          text: "from-callback",
          resumeCursor: sessionId,
        });
      }
    });
    try {
      const t1 = await instance.adapter.sendTurn({ threadId: "t-sync", text: "one" });
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
      expect(follow).toBeTruthy();
      const t2 = await follow!;
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
      const rpc = await waitForRpc((m) => m.filter((x) => x === "session/prompt").length >= 2);
      expect(rpc.filter((m) => m === "session/prompt").length).toBeGreaterThanOrEqual(2);
      expect(rpc.filter((m) => m === "initialize").length).toBe(1);
    } finally {
      unsub();
    }
  });

  it("evicts an idle warm child after TTL", async () => {
    const ShortTtl = createAcpDriver({
      ...grokSupport,
      warmSessionIdentity: () => "speed4-ttl-identity",
      warmPool: acceleratedWarmPool(80),
      isAuthenticated: () => true,
    });
    process.env.FAKE_ACP_MODE = "happy";
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "ttl-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    instance = await ShortTtl.create({
      instanceId: "speed4-ttl",
      displayName: "TTL",
      environment: fakeEnv(),
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
    });
    recorder = recordEvents(instance.adapter);
    const t1 = await instance.adapter.sendTurn({ threadId: "t-ttl", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    const sessionId = sessionIdFor(t1.turnId);
    const promptsAfterT1 = (await settledRpc()).filter((m) => m === "session/prompt").length;
    // 80ms TTL needs real margin here: under CI scheduler contention the eviction
    // setTimeout can fire late, so a short wait races it and flakes.
    await new Promise((r) => setTimeout(r, 800));
    const t2 = await instance.adapter.sendTurn({ threadId: "t-ttl", text: "two", resumeCursor: sessionId });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    const after = await waitForRpc((m) => m.includes("initialize") || m.includes("session/load") || m.includes("session/new"));
    // TTL eviction kills the idle child; the follow-up is a cold respawn that
    // overwrites the rpc dump instead of accumulating another prompt on it.
    expect(after.filter((m) => m === "session/prompt").length).toBeLessThanOrEqual(promptsAfterT1);
    expect(after.includes("initialize") || after.includes("session/new") || after.includes("session/load")).toBe(true);
  });

  it("dispose kills owned warm children", async () => {
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "dispose-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    const t1 = await instance.adapter.sendTurn({ threadId: "t-dispose", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    await instance.dispose();
    // Recreate — prior warm must be gone (new process / initialize).
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "dispose-rpc2.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    const t2 = await instance.adapter.sendTurn({ threadId: "t-dispose", text: "two" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    const rpc = await waitForRpc((m) => m.includes("initialize"));
    expect(rpc.filter((m) => m === "initialize").length).toBeGreaterThanOrEqual(1);
  });

  it("reads billing at most once a minute across warm reuse", async () => {
    process.env.FAKE_ACP_BILLING_END = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "bill-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      await createWarm("happy");
      const billed = (turnId: string) => recorder.events.some((e) => e.type === "account.rate-limits.updated" && e.turnId === turnId);
      const turn = async (text: string, resumeCursor?: string) => {
        const { turnId } = await instance.adapter.sendTurn({ threadId: "t-bill", text, resumeCursor });
        await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
        return turnId;
      };
      const t1 = await turn("one");
      expect(billed(t1)).toBe(true);
      const sessionId = sessionIdFor(t1);
      const t2 = await turn("two", sessionId);
      expect(billed(t2)).toBe(false);
      expect((await settledRpc()).filter((m) => m === "_x.ai/billing")).toHaveLength(1);
      skew = 60_000;
      const t3 = await turn("three", sessionId);
      expect(billed(t3)).toBe(true);
      expect((await settledRpc()).filter((m) => m === "_x.ai/billing")).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("preserves permission asks on a warm follow-up", async () => {
    // Child mode is fixed at spawn — keep permission mode for both turns.
    await createWarm("permission");
    const t1 = await instance.adapter.sendTurn({ threadId: "t-perm", text: "ask-1" });
    const opened1 = await recorder.until((e) => e.type === "request.opened" && e.turnId === t1.turnId);
    await instance.adapter.respondToRequest!("t-perm", (opened1 as any).requestId, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    const sessionId = sessionIdFor(t1.turnId);
    const t2 = await instance.adapter.sendTurn({ threadId: "t-perm", text: "ask-2", resumeCursor: sessionId });
    const opened2 = await recorder.until((e) => e.type === "request.opened" && e.turnId === t2.turnId);
    await instance.adapter.respondToRequest!("t-perm", (opened2 as any).requestId, { behavior: "allow" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
  });

  it("preserves steer on a warm follow-up", async () => {
    await createWarm("steer");
    const t1 = await instance.adapter.sendTurn({ threadId: "t-steer-warm", text: "first" });
    await recorder.until((e) => e.type === "content.delta" && e.turnId === t1.turnId);
    expect(await instance.adapter.steer!("t-steer-warm", "extra-1")).toBe(true);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    const sessionId = sessionIdFor(t1.turnId);
    const t2 = await instance.adapter.sendTurn({ threadId: "t-steer-warm", text: "second", resumeCursor: sessionId });
    await recorder.until((e) => e.type === "content.delta" && e.turnId === t2.turnId);
    expect(await instance.adapter.steer!("t-steer-warm", "extra-2")).toBe(true);
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
  });

  it("filters injected late notifications with wrong session or isReplay", async () => {
    process.env.FAKE_ACP_LATE_CHUNK_MS = "30";
    process.env.FAKE_ACP_LATE_TEXT = "LATE_WRONG";
    process.env.FAKE_ACP_LATE_SESSION_ID = "not-this-session";
    process.env.FAKE_ACP_RPC_DUMP = join(scratch, "late-rpc.json");
    writeFileSync(process.env.FAKE_ACP_RPC_DUMP, "[]");
    await createWarm();
    const t1 = await instance.adapter.sendTurn({ threadId: "t-late", text: "one" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t1.turnId);
    await new Promise((r) => setTimeout(r, 80));
    // Wrong-session late chunk must not appear as assistant text on t1 after settle
    // (handlers are cleared) nor leak into a follow-up before promptSent.
    const lateOnT1 = recorder.events.filter(
      (e) => e.type === "content.delta" && e.turnId === t1.turnId && (e as any).delta === "LATE_WRONG",
    );
    expect(lateOnT1).toHaveLength(0);

    // The fake CLI reads its late-event settings only when it starts. Replace
    // the warm child before testing the replay metadata gate.
    recorder.stop();
    await instance.dispose();
    delete process.env.FAKE_ACP_LATE_SESSION_ID;
    process.env.FAKE_ACP_LATE_REPLAY = "1";
    process.env.FAKE_ACP_LATE_TEXT = "LATE_REPLAY";
    await createWarm();
    const t2 = await instance.adapter.sendTurn({ threadId: "t-late", text: "two" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === t2.turnId);
    await new Promise((r) => setTimeout(r, 80));
    const replayOnT2 = recorder.events.filter(
      (e) => e.type === "content.delta" && e.turnId === t2.turnId && (e as any).delta === "LATE_REPLAY",
    );
    expect(replayOnT2).toHaveLength(0);
  });
});


describe("ACP decodeConfig", () => {
  it("requires an explicit boolean to opt into prewarm", () => {
    expect(GrokAgentDriver.decodeConfig({ prewarm: true }).prewarm).toBe(true);
    expect(GrokAgentDriver.decodeConfig({ prewarm: "true" }).prewarm).toBe(false);
  });
  it("resolves a dynamic model catalog when a support provides one", async () => {
    const support: AcpSupport = {
      driverKind: "dynamic-test",
      displayName: "Dynamic Test",
      models: { default: "fallback", options: [{ id: "fallback", label: "Fallback" }] },
      defaultCli: FAKE_CLI,
      nativeSource: "dynamic-test.acp",
      loginNote: "not authenticated",
      spawnArgs: () => [],
      pickAuthMethod: () => null,
      authFailure: "continue",
      isAuthenticated: () => true,
      resolveModels: async () => ({
        default: "dynamic-model",
        options: [{ id: "dynamic-model", label: "Dynamic model" }],
      }),
    };
    const driver = createAcpDriver(support);
    const instance = await driver.create({
      instanceId: "dynamic-test",
      displayName: "Dynamic Test",
      environment: {},
      enabled: true,
      config: driver.defaultConfig(),
    });
    expect(instance.models).toEqual({
      default: "dynamic-model",
      options: [{ id: "dynamic-model", label: "Dynamic model" }],
    });
    await instance.dispose();
  });
  it("grok defaults to the grok binary", () => {
    expect(GrokAgentDriver.decodeConfig({})).toEqual({ cli: "grok", fullAuto: false, prewarm: false, workspace: undefined });
  });
  it("grok declares official installers including Windows PowerShell", () => {
    expect(GrokAgentDriver.install?.command).toEqual({
      darwin: "curl -fsSL https://x.ai/cli/install.sh | bash",
      linux: "curl -fsSL https://x.ai/cli/install.sh | bash",
      win32: "irm https://x.ai/cli/install.ps1 | iex",
    });
    expect(GrokAgentDriver.install?.docsUrl).toBe("https://x.ai/cli");
    expect(GrokAgentDriver.install?.signInCommand).toBe("grok login");
  });
  it("fullAuto only when explicitly true", () => {
    expect(GrokAgentDriver.decodeConfig({ fullAuto: "yes" }).fullAuto).toBe(false);
    expect(GrokAgentDriver.decodeConfig({ fullAuto: true }).fullAuto).toBe(true);
  });

  it("does not advertise or accept local CUA in full-auto mode", async () => {
    const fullAuto = await GrokAgentDriver.create({
      instanceId: "grok-full-auto",
      displayName: "Grok Full Auto",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    expect(fullAuto.adapter.capabilities.localComputerMcp).toBe(false);
    await expect(
      fullAuto.adapter.sendTurn({
        threadId: "t-full-auto-local",
        text: "click",
        integrations: {
          localComputer: {
            command: "/cua-driver",
            args: ["mcp"],
            env: {},
            platform: "linux",
            scope: "local-computer",
          },
        },
      }),
    ).rejects.toThrow(/interactive provider approvals/);
    await fullAuto.dispose();
  });
});

describe("ACP turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async (driver = GrokAgentDriver, mode?: string, fullAuto = false) => {
    if (mode) process.env.FAKE_ACP_MODE = mode;
    instance = await driver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-test-"));
  });

  it("steers Grok through an acknowledged interjection in the running prompt", async () => {
    await create(GrokAgentDriver, "steer");
    expect(instance.adapter.capabilities.queueing).toBe(true);
    expect(await instance.adapter.steer!("missing", "extra")).toBe(false);
    await instance.adapter.sendTurn({ threadId: "t-steer", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-steer", "extra")).toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "content.delta", delta: "extra" }));
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", text: "working" }));
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", text: "extra" }));
    expect(await instance.adapter.steer!("t-steer", "late")).toBe(false);
  });

  it("joins no line sent after a change to Ask to a Grok turn that runs on Auto", async () => {
    await create(GrokAgentDriver, "steer");
    await instance.adapter.sendTurn({ threadId: "t-steer-ask", text: "first", approval: "auto" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-steer-ask", "ask me first", undefined, { approval: "ask" })).toBe(false);
    expect(await instance.adapter.steer!("t-steer-ask", "extra", undefined, { approval: "auto" })).toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("does not mistake a removed Grok prompt for a delivered interjection", async () => {
    await create(GrokAgentDriver, "steer-removed");
    await instance.adapter.sendTurn({ threadId: "t-removed", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-removed", "extra")).toBe(false);
    await instance.adapter.interruptTurn("t-removed");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("gives a Grok steer back that was removed unread after the running prompt ended", async () => {
    await create(GrokAgentDriver, "steer-removed-late");
    await instance.adapter.sendTurn({ threadId: "t-removed-late", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    const consumed = vi.fn();
    expect(await instance.adapter.steer!("t-removed-late", "extra", consumed)).toBe(false);
    expect(consumed).not.toHaveBeenCalled();
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: null });
  });

  it.each(["steer-refusal", "steer-refusal-id"])("counts a refused follow-up as read once (%s)", async (mode) => {
    await create(GrokAgentDriver, mode);
    const rows: string[] = [];
    instance.adapter.onEvent((event) => {
      if (event.type === "runtime.error" || event.type === "turn.completed") rows.push(event.type);
    });
    await instance.adapter.sendTurn({ threadId: "t-refused", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    const consumed = vi.fn(() => rows.push("extra"));
    const taken = await instance.adapter.steer!("t-refused", "extra", consumed);
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: false, stopReason: "refusal" });
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", safetyRefusal: "Grok" }));
    expect(taken).toBe(true);
    expect(rows).toEqual(["extra", "runtime.error", "turn.completed"]);
    expect(consumed.mock.calls).toEqual([[true, true, true]]);
  });

  it("waits for a Grok interjection notice that trails its prompt result", async () => {
    await create(GrokAgentDriver, "steer-result-first");
    await instance.adapter.sendTurn({ threadId: "t-result-first", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    expect(await instance.adapter.steer!("t-result-first", "extra")).toBe(true);
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "extra")).toHaveLength(1);
  });

  it("keeps a Grok steer that outlives the running prompt inside the same turn", async () => {
    await create(GrokAgentDriver, "steer-original-first");
    await instance.adapter.sendTurn({ threadId: "t-original-first", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    // read once the queued prompt starts to answer, before that answer is whole
    const answered = () => recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "extra");
    const told: boolean[] = [];
    expect(await instance.adapter.steer!("t-original-first", "extra", () => told.push(answered()))).toBe(true);
    expect(told).toEqual([false]);
    expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", text: "working" }));
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "extra")).toHaveLength(1);
  });

  it("reports a Grok steer accepted at end_turn as read after the reply", async () => {
    await create(GrokAgentDriver, "steer-original-first");
    await instance.adapter.sendTurn({ threadId: "t-grok-after", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    const consumed = vi.fn();
    expect(await instance.adapter.steer!("t-grok-after", "extra", consumed)).toBe(true);
    expect(consumed.mock.calls).toEqual([[true, true, true]]);
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: null });
  });

  it.each(["steer-two-replies", "steer-two-replies-tool", "steer-two-replies-first-refused"])("keeps two Grok replies under their questions in one read (%s)", async mode => {
    await create(GrokAgentDriver, mode);
    const rows = ["first"];
    instance.adapter.onEvent((event) => {
      if (event.type === "item.completed" && event.itemType === "assistant_text") rows.push(event.text!);
      if (event.type === "runtime.error" && event.safetyRefusal) rows.push("refused");
    });
    await instance.adapter.sendTurn({ threadId: "t-both", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    const consumed = vi.fn(() => rows.push("second"));
    expect(await instance.adapter.steer!("t-both", "second", consumed)).toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(rows).toEqual(["first", "working", ...(mode.endsWith("-first-refused") ? ["refused"] : []), "second", "second answer"]);
    expect(consumed.mock.calls).toEqual([[true, true, true]]);
  });

  it("reports a Grok interjection without afterReply", async () => {
    await create(GrokAgentDriver, "steer");
    await instance.adapter.sendTurn({ threadId: "t-grok-interject", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    const consumed = vi.fn();
    expect(await instance.adapter.steer!("t-grok-interject", "extra", consumed)).toBe(true);
    expect(consumed.mock.calls).toEqual([[true, false, true]]);
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true, stopReason: null });
  });

  it("reports a Grok steer before the turn it joined ends in the same read", async () => {
    await create(GrokAgentDriver, "steer-one-read");
    await instance.adapter.sendTurn({ threadId: "t-one-read", text: "first" });
    await recorder.until((e) => e.type === "content.delta");
    const told: Array<{ taken: boolean; over: boolean }> = [];
    expect(await instance.adapter.steer!("t-one-read", "extra", (taken) => {
      told.push({ taken, over: recorder.events.some((e) => e.type === "turn.completed") });
    })).toBe(true);
    await recorder.until((e) => e.type === "turn.completed");
    expect(told).toEqual([{ taken: true, over: false }]);
  });

  it("does not advertise steering on unproven ACP engines", async () => {
    await create(LenientDriver);
    expect(instance.adapter.capabilities.queueing).not.toBe(true);
    expect(instance.adapter.steer).toBeUndefined();
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.FAKE_ACP_RPC_DUMP;
    delete process.env.XAI_API_KEY;
    delete process.env.META_API_KEY;
    delete process.env.CURSOR_API_KEY;
    delete process.env.CURSOR_AUTH_TOKEN;
    delete process.env.BOX_TOKEN;
    delete process.env.OMB_TTS_KEY;
    delete process.env.FAKE_ACP_MODELS;
    delete process.env.FAKE_ACP_MODEL_STICKS;
    delete process.env.FAKE_ACP_USAGE_ROOT;
    delete process.env.FAKE_ACP_PROMPT_META;
    delete process.env.FAKE_ACP_PERMISSION_KINDS;
    delete process.env.FAKE_ACP_BILLING_PERCENT;
    delete process.env.FAKE_ACP_BILLING_END;
    delete process.env.FAKE_ACP_RETRY_METHOD;
    for (const name of FOREIGN_CREDENTIALS) delete process.env[name];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("normalizes a full turn into the canonical event sequence", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-happy", text: "hi", model: "grok-4.5" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "turn.stage",
      "session.started",
      "turn.stage",
      "content.delta",
      "item.completed", // assistant_text before the tool, not summed on settle
      "item.started", // tool tc-1
      "item.completed", // tool tc-1 done
      "thread.token-usage.updated",
      "account.rate-limits.updated",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "grokAgent")).toBe(true);
    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated")!;
    expect(usage).toMatchObject({ input: 10, output: 5 });
    const text = recorder.events.find((e) => e.type === "item.completed" && (e as any).itemType === "assistant_text")!;
    expect((text as any).text).toBe("hello from fake acp");
    const done = recorder.events.at(-1)!;
    expect(done).toMatchObject({ type: "turn.completed", ok: true });
    expect(instance.adapter.hasSession("t-happy")).toBe(false);
  });

  it("lets an ambiently-authenticated Muse session past the handshake with no ACP authenticate step", async () => {
    // The harness advertises no authMethods (live `muse serve` initialize
    // carries none either), so pickAuthMethod is null; the META_API_KEY /
    // stored login is the whole credential and must reach session/new.
    process.env.META_API_KEY = "meta-key";
    await create(MuseAgentDriver, "no-auth");
    await instance.adapter.sendTurn({ threadId: "t-muse-ambient-auth", text: "hi", model: "muse-spark-1.3" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events).not.toContainEqual(expect.objectContaining({ type: "runtime.error" }));
  });

  it("translates Windows MCP commands for the WSL-crossing Muse driver", async () => {
    // The local spawn stays Windows-side, so the turn cwd must exist here;
    // the Windows-shaped server command is what crosses translated. cwd
    // mapping itself is covered by wslSessionPaths below (a Windows cwd
    // cannot spawn a child off-Windows to observe it through).
    process.env.META_API_KEY = "meta-key";
    await create(MuseAgentDriver);
    const dump = join(scratch, "wsl-paths.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-muse-wsl-paths",
      text: "hi",
      model: "muse-spark-1.3",
      cwd: scratch,
      integrations: { agents: { command: "C:\\tools\\agent-server.exe", args: ["--port", "8080"], env: {} } },
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    // The dump records session/new's cwd verbatim: translated on win32 where
    // the scratch dir is Windows-shaped, untouched POSIX elsewhere.
    expect(JSON.parse(readFileSync(`${dump}.cwd.json`, "utf8"))).toBe(toWslPath(scratch));
    const servers = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8"));
    expect(servers).toContainEqual(
      expect.objectContaining({ name: "agents", command: "/mnt/c/tools/agent-server.exe", args: ["--port", "8080"] }),
    );
  });

  it("sends MCP commands verbatim for drivers that stay on Windows", async () => {
    await create(GrokAgentDriver);
    const dump = join(scratch, "verbatim-paths.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-grok-verbatim-paths",
      text: "hi",
      model: "grok-4.5",
      cwd: scratch,
      integrations: { agents: { command: "C:\\tools\\agent-server.exe", args: [], env: {} } },
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(`${dump}.cwd.json`, "utf8"))).toBe(scratch);
    const servers = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8"));
    expect(servers).toContainEqual(expect.objectContaining({ name: "agents", command: "C:\\tools\\agent-server.exe" }));
  });

  // Grok already reaches MCP tools through its own search_tool and use_tool
  // (test/fixtures/recorded/grok/agents-allow-rule.json), so the catalog stays
  // an opt-in here: ORBIT_WINK_TOOL_CATALOG=1 for the eval arm.
  it.each(["", "0", "1"])("leaves Grok's agents tools to Grok's own tool search with catalog flag %s", async (flag) => {
    vi.stubEnv("ORBIT_WINK_TOOL_CATALOG", flag);
    await create(GrokAgentDriver);
    const dump = join(scratch, "grok-catalog.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-grok-catalog", text: "hi", model: "grok-4.5", cwd: scratch, integrations: { agents: { command: process.execPath, args: [AGENTS_PROXY], env: { ...AGENTS_IDENTITY, OMB_OWNER_CHATS: "1" } } } });
    expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    // SAFETY: the fake ACP CLI dumps session/new mcpServers as acp/core.ts built them
    const servers = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as { name: string; env: { name: string; value: string }[] }[];
    const env = Object.fromEntries(servers.find((server) => server.name === "agents")!.env.map(({ name, value }) => [name, value]));
    expect(env.OMB_WINK_TOOL_CATALOG).toBe(flag === "1" ? "1" : undefined);
    if (flag === "") {
      const tools = await listAgentsTools(env);
      expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([...CATALOG_ONLY, "search_my_chats"]));
      const chars = schemaChars(tools);
      expect(chars - pickResultBytes(tools), `Grok can search ${chars} chars of Wink tool schemas; measure before raising this budget`).toBeLessThanOrEqual(25_942);
    }
    vi.unstubAllEnvs();
  });

  it("emits each assistant text block before the tool that follows it", async () => {
    await create(GrokAgentDriver, "interleave");
    await instance.adapter.sendTurn({ threadId: "t-interleave", text: "go", model: "grok-4.5" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "turn.stage",
      "session.started",
      "turn.stage",
      "content.delta",
      "item.completed", // before one
      "item.started", // tc-1
      "item.completed", // tc-1
      "content.delta",
      "item.completed", // before two
      "item.started", // tc-2
      "item.completed", // tc-2
      "content.delta",
      "thread.token-usage.updated",
      "account.rate-limits.updated",
      "item.completed", // after — no following tool, so settle flushes
      "turn.completed",
    ]);
    const texts = recorder.events
      .filter((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text")
      .map((e) => (e as { text: string }).text);
    expect(texts).toEqual(["before one", "before two", "after"]);
  });

  it("keeps nonterminal tool progress visible to the liveness watchdog", async () => {
    await create(GrokAgentDriver, "tool-progress");
    await instance.adapter.sendTurn({ threadId: "t-tool-progress", text: "go", model: "grok-4.5" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(recorder.events.filter((e) => e.type === "item.updated")).toEqual([
      expect.objectContaining({ itemType: "tool", itemId: "tc-progress", tokens: 4 }),
      expect.objectContaining({ itemType: "tool", itemId: "tc-progress", tokens: null }),
    ]);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("reads token usage from the root of the prompt result", async () => {
    process.env.FAKE_ACP_USAGE_ROOT = "1";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-usage-root", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated");
    expect(usage).toMatchObject({ input: 10, output: 5 });
  });

  it("records Grok cachedReadTokens as cachedInput", async () => {
    process.env.FAKE_ACP_PROMPT_META = JSON.stringify({
      modelId: "grok-4.7-build-fast",
      inputTokens: 31831,
      outputTokens: 42,
      cachedReadTokens: 31104,
      reasoningTokens: 41,
      usage: { inputTokens: 31831, outputTokens: 42, totalTokens: 31873, cachedReadTokens: 31104, cacheCreationTokens: 0, reasoningTokens: 41 },
    });
    await create();
    await instance.adapter.sendTurn({ threadId: "t-cached", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    const usage = recorder.events.find((e) => e.type === "thread.token-usage.updated");
    expect(usage).toMatchObject({ input: 31831, output: 42, cachedInput: 31104 });
  });

  it("passes ACP stdio flags and strips foreign provider keys from the child env", async () => {
    await create();
    const dump = join(scratch, "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.XAI_API_KEY = "xai-should-not-leak";
    process.env.META_API_KEY = "meta-should-not-leak";
    process.env.CURSOR_API_KEY = "cursor-should-not-leak";
    process.env.CURSOR_AUTH_TOKEN = "cursor-token-should-not-leak";
    // workspace credentials with no CLI consumer at all — held by the
    // harness (env-injected at boot by the desktop shell), used in-process
    process.env.BOX_TOKEN = "box-should-not-leak";
    process.env.OMB_TTS_KEY = "tts-should-not-leak";

    await instance.adapter.sendTurn({ threadId: "t-hygiene", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.argv).toContain("agent");
    expect(seen.argv).toContain("stdio");
    expect(seen.env.XAI_API_KEY).toBeUndefined();
    expect(seen.env.META_API_KEY).toBeUndefined();
    expect(seen.env.CURSOR_API_KEY).toBeUndefined();
    expect(seen.env.CURSOR_AUTH_TOKEN).toBeUndefined();
    expect(seen.env.BOX_TOKEN).toBeUndefined();
    expect(seen.env.OMB_TTS_KEY).toBeUndefined();
  });

  it("hands its children no credential it was not granted, known or not", async () => {
    await create();
    const dump = join(scratch, "dump-allowlist.json");
    process.env.FAKE_ACP_DUMP = dump;
    for (const name of FOREIGN_CREDENTIALS) process.env[name] = `${name}-must-not-leak`;

    await instance.adapter.sendTurn({ threadId: "t-cred-allowlist", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(Object.keys(seen.env).filter((name) => FOREIGN_CREDENTIALS.includes(name))).toEqual([]);
  });

  it("keeps each ACP driver's granted credentials while stripping AWS", async () => {
    const cases: Array<{ name: string; driver: ProviderDriver; keep: Record<string, string> }> = [
      {
        name: "muse",
        driver: MuseAgentDriver,
        keep: { META_API_KEY: "meta-grant" },
      },
    ];
    for (const { name, driver, keep } of cases) {
      const dump = join(scratch, `dump-grant-${name}.json`);
      const previous = Object.fromEntries(
        [...FOREIGN_CREDENTIALS, ...Object.keys(keep)].map((key) => [key, process.env[key]]),
      );
      process.env.FAKE_ACP_DUMP = dump;
      for (const key of FOREIGN_CREDENTIALS) process.env[key] = `${key}-must-not-leak`;
      for (const [key, value] of Object.entries(keep)) process.env[key] = value;
      const granted = await driver.create({
        instanceId: `acp-grant-${name}`,
        displayName: name,
        environment: {},
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      try {
        await granted.snapshot();
        const seen = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
        const observedCredentials = Object.fromEntries(
          [...new Set(FOREIGN_CREDENTIALS)]
            .filter((key) => seen.env[key] !== undefined)
            .map((key) => [key, seen.env[key]]),
        );
        expect({ driver: name, env: observedCredentials }).toEqual({ driver: name, env: keep });
      } finally {
        await granted.dispose();
        for (const key of Object.keys(previous)) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
      }
    }
  });

  it("writes Unsloth's studio token into grok config and keeps it off the child", async () => {
    const home = temps.make(join(tmpdir(), "omb-acp-unsloth-"));
    mkdirSync(join(home, ".grok"), { recursive: true });
    const dump = join(scratch, "dump-unsloth.json");
    instance = await GrokAgentDriver.create({
      instanceId: "acp-unsloth",
      displayName: "ACP Test",
      environment: {
        HOME: home,
        USERPROFILE: home,
        FAKE_ACP_DUMP: dump,
        UNSLOTH_STUDIO_AUTH_TOKEN: "unsloth-grant",
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({
      threadId: "t-unsloth",
      text: "go",
      model: "unsloth::Qwen3.8-27B",
    });
    await recorder.until((e) => e.type === "turn.completed");
    const toml = readFileSync(join(home, ".grok", "config.toml"), "utf8");
    expect(toml).toContain("unsloth-grant");
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
    expect(seen.env.UNSLOTH_STUDIO_AUTH_TOKEN).toBeUndefined();
  });

  // ACP session/new accepts stdio MCP entries, so connected apps use the
  // same harness-owned bridge as Claude and Codex.
  it("mounts connected apps as a stdio MCP server", async () => {
    await create();
    const dump = join(scratch, "composio.json");
    process.env.FAKE_ACP_DUMP = dump;
    expect(instance.adapter.capabilities.composioMcp).toBe(true);
    await instance.adapter.sendTurn({
      threadId: "t-composio",
      text: "go",
      integrations: {
        composio: {
          command: process.execPath,
          args: ["/tmp/connector-proxy.js"],
          env: { OMB_CONNECTOR_UPSTREAM_URL: "http://127.0.0.1:8799/api/internal/connectors/mcp" },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    expect(JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8"))).toContainEqual({
      name: "composio",
      command: process.execPath,
      args: ["/tmp/connector-proxy.js"],
      env: [{ name: "OMB_CONNECTOR_UPSTREAM_URL", value: "http://127.0.0.1:8799/api/internal/connectors/mcp" }],
    });
  });

  it("mounts local CUA only on an approval-capable ACP instance", async () => {
    await create();
    const dump = join(scratch, "local-dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-local",
      text: "inspect",
      integrations: {
        localComputer: {
          command: "/opt/cua driver/cua-driver",
          args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
          env: { CUA_DRIVER_EMBEDDED: "1" },
          platform: "linux",
          generation: "generation-1",
          scope: "local-computer",
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpServers).toContainEqual({
      name: "computer",
      command: "/opt/cua driver/cua-driver",
      args: ["mcp", "--embedded", "--socket", "/run/user/1000/driver.sock"],
      env: [{ name: "CUA_DRIVER_EMBEDDED", value: "1" }],
    });
    expect(instance.adapter.capabilities.localComputerMcp).toBe(true);
  });

  it("mounts the phone bridge as a session MCP server", async () => {
    await create();
    const dump = join(scratch, "phone-dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({
      threadId: "t-phone",
      text: "check my phone",
      integrations: {
        phone: {
          command: "/usr/bin/node",
          args: ["/opt/orbit/phone-proxy.js"],
          env: { OMB_ADB_PATH: "/usr/bin/adb" },
        },
      },
    });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8"));
    expect(seen.mcpServers).toContainEqual({
      name: "phone",
      command: "/usr/bin/node",
      args: ["/opt/orbit/phone-proxy.js"],
      env: [{ name: "OMB_ADB_PATH", value: "/usr/bin/adb" }],
    });
    expect(instance.adapter.capabilities.phoneMcp).toBe(true);
  });

  it("surfaces a permission ask as request.opened and completes once allowed", async () => {
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({
      threadId: "t-perm",
      text: "go",
      integrations: {
        localComputer: {
          command: "/cua-driver",
          args: ["mcp"],
          env: {},
          platform: "linux",
          scope: "local-computer",
        },
      },
    });
    const opened = await recorder.until((e) => e.type === "request.opened");
    expect(opened).toMatchObject({
      requestType: "permission",
      tool: "shell",
      approvalScope: "local-computer",
    });

    await instance.adapter.respondToRequest("t-perm", (opened as any).requestId, { behavior: "allow" });
    const resolved = await recorder.until((e) => e.type === "request.resolved");
    expect(resolved).toMatchObject({
      behavior: "allow",
      source: "user",
      approvalScope: "local-computer",
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("keeps a permission ask open past 15 minutes until answered", async () => {
    const rawSetTimeout = globalThis.setTimeout;
    const longTimers: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (typeof ms === "number" && ms >= 15 * 60_000) longTimers.push(() => fn(...args));
      return rawSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);
    try {
      await create(GrokAgentDriver, "permission");
      await instance.adapter.sendTurn({ threadId: "t-wait-perm", text: "go" });
      const opened = await recorder.until((e) => e.type === "request.opened");
      for (const fire of longTimers) fire();
      expect(longTimers).toHaveLength(0);
      expect(recorder.events.filter((e) => e.type === "request.resolved")).toEqual([]);
      await instance.adapter.respondToRequest("t-wait-perm", (opened as any).requestId, { behavior: "allow" });
      expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({ behavior: "allow", source: "user" });
      expect(await recorder.until((e) => e.type === "turn.completed")).toMatchObject({ ok: true });
    } finally {
      spy.mockRestore();
    }
  });

  it("digests the full rawInput, so edits sharing a title stay distinct", async () => {
    await create(GrokAgentDriver, "permission-edits");
    await instance.adapter.sendTurn({ threadId: "t-edits", text: "go" });
    const answered = new Set<string>();
    const allowNext = async () => {
      const ask = await recorder.until((e) => e.type === "request.opened" && !answered.has((e as any).requestId));
      answered.add((ask as any).requestId);
      await instance.adapter.respondToRequest("t-edits", (ask as any).requestId, { behavior: "allow" });
    };
    await allowNext();
    await allowNext();
    await recorder.until((e) => e.type === "turn.completed");
    const opened = recorder.events.filter((e) => e.type === "request.opened");
    const started = recorder.events.filter((e) => e.type === "item.started" && e.title === "Edit src/app.ts");
    expect(opened).toHaveLength(2);
    expect(started).toHaveLength(2);
    expect(opened.map((e) => (e as any).summary)).toEqual(["Edit src/app.ts", "Edit src/app.ts"]);
    expect((opened[0] as any).inputDigest).not.toBe((opened[1] as any).inputDigest);
    expect((started[0] as any).inputDigest).not.toBe((started[1] as any).inputDigest);
  });

  /** ACP lets an agent advertise `allow_always` alongside `allow_once`, in any
   *  order. A one-time answer must select the one-time option: a persistent
   *  grant lives inside the provider CLI, where this app cannot revoke it. */
  const permissionPick = async (behavior: "allow" | "deny") => {
    const dump = join(scratch, `perm-${behavior}.json`);
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_PERMISSION_KINDS = "allow_always,allow_once,reject_always,reject_once";
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ threadId: `t-${behavior}`, text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    // SAFETY: until() matched type "request.opened", the variant carrying requestId.
    const outcome = await instance.adapter.respondToRequest(`t-${behavior}`, (opened as any).requestId, { behavior });
    expect(outcome).toBe(behavior === "allow" ? "allowed-once" : "rejected");
    await recorder.until((e) => e.type === "turn.completed");
    return JSON.parse(readFileSync(`${dump}.permission.json`, "utf8"));
  };

  it("answers a one-time allow with allow_once, not a persistent allow_always", async () => {
    expect(await permissionPick("allow")).toEqual(["allow_once"]);
  });

  it("answers a one-time deny with reject_once, not a persistent reject_always", async () => {
    expect(await permissionPick("deny")).toEqual(["reject_once"]);
  });

  /** fullAuto answers with nobody watching, so a persistent grant taken here
   *  is the one that would never be noticed. */
  it("auto-approves with allow_once when the agent lists allow_always first", async () => {
    const dump = join(scratch, "perm-auto.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_PERMISSION_KINDS = "allow_always,allow_once,reject_always,reject_once";
    await create(GrokAgentDriver, "permission", true);
    await instance.adapter.sendTurn({ threadId: "t-auto", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(`${dump}.permission.json`, "utf8"))).toEqual(["allow_once"]);
  });

  it("launches grok in plan mode and rejects every ask on a read-only turn, even on a full-auto instance", async () => {
    const dump = join(scratch, "perm-read-only.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_PERMISSION_KINDS = "allow_always,allow_once,reject_always,reject_once";
    await create(GrokAgentDriver, "permission", true);
    await instance.adapter.sendTurn({ threadId: "t-read-only", text: "go", approval: "auto", readOnly: true });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.map((e) => e.type)).not.toContain("request.opened");
    expect(JSON.parse(readFileSync(`${dump}.permission.json`, "utf8"))).toEqual(["reject_once"]);
    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv.slice(0, 2)).toEqual(["--permission-mode", "plan"]);
    expect(argv).not.toContain("bypassPermissions");
  });

  /** An agent offering only a persistent grant gets no answer at all: selecting
   *  allow_always would hand it a grant this app never recorded and cannot
   *  revoke, so the ask cancels loudly instead. */
  it("cancels the ask when the agent advertises no one-time allow", async () => {
    const dump = join(scratch, "perm-persistent.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_PERMISSION_KINDS = "allow_always,reject_always";
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ threadId: "t-persistent", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    // SAFETY: until() matched type "request.opened", the variant carrying requestId.
    // "allowed-once" here would put a user-approved row in the decision log
    // for a call that never ran: nothing was granted, so nothing is reportable
    expect(await instance.adapter.respondToRequest("t-persistent", (opened as any).requestId, { behavior: "allow" })).toBe(
      "unavailable",
    );
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({
      behavior: "deny",
      source: "system",
    });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(`${dump}.permission.json`, "utf8"))).toEqual([null]);
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toContain('offered no "allow_once" permission option');
  });

  /** The deny side of the same guarantee, and the quiet one: a persistent
   *  reject still denies, so the resolution reads "deny" either way and
   *  `source` is the only field separating this from an honest deny. */
  it("cancels the ask when the agent advertises no one-time reject", async () => {
    const dump = join(scratch, "perm-persistent-deny.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_PERMISSION_KINDS = "allow_always,reject_always";
    await create(GrokAgentDriver, "permission");
    await instance.adapter.sendTurn({ threadId: "t-persistent-deny", text: "go" });
    const opened = await recorder.until((e) => e.type === "request.opened");
    // SAFETY: until() matched type "request.opened", the variant carrying requestId.
    // the call did not run and the human asked for that, so this stays a denial
    expect(await instance.adapter.respondToRequest("t-persistent-deny", (opened as any).requestId, { behavior: "deny" })).toBe(
      "rejected",
    );
    expect(await recorder.until((e) => e.type === "request.resolved")).toMatchObject({
      behavior: "deny",
      source: "system",
    });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(`${dump}.permission.json`, "utf8"))).toEqual([null]);
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toContain('offered no "reject_once" permission option');
  });

  /** fullAuto answers on its own arm, which returns before the human ever
   *  hears about the ask, so the same guarantee needs pinning twice: this is
   *  the one path where nothing else would notice it lapse. */
  it("cancels in fullAuto when the agent advertises no one-time allow", async () => {
    const dump = join(scratch, "perm-auto-persistent.json");
    process.env.FAKE_ACP_DUMP = dump;
    process.env.FAKE_ACP_PERMISSION_KINDS = "allow_always,reject_always";
    await create(GrokAgentDriver, "permission", true);
    await instance.adapter.sendTurn({ threadId: "t-auto-persistent", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    // no request.opened: this answered on the fullAuto arm, not the human one
    expect(recorder.events.some((e) => e.type === "request.opened")).toBe(false);
    expect(JSON.parse(readFileSync(`${dump}.permission.json`, "utf8"))).toEqual([null]);
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toContain('offered no "allow_once" permission option');
  });

  /** The owner's report: an exhausted Grok week renders a red "Internal
   *  error" chip. The provider names the cause in `data`, so the chip must
   *  read as a usage limit — and stay retryable, because the window rolls. */
  it("grok reports an exhausted subscription as a usage limit, not a crash", async () => {
    await create(GrokAgentDriver, "usage-limit");
    await instance.adapter.sendTurn({ threadId: "t-usage", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err).toMatchObject({ usageLimit: { resetsAt: null } });
    expect(err.setup).toBeUndefined();
    expect(err.planSpent).toBeUndefined();
  });

  /** The harder half: the rejection says only "Internal error". The account's
   *  own billing call is the evidence, and it is on a path the error side
   *  never took — a failed turn used to skip the billing read entirely. */
  it("grok reads billing on a bare failure and classifies a full week as a usage limit", async () => {
    const end = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    process.env.FAKE_ACP_BILLING_PERCENT = "100";
    process.env.FAKE_ACP_BILLING_END = end;
    await create(GrokAgentDriver, "usage-limit-silent");
    await instance.adapter.sendTurn({ threadId: "t-usage-silent", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err).toMatchObject({ usageLimit: { resetsAt: Date.parse(end) }, planSpent: true });
  });

  /** The billing probe is awaited, so the child can die inside it. Whoever
   *  settles first owns the failure; the loser must stay quiet rather than
   *  post a second chip after the turn already completed. */
  it("does not report twice when the child dies inside the billing probe", async () => {
    await create(GrokAgentDriver, "usage-limit-close");
    await instance.adapter.sendTurn({ threadId: "t-usage-close", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toHaveLength(1);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed" });
  });

  /** A provider that already explained the failure keeps its explanation:
   *  billing sitting at 100% is corroboration for an opaque error, never a
   *  reason to overwrite one the provider named. */
  it.each([
    ["a named non-limit type", "usage-limit-typed"],
    ["a JSON-RPC protocol error", "usage-limit-protocol"],
  ])("does not relabel %s as a spent plan", async (_label, mode) => {
    process.env.FAKE_ACP_BILLING_PERCENT = "100";
    await create(GrokAgentDriver, mode);
    await instance.adapter.sendTurn({ threadId: `t-ruled-out-${mode}`, text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.usageLimit).toBeUndefined();
  });

  /** The named-rate-limit path needs the same guard the probe got: a local
   *  endpoint's throttle is not the grok.com account's spent week. */
  it("does not read a local inject's throttle as a spent subscription", async () => {
    process.env.FAKE_ACP_MODE = "usage-limit";
    mkdirSync(join(scratch, ".grok"), { recursive: true });
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: { HOME: scratch, GROK_HOME: join(scratch, ".grok") },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-usage-local-429", text: "go", model: "omlx::MiniMax-M3-4bit" });
    await recorder.until((e) => e.type === "turn.completed");
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.usageLimit).toBeUndefined();
  });

  /** configureSession is awaited inside the same try as the prompt, so its
   *  rejections land in the same catch. They carry an actionable message and
   *  must not be relabelled "your plan is used up" by a full billing window. */
  it("does not blame a spent plan for a failure that happened before the prompt", async () => {
    process.env.FAKE_ACP_BILLING_PERCENT = "100";
    await create(GrokAgentDriver, "set-model-invalid-params");
    await instance.adapter.sendTurn({ threadId: "t-usage-config", text: "go", model: "grok-4.6" });
    await recorder.until((e) => e.type === "turn.completed");
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.usageLimit).toBeUndefined();
    expect(err.message).toContain("session/set_model");
  });

  /** A local `host::model` turn never spent the grok.com subscription, so
   *  its failure must not be explained with that account's billing. */
  it("skips the billing probe for a local inject turn", async () => {
    process.env.FAKE_ACP_BILLING_PERCENT = "100";
    mkdirSync(join(scratch, ".grok"), { recursive: true });
    process.env.FAKE_ACP_MODE = "usage-limit-silent";
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: { HOME: scratch, GROK_HOME: join(scratch, ".grok") },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-usage-local", text: "go", model: "omlx::MiniMax-M3-4bit" });
    await recorder.until((e) => e.type === "turn.completed");
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.usageLimit).toBeUndefined();
  });

  it("leaves a bare failure alone while the week still has room", async () => {
    await create(GrokAgentDriver, "usage-limit-silent");
    await instance.adapter.sendTurn({ threadId: "t-usage-room", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toBe("Internal error");
    expect(err.usageLimit).toBeUndefined();
  });

  it("keeps an added Grok account on its own GROK_HOME, apart from the existing sign-in", async () => {
    const baseHome = join(scratch, "base", ".grok");
    const accountHome = join(scratch, "account");
    mkdirSync(baseHome, { recursive: true });
    mkdirSync(accountHome, { recursive: true });
    const baseAuth = JSON.stringify({ "https://auth.x.ai::1": { key: "k", email: "one@example.test" } });
    writeFileSync(join(baseHome, "auth.json"), baseAuth);
    instance = await GrokAgentDriver.create({
      instanceId: "acct_7d6e234b-8046-4a5a-9354-2cf05f27d775",
      displayName: "Grok",
      environment: { GROK_HOME: baseHome, GROK_AUTH_PATH: join(baseHome, "auth.json") },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
      account: { id: "acct_7d6e234b-8046-4a5a-9354-2cf05f27d775", of: "grok", home: accountHome, generation: 1 },
    });
    expect(instance.account?.home).toBe(accountHome);
    expect(instance.loginConfig!().env).toMatchObject({ GROK_HOME: accountHome });
    expect(instance.loginConfig!().env.GROK_AUTH_PATH).toBeUndefined();
    expect(await instance.snapshot()).toMatchObject({ authenticated: false, accountAuthenticated: false, accountIdentity: undefined });
    await expect(instance.adapter.sendTurn({ threadId: "t-account", text: "go" })).rejects.toThrow("Sign in to this Grok account");
    writeFileSync(join(accountHome, "auth.json"), JSON.stringify({ "https://auth.x.ai::1": { key: "k", email: "Two@example.test" } }));
    expect(await instance.snapshot()).toMatchObject({ authenticated: true, account: "Two@example.test", accountAuthenticated: true,
      accountIdentity: createHash("sha256").update("two@example.test").digest("hex") });
    expect(readFileSync(join(baseHome, "auth.json"), "utf8")).toBe(baseAuth);
  });

  it("grok fails closed when the CLI advertises no cached_token (needs login)", async () => {
    await create(GrokAgentDriver, "no-auth");
    await instance.adapter.sendTurn({ threadId: "t-auth", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toMatch(/not signed in/);
  });

  it("grok local inject does not require grok.com login", async () => {
    process.env.FAKE_ACP_MODE = "no-auth";
    mkdirSync(join(scratch, ".grok"), { recursive: true });
    instance = await GrokAgentDriver.create({
      instanceId: "acp-test",
      displayName: "ACP Test",
      environment: { HOME: scratch, GROK_HOME: join(scratch, ".grok") },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({
      threadId: "t-local-auth",
      text: "go",
      model: "omlx::MiniMax-M3-4bit",
    });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("proceeds through a missing auth method (lenient login)", async () => {
    await create(LenientDriver, "no-auth");
    await instance.adapter.sendTurn({ threadId: "t-lenient", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
    expect(recorder.events.some((e) => e.provider === "lenientTest")).toBe(true);
  });

  it("releases the chat when the launcher throws before returning a child", async () => {
    await create();
    await expectFailedLaunch(instance.adapter, recorder);
  });

  it("rejects a second turn while one is in flight", async () => {
    await create(GrokAgentDriver, "hang");
    await instance.adapter.sendTurn({ threadId: "t-busy", text: "one" });
    await recorder.until((e) => e.type === "session.started");
    await expect(instance.adapter.sendTurn({ threadId: "t-busy", text: "two" })).rejects.toThrow(/already running/);
    await instance.adapter.interruptTurn("t-busy");
    await recorder.until((e) => e.type === "turn.completed");
  });

  it("rejects a second turn that arrives before the first spawns", async () => {
    await create(LenientDriver);
    const first = instance.adapter.sendTurn({ threadId: "t-race", text: "one" });
    await expect(instance.adapter.sendTurn({ threadId: "t-race", text: "two" })).rejects.toThrow(/already running/);
    await first;
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("Stop settles a hung turn as interrupted", async () => {
    await create(GrokAgentDriver, "hang");
    await instance.adapter.sendTurn({ threadId: "t-int", text: "go" });
    await recorder.until((e) => e.type === "session.started");
    await instance.adapter.interruptTurn("t-int");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ type: "turn.completed", ok: false, stopReason: "interrupted" });
  });

  it("settles a Stop before the session exists as interrupted with no error chip", async () => {
    await create(GrokAgentDriver, "initialize-hang");
    await instance.adapter.sendTurn({ threadId: "t-stop-startup", text: "go" });
    await recorder.until((e) => e.type === "turn.started");
    await instance.adapter.interruptTurn("t-stop-startup");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toHaveLength(0);
  });

  it("a cancel nobody asked for becomes a plain error, not a quiet Stop", async () => {
    await create(GrokAgentDriver, "self-cancel");
    await instance.adapter.sendTurn({ threadId: "t-self-cancel", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "agent_cancelled" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ message: "Grok stopped this reply on its own" });
  });

  it("a prompt a Grok hook denied fails naming the hook and its reason, on every resend", async () => {
    await create(GrokAgentDriver, "hook-denied");
    for (const text of ["hi", "hi again"]) {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-hook", text });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: false, stopReason: "hook_denied" });
      expect(recorder.events.find((e) => e.type === "runtime.error" && e.turnId === turnId)).toMatchObject({
        message: expect.stringMatching(/^Grok hook failed \(재판기록_대화기록\): (?=.{200}$)~\\scoop\\apps\\python\\current\\python\.exe: can't open file 'G:\\내 드라이브\\대화기록_게이트\.py': \[Errno 2\] No such file or directory x+…$/),
      });
    }
  });

  it("an unknown cancel category stays a plain error and names the category", async () => {
    await create(GrokAgentDriver, "cancel-category");
    await instance.adapter.sendTurn({ threadId: "t-category", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "agent_cancelled" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ message: "Grok stopped this reply on its own (QuotaGuard)" });
  });

  it("a Stop stays a quiet Stop whatever category the cancel carries", async () => {
    await create(GrokAgentDriver, "stop-replies");
    await instance.adapter.sendTurn({ threadId: "t-stop-category", text: "go" });
    await recorder.until((e) => e.type === "session.started");
    await instance.adapter.interruptTurn("t-stop-category");
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false, stopReason: "interrupted" });
    expect(recorder.events.filter((e) => e.type === "runtime.error")).toHaveLength(0);
  });

  it.each([
    ["ends at the first no_reply_needed result as a clean finish", [], 1],
    ["runs on past no_reply_needed when the user typed into the turn", [{ id: "m1", role: "user", kind: "text", text: "wake", at: Number.MAX_SAFE_INTEGER }], 2],
  ] as const)("%s", async (_name, typed, calls) => {
    await create(GrokAgentDriver, "quiet-loop");
    instance.adapter.onEvent(createQuietEnd(() => typed as unknown as Message[], () => instance.adapter));
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-quiet-end", text: "wake" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((e) => e.type === "item.started" && e.title === "no_reply_needed")).toHaveLength(calls);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    if (calls === 1) {
      const next = await instance.adapter.sendTurn({ threadId: "t-quiet-end", text: "hello" });
      await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).resolves.toMatchObject({ ok: true, stopReason: null });
    }
  });

  it("unwraps Grok use_tool only for agents tools and resolves catalog tools inside it", async () => {
    await create(GrokAgentDriver, "use-tool-unwrap");
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-use-tool", text: "go" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const titles = recorder.events
      .filter((e): e is Extract<RuntimeEvent, { type: "item.started" }> => e.type === "item.started" && e.itemType === "tool")
      .map((e) => e.title);
    expect(titles).toEqual([
      "agents__no_reply_needed",
      "agents__update_task_state",
      "agents__generate_image",
      "agents__call_wink_tool",
      "use_tool",
      "use_tool",
    ]);
  });

  it("ends a woken Grok turn cleanly when no_reply_needed is wrapped in use_tool and mutes stray text", async () => {
    await create(GrokAgentDriver, "quiet-use-tool");
    const quietTurnText = createQuietTurns(() => []);
    const quietEnd = createQuietEnd(() => [], () => instance.adapter);
    const visible: RuntimeEvent[] = [];
    instance.adapter.onEvent((event) => {
      if (quietTurnText(event)) return;
      quietEnd(event);
      visible.push(event);
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-quiet-use-tool", text: "wake" });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((e) => e.type === "item.started" && e.title === "agents__no_reply_needed")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    expect(visible.filter((e) => e.type === "content.delta" || (e.type === "item.completed" && e.itemType === "assistant_text"))).toEqual([]);
    const next = await instance.adapter.sendTurn({ threadId: "t-quiet-use-tool", text: "hello" });
    await expect(recorder.until((e) => e.type === "turn.completed" && e.turnId === next.turnId)).resolves.toMatchObject({ ok: true, stopReason: null });
  });

  it.each(["_x.ai/session_notification", "_x.ai/session/update"] as const)(
    "settles a user-typed Grok turn quietly when empty_response retries follow no_reply_needed (%s)",
    async (method) => {
      process.env.FAKE_ACP_RETRY_METHOD = method;
      await create(GrokAgentDriver, "quiet-empty-retry");
      const typed = [{ id: "m1", role: "user", kind: "text", text: "run silently", at: Number.MAX_SAFE_INTEGER }] as unknown as Message[];
      instance.adapter.onEvent(createQuietEnd(() => typed, () => instance.adapter));
      const { turnId } = await instance.adapter.sendTurn({ threadId: `t-empty-${method}`, text: "quiet" });
      const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
      expect(done).toMatchObject({ ok: true, stopReason: null });
      expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
      expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toEqual([]);
    },
  );

  it.each([
    ["no quiet tool called", "plain"],
    ["a later tool ran after no_reply_needed", "quiet then-tool"],
    ["assistant text followed no_reply_needed", "quiet then-text"],
    ["the retry is not empty_response", "quiet rate-limit"],
  ] as const)("does not cancel Grok retry_state as a quiet end when %s", async (_label, prompt) => {
    await create(GrokAgentDriver, "quiet-empty-retry");
    const { turnId } = await instance.adapter.sendTurn({ threadId: `t-retry-keep-${prompt}`, text: prompt });
    const done = await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(done).toMatchObject({ ok: true, stopReason: null });
    expect(recorder.events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text")).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("recovered") }),
    );
  });

  it("sets GROK_FOLLOW_UP_BEHAVIOR=steer in Grok child env", async () => {
    const env = acpChildEnv(grokSupport, { cli: "grok", fullAuto: false }, { PATH: "/bin", GROK_FOLLOW_UP_BEHAVIOR: "queue" });
    expect(env.GROK_FOLLOW_UP_BEHAVIOR).toBe("steer");
    await create(GrokAgentDriver);
    const dump = join(scratch, "grok-env.json");
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-grok-env", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(dump, "utf8")).env.GROK_FOLLOW_UP_BEHAVIOR).toBe("steer");
  });

  it("an exit before result becomes runtime.error + failed turn", async () => {
    await create(GrokAgentDriver, "exit-early");
    await instance.adapter.sendTurn({ threadId: "t-crash", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(true);
  });

  it("preserves ACP error codes for provider setup classification", async () => {
    await create(ClassifiedErrorDriver, "auth-required");
    await instance.adapter.sendTurn({ threadId: "t-auth-required", text: "go" });
    const done = await recorder.until((e) => e.type === "turn.completed");

    expect(done).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ setup: true });
  });

  it("selectModel confirms the requested model before prompting", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({ threadId: "t-model", text: "go", model: "m-two" });

    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ model: "m-two" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("a model the session does not advertise fails the turn instead of running another", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({ threadId: "t-bad-model", text: "go", model: "m-nope" });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toMatch(/model not found/);
    // nothing was generated: the prompt is never sent
    expect(recorder.events.some((e) => e.type === "content.delta")).toBe(false);
  });

  // The unadvertised-model test above rides the fake's -32602, so it settles in
  // `request()` and never reaches the guard. This one is the silent case the
  // guard was written for: the agent acknowledges the switch and keeps its old
  // model, which no error surfaces.
  it("a model switch acknowledged but not applied fails the turn", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    process.env.FAKE_ACP_MODEL_STICKS = "1";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({ threadId: "t-stuck-model", text: "go", model: "m-two" });

    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: false });
    const err = recorder.events.find((e) => e.type === "runtime.error")!;
    expect(err.message).toMatch(/did not switch to m-two \(still m-one\)/);
    // the whole point: no paid turn is spent on the wrong model
    expect(recorder.events.some((e) => e.type === "content.delta")).toBe(false);
  });

  it("selects the model on a resumed session too, not just a new one", async () => {
    process.env.FAKE_ACP_MODELS = "m-one,m-two";
    await create(SelectModelDriver);
    await instance.adapter.sendTurn({
      threadId: "t-resume-model",
      text: "go",
      model: "m-two",
      // deliberately NOT "fake-acp-session", the id session/new returns: with
      // that cursor a session/load that threw and fell back to session/new
      // would emit the same sessionId and this test could not fail
      resumeCursor: "resumed-thread-1",
    });

    // session/load feeds the same sessionResult as session/new, so the model
    // hook must fire on a resumed thread as well
    const started = await recorder.until((e) => e.type === "session.started");
    expect(started).toMatchObject({ sessionId: "resumed-thread-1", model: "m-two" });
    const done = await recorder.until((e) => e.type === "turn.completed");
    expect(done).toMatchObject({ ok: true });
  });

  it("uses portable context when a remembered session cannot load", async () => {
    const dump = join(scratch, "resume-fallback.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create(GrokAgentDriver, "load-fails");
    await instance.adapter.sendTurn({
      threadId: "t-resume-fallback",
      text: "continue",
      resumeCursor: "missing-session",
      resumeFallback: { text: "durable task record and recent work\n\ncontinue" },
    });

    const started = await recorder.until((event) => event.type === "session.started");
    expect(started).toMatchObject({ sessionId: "fake-acp-session" });
    await recorder.until((event) => event.type === "turn.completed");
    const prompt = JSON.parse(readFileSync(dump, "utf8")).prompt;
    expect(prompt).toEqual([{ type: "text", text: "durable task record and recent work\n\ncontinue" }]);
  });

  it("transformEnv sees the instance config", async () => {
    const dump = join(scratch, "policy.json");
    process.env.FAKE_ACP_DUMP = dump;
    instance = await EnvPolicyDriver.create({
      instanceId: "policy-test",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ threadId: "t-policy", text: "go" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(dump, "utf8")).env.TEST_POLICY).toBe("auto");
  });

  it("forwards Grok's weekly billing as account.rate-limits.updated", async () => {
    const end = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    process.env.FAKE_ACP_BILLING_END = end;
    await create(GrokAgentDriver);
    expect(instance.adapter.capabilities.rateLimits).toBe(true);
    await instance.adapter.sendTurn({ threadId: "t-billing", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    await recorder.until((e) => e.type === "account.rate-limits.updated");
    expect(recorder.events.filter((e) => e.type === "account.rate-limits.updated")).toMatchObject([
      { windows: [{ id: "seven_day", usedPercent: 42, resetsAt: Date.parse(end), windowMinutes: 10_080 }] },
    ]);
  });

  it("filters foreign credentials from the billing child", async () => {
    const dump = join(scratch, "billing-env.json");
    await readGrokBillingRpc(FAKE_CLI, {
      ...process.env,
      FAKE_ACP_DUMP: dump,
      OPENAI_API_KEY: "foreign-secret",
      XAI_API_KEY: "api-secret",
      AWS_SECRET_ACCESS_KEY: "workspace-secret",
    });
    const { env } = JSON.parse(readFileSync(dump, "utf8"));
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.XAI_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it("requires cached-token auth before billing", async () => {
    const dump = join(scratch, "signed-out.json");
    await expect(readGrokBillingRpc(FAKE_CLI, {
      ...process.env,
      FAKE_ACP_MODE: "no-auth",
      FAKE_ACP_RPC_DUMP: dump,
    })).rejects.toThrow("signin");
    expect(JSON.parse(readFileSync(dump, "utf8"))).toEqual(["initialize"]);
  });

  it("keeps early billing CLI exits as refresh failures", async () => {
    await expect(readGrokBillingRpc(FAKE_CLI, {
      ...process.env,
      FAKE_ACP_MODE: "exit-early",
    })).rejects.toThrow("refresh");
  });

  it.each(["happy", "billing-fail", "billing-hang"])("resolves %s billing before completing the turn", async (mode) => {
    const dump = join(scratch, "billing-order.json");
    instance = await GrokAgentDriver.create({
      instanceId: "billing-order",
      displayName: "Billing",
      environment: { FAKE_ACP_MODE: mode, FAKE_ACP_RPC_DUMP: dump },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-billing-order", text: "hi" });
    await expect.poll(() => JSON.parse(readFileSync(dump, "utf8"))).toContain("_x.ai/billing");
    if (mode === "billing-hang") {
      expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
      await instance.adapter.interruptTurn("t-billing-order");
    }
    expect(await recorder.until((e) => e.type === "turn.completed", 2_000)).toMatchObject(mode === "billing-hang" ? { ok: false, stopReason: "interrupted" } : { ok: true });
    const methods: string[] = JSON.parse(readFileSync(dump, "utf8"));
    expect(methods.indexOf("_x.ai/billing")).toBeGreaterThan(methods.indexOf("session/prompt.result"));
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
    if (mode === "happy") {
      await recorder.until((e) => e.type === "account.rate-limits.updated");
      const types = recorder.events.map((e) => e.type);
      expect(types.indexOf("account.rate-limits.updated")).toBeLessThan(types.indexOf("turn.completed"));
    }
  });

  it("rejects the unsupported billing method spelling", async () => {
    const dump = join(scratch, "unsupported-billing.json");
    process.env.FAKE_ACP_RPC_DUMP = dump;
    await create(createAcpDriver({ ...SELECT_MODEL_SUPPORT, billingMethod: "x.ai/billing" }));
    await instance.adapter.sendTurn({ threadId: "t-unsupported-billing", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    await expect.poll(() => JSON.parse(readFileSync(dump, "utf8"))).toContain("x.ai/billing.error");
    expect(recorder.events.some((e) => e.type === "account.rate-limits.updated")).toBe(false);
  });

  it("does not advertise rate limits on other ACP engines", async () => {
    await create(LenientDriver);
    expect(instance.adapter.capabilities.rateLimits).not.toBe(true);
  });

  it("declares effort levels for Grok only", async () => {
    await create(GrokAgentDriver);
    // Declared list is the union incl. xhigh (grok.ts); per-model gating in shared/model-effort.ts.
    expect(instance.adapter.capabilities.effortLevels).toEqual(["low", "medium", "high", "xhigh"]);

    await create(LenientDriver);
    expect(instance.adapter.capabilities.effortLevels).toBeUndefined();
  });

  it("passes effort to Grok, and omits the flag when unset", async () => {
    const withEffort = join(scratch, "grok-effort.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = withEffort;
    await instance.adapter.sendTurn({ threadId: "t-effort", text: "hi", effort: "high" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(withEffort, "utf8"));
    expect(seen.argv).toContain("--reasoning-effort");
    expect(seen.argv[seen.argv.indexOf("--reasoning-effort") + 1]).toBe("high");

    const without = join(scratch, "grok-no-effort.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = without;
    await instance.adapter.sendTurn({ threadId: "t-no-effort", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(JSON.parse(readFileSync(without, "utf8")).argv).not.toContain("--reasoning-effort");
  });

  it("declares Max for Muse and disables implicit Contributor", async () => {
    process.env.META_API_KEY = "meta-key";
    await create(MuseAgentDriver);
    expect(instance.adapter.capabilities.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);

    for (const [index, model] of ["muse-spark-1.3", "muse-spark-1.3-contributor"].entries()) {
      const dump = join(scratch, `muse-max-${index}.json`);
      await create(MuseAgentDriver);
      process.env.FAKE_ACP_DUMP = dump;
      await instance.adapter.sendTurn({ threadId: "t-muse-max", text: "hi", model, effort: "max" });
      await recorder.until((e) => e.type === "turn.completed");
      expect(JSON.parse(readFileSync(dump, "utf8")).argv).toEqual(["serve", "--contributor-mode", "off"]);
    }
    const keptDump = join(scratch, "muse-xhigh.json");
    await create(MuseAgentDriver);
    process.env.FAKE_ACP_DUMP = keptDump;
    await instance.adapter.sendTurn({ threadId: "t-muse-xhigh", text: "hi", model: "muse-spark-1.3", effort: "xhigh" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(JSON.parse(readFileSync(keptDump, "utf8")).argv).toEqual(["serve", "--contributor-mode", "off"]);
  });

  it("puts Grok -m after agent so ACP stdio binds the local slug", async () => {
    const dump = join(scratch, "grok-argv-order.json");
    await create(GrokAgentDriver);
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: "t-argv", text: "hi", model: "grok-4.5", effort: "high", approval: "ask" });
    await recorder.until((e) => e.type === "turn.completed");

    const argv = JSON.parse(readFileSync(dump, "utf8")).argv as string[];
    const agent = argv.indexOf("agent");
    const modelFlag = argv.indexOf("-m");
    const stdio = argv.indexOf("stdio");
    expect(agent).toBeGreaterThan(-1);
    expect(modelFlag).toBeGreaterThan(agent);
    expect(stdio).toBeGreaterThan(modelFlag);
    expect(argv[modelFlag + 1]).toBe("grok-4.5");
    expect(argv.indexOf("--reasoning-effort")).toBeGreaterThan(agent);
    expect(argv.indexOf("--permission-mode")).toBeGreaterThan(-1);
    expect(argv.indexOf("--permission-mode")).toBeLessThan(agent);
  });

  it.each([
    [false, "auto", undefined],
    [false, undefined, undefined],
    [false, "ask", "default"],
    [true, "auto", "bypassPermissions"],
  ] as const)("sends Grok a permission mode only when Wink picked one (fullAuto %s, %s)", async (fullAuto, approval, mode) => {
    const dump = join(scratch, `grok-mode-${fullAuto}-${approval}.json`);
    await create(GrokAgentDriver, undefined, fullAuto);
    process.env.FAKE_ACP_DUMP = dump;
    await instance.adapter.sendTurn({ threadId: `t-mode-${fullAuto}-${approval}`, text: "hi", approval });
    await recorder.until((e) => e.type === "turn.completed");
    const { argv } = JSON.parse(readFileSync(dump, "utf8"));
    expect(argv.includes("--permission-mode") ? argv[argv.indexOf("--permission-mode") + 1] : undefined).toBe(mode);
  });

  it("offers the approval chip unless fullAuto means nothing ever asks", async () => {
    await create(GrokAgentDriver);
    expect(instance.adapter.capabilities.askApproval).toBe(true);
    const fullAuto = await GrokAgentDriver.create({
      instanceId: "grok-full-auto-chip",
      displayName: "Grok",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    expect(fullAuto.adapter.capabilities.askApproval).toBe(false);
    await fullAuto.dispose();
  });

  it("offers the approval chip on a lenient engine unless fullAuto means nothing ever asks", async () => {
    await create(LenientDriver);
    expect(instance.adapter.capabilities.askApproval).toBe(true);
    const fullAuto = await LenientDriver.create({
      instanceId: "lenient-full-auto-chip",
      displayName: "Lenient",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    expect(fullAuto.adapter.capabilities.askApproval).toBe(false);
    await fullAuto.dispose();
  });
});

describe("ACP system text once per session (fake CLI)", () => {
  // Cold turns only (session/new or session/load); warm reuse has its own suite.
  const ColdGrok = createAcpDriver({ ...grokSupport, warmSessionIdentity: undefined, isAuthenticated: () => true });
  const persona = "You are Testy.";
  const instances: ProviderInstance[] = [];
  const recorders: EventRecorder[] = [];
  let scratch: string;
  let dumps = 0;

  const start = async (driver = ColdGrok) => {
    const instance = await driver.create({
      instanceId: "acp-system",
      displayName: "ACP System",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    instances.push(instance);
    const recorder = recordEvents(instance.adapter);
    recorders.push(recorder);
    return { instance, recorder };
  };

  /** One turn; returns the session/prompt text the agent received. */
  const prompted = async (
    { instance, recorder }: { instance: ProviderInstance; recorder: EventRecorder },
    input: Parameters<ProviderInstance["adapter"]["sendTurn"]>[0],
  ) => {
    const dump = join(scratch, `prompt-${dumps++}.json`);
    process.env.FAKE_ACP_DUMP = dump;
    const { turnId } = await instance.adapter.sendTurn(input);
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
    return JSON.parse(readFileSync(dump, "utf8")).prompt[0].text as string;
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-system-"));
  });

  afterEach(async () => {
    for (const recorder of recorders.splice(0)) recorder.stop();
    for (const instance of instances.splice(0)) await instance.dispose();
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_COMPACT;
    await removeTempDir(scratch);
  });

  it("sends it on a new session and not again to the resumed session", async () => {
    const grok = await start();
    expect(await prompted(grok, { threadId: "t-once", text: "one", system: persona })).toBe(`${persona}\n\none`);
    expect(await prompted(grok, { threadId: "t-once", text: "two", system: persona, resumeCursor: "fake-acp-session" })).toBe("two");
  });

  it("re-sends a changed system once", async () => {
    const grok = await start();
    await prompted(grok, { threadId: "t-changed", text: "one", system: persona });
    const changed = `${persona} Memory: likes tea.`;
    expect(await prompted(grok, { threadId: "t-changed", text: "two", system: changed, resumeCursor: "fake-acp-session" })).toBe(`${changed}\n\ntwo`);
    expect(await prompted(grok, { threadId: "t-changed", text: "three", system: changed, resumeCursor: "fake-acp-session" })).toBe("three");
  });

  it("sends it with the fallback when the remembered session cannot load", async () => {
    const grok = await start();
    await prompted(grok, { threadId: "t-fallback", text: "one", system: persona });
    expect(await prompted(grok, { threadId: "t-fallback", text: "two", system: persona, resumeCursor: "fake-acp-session" })).toBe("two");
    // session/new answers the same id again, so only the failed load can tell
    process.env.FAKE_ACP_MODE = "load-fails";
    const text = await prompted(grok, {
      threadId: "t-fallback",
      text: "three",
      system: persona,
      resumeCursor: "fake-acp-session",
      resumeFallback: { text: "durable summary\n\nthree", freshSystem: () => "current notes" },
    });
    expect(text).toBe("current notes\n\ndurable summary\n\nthree");
  });

  it("re-sends on the turn after Grok compacted its context", async () => {
    const grok = await start();
    await prompted(grok, { threadId: "t-compact", text: "one", system: persona });
    process.env.FAKE_ACP_COMPACT = "1";
    expect(await prompted(grok, { threadId: "t-compact", text: "two", system: persona, resumeCursor: "fake-acp-session" })).toBe("two");
    delete process.env.FAKE_ACP_COMPACT;
    expect(await prompted(grok, { threadId: "t-compact", text: "three", system: persona, resumeCursor: "fake-acp-session" })).toBe(`${persona}\n\nthree`);
    expect(await prompted(grok, { threadId: "t-compact", text: "four", system: persona, resumeCursor: "fake-acp-session" })).toBe("four");
  });

  it("a restarted driver sends the whole changed system once after loading the same cursor", async () => {
    const original = "Keep the earlier decisions. ".repeat(40) + "\n- Shipping choice (11-01): send the blue crate.";
    await prompted(await start(), { threadId: "t-restart-changed", text: "one", system: original });
    const next = original + "\n- Label choice (11-02): printed labels.";
    const restarted = await start();
    expect(await prompted(restarted, { threadId: "t-restart-changed", text: "two", system: next, resumeCursor: "fake-acp-session" })).toBe(next + "\n\ntwo");
    expect(await prompted(restarted, { threadId: "t-restart-changed", text: "three", system: next, resumeCursor: "fake-acp-session" })).toBe("three");
  });

  it("does not re-send it after a restart into a session that holds it", async () => {
    await prompted(await start(), { threadId: "t-restart", text: "one", system: persona });
    const restarted = await start();
    expect(await prompted(restarted, { threadId: "t-restart", text: "two", system: persona, resumeCursor: "fake-acp-session" })).toBe("two");
    const changed = `${persona} Memory: likes tea.`;
    expect(await prompted(await start(), { threadId: "t-restart", text: "three", system: changed, resumeCursor: "fake-acp-session" })).toBe(`${changed}\n\nthree`);
  });

  it("keeps it on every turn for an engine that never reports compaction", async () => {
    const blind = await start(createAcpDriver({ ...grokSupport, warmSessionIdentity: undefined, isAuthenticated: () => true, compacted: undefined }));
    await prompted(blind, { threadId: "t-blind", text: "one", system: persona });
    expect(await prompted(blind, { threadId: "t-blind", text: "two", system: persona, resumeCursor: "fake-acp-session" })).toBe(`${persona}\n\ntwo`);
  });

});

describe("ACP create-time CLI probe prefetch", () => {
  let instance: ProviderInstance;
  let scratch: string;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-prefetch-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_VERSION_COUNT_FILE;
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("opted-in prewarm caches --version for the first sendTurn", async () => {
    const countFile = join(scratch, "version-count.txt");
    writeFileSync(countFile, "0");
    process.env.FAKE_ACP_VERSION_COUNT_FILE = countFile;
    process.env.FAKE_ACP_MODE = "happy";

    instance = await GrokAgentDriver.create({
      instanceId: "acp-prefetch",
      displayName: "ACP Prefetch",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, prewarm: true },
    });

    await expect.poll(() => Number(readFileSync(countFile, "utf8"))).toBeGreaterThanOrEqual(1);
    const afterCreate = Number(readFileSync(countFile, "utf8"));
    expect(afterCreate).toBeGreaterThanOrEqual(1);

    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-prefetch", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    recorder.stop();

    const afterTurn = Number(readFileSync(countFile, "utf8"));
    expect(afterTurn).toBe(afterCreate);
  });
});

describe("ACP create-time handshake prewarm", () => {
  let instance: ProviderInstance;
  let scratch: string;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-hs-prewarm-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_RPC_DUMP;
    await instance?.dispose();
    vi.restoreAllMocks();
    await removeTempDir(scratch);
  });

  it("does not spawn CLIs when the registry loads instances without prewarm opt-in", async () => {
    const spawn = vi.spyOn(procs, "spawnCli");
    const exec = vi.spyOn(procs, "execCli");
    const registry = new ProviderRegistry([GrokAgentDriver, LenientDriver], { warmPool: createWarmPool() });
    try {
      await registry.load({
        grok: { driver: GrokAgentDriver.driverKind, config: { cli: FAKE_CLI } },
        lenient: { driver: LenientDriver.driverKind, config: { cli: FAKE_CLI } },
        disabled: { driver: GrokAgentDriver.driverKind, enabled: false, config: { cli: FAKE_CLI, prewarm: true } },
      });
      expect(registry.instances()).toHaveLength(3);
      expect([exec.mock.calls.length, spawn.mock.calls.length]).toEqual([0, 0]);
    } finally {
      await registry.disposeAll();
    }
  });

  it("reuses an opted-in background handshake on the first turn", async () => {
    const rpcDump = join(scratch, "rpc.json");
    writeFileSync(rpcDump, "[]");
    process.env.FAKE_ACP_RPC_DUMP = rpcDump;
    process.env.FAKE_ACP_MODE = "happy";

    instance = await GrokAgentDriver.create({
      instanceId: "acp-hs-prewarm",
      displayName: "ACP Handshake Prewarm",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch, prewarm: true },
    });

    await expect.poll(() => JSON.parse(readFileSync(rpcDump, "utf8"))).toContain("authenticate");
    const afterCreate = JSON.parse(readFileSync(rpcDump, "utf8")) as string[];
    expect(afterCreate).toContain("initialize");
    expect(afterCreate.filter((m) => m === "initialize")).toHaveLength(1);
    expect(afterCreate).not.toContain("session/new");

    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-hs-prewarm", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    recorder.stop();

    let afterTurn: string[] = [];
    await expect.poll(() => (afterTurn = JSON.parse(readFileSync(rpcDump, "utf8")))).toContain("session/prompt");
    expect(afterTurn.filter((m) => m === "initialize")).toHaveLength(1);
    expect(afterTurn).toContain("session/new");
    expect(afterTurn).toContain("session/prompt");
  });

  it("returns from create while the opted-in handshake is blocked", async () => {
    const rpcDump = join(scratch, "rpc.json");
    writeFileSync(rpcDump, "[]");
    process.env.FAKE_ACP_RPC_DUMP = rpcDump;
    process.env.FAKE_ACP_MODE = "initialize-hang";
    instance = await GrokAgentDriver.create({
      instanceId: "acp-hs-blocked",
      displayName: "ACP Handshake Blocked",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch, prewarm: true },
    });
    await expect.poll(() => JSON.parse(readFileSync(rpcDump, "utf8"))).toEqual(["initialize"]);
  });

  it("does not discard a handshake already borrowed by a concurrent turn", async () => {
    const spawn = vi.spyOn(procs, "spawnCli");
    const rpcDump = join(scratch, "rpc.json");
    writeFileSync(rpcDump, "[]");
    process.env.FAKE_ACP_RPC_DUMP = rpcDump;
    const otherCwd = join(scratch, "other");
    mkdirSync(otherCwd);
    instance = await GrokAgentDriver.create({
      instanceId: "acp-hs-concurrent",
      displayName: "ACP Handshake Concurrent",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch, prewarm: true },
    });
    await expect.poll(() => JSON.parse(readFileSync(rpcDump, "utf8")), { timeout: 5000 }).toContain("authenticate");
    await instance.prepare!();
    const recorder = recordEvents(instance.adapter);
    const turns = await Promise.all([
      instance.adapter.sendTurn({ threadId: "t-hs-first", text: "one" }),
      instance.adapter.sendTurn({ threadId: "t-hs-second", text: "two", cwd: otherCwd }),
    ]);
    for (const turn of turns) {
      await recorder.until((e) => e.type === "turn.completed" && e.turnId === turn.turnId);
      expect(recorder.events.find((e) => e.type === "turn.completed" && e.turnId === turn.turnId)).toMatchObject({ ok: true });
    }
    recorder.stop();
    expect(spawn.mock.calls.length).toBe(2);
  });

  it("expires an unclaimed prewarm child and cold-spawns the next turn", async () => {
    const spawn = vi.spyOn(procs, "spawnCli");
    const Driver = createAcpDriver({ ...grokSupport, warmPool: acceleratedWarmPool(500) });
    instance = await Driver.create({
      instanceId: "acp-hs-idle",
      displayName: "ACP Handshake Idle",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch, prewarm: true },
    });
    await expect.poll(() => spawn.mock.results.length).toBe(1);
    const child = spawn.mock.results[0].value;
    // The idle timer starts at spawn and the kill is an async taskkill on
    // Windows, so a fixed poll window races both; wait for the exit itself.
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => child.once("exit", resolve));
    }
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);

    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t-hs-expired", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    recorder.stop();
    expect(spawn.mock.calls.length).toBe(2);
  });

  it("clears the prewarm timer when a turn borrows the child", async () => {
    const spawn = vi.spyOn(procs, "spawnCli");
    const rpcDump = join(scratch, "rpc.json");
    writeFileSync(rpcDump, "[]");
    process.env.FAKE_ACP_RPC_DUMP = rpcDump;
    process.env.FAKE_ACP_MODE = "hang";
    const Driver = createAcpDriver({ ...grokSupport, warmPool: acceleratedWarmPool(500) });
    instance = await Driver.create({
      instanceId: "acp-hs-borrowed",
      displayName: "ACP Handshake Borrowed",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch, prewarm: true },
    });
    await instance.prepare!();
    expect(JSON.parse(readFileSync(rpcDump, "utf8"))).toContain("authenticate");
    await instance.adapter.sendTurn({ threadId: "t-hs-borrowed", text: "hi" });
    await expect.poll(() => JSON.parse(readFileSync(rpcDump, "utf8"))).toContain("session/prompt");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(spawn.mock.calls.length).toBe(1);
    const child = spawn.mock.results[0].value;
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(child.killed).toBe(false);
  });

  it("prepare() prewarms one CLI after a cold create without config.prewarm", async () => {
    const spawn = vi.spyOn(procs, "spawnCli");
    const exec = vi.spyOn(procs, "execCli");
    const rpcDump = join(scratch, "rpc-prepare.json");
    writeFileSync(rpcDump, "[]");
    process.env.FAKE_ACP_RPC_DUMP = rpcDump;
    process.env.FAKE_ACP_MODE = "happy";

    instance = await GrokAgentDriver.create({
      instanceId: "acp-hs-prepare",
      displayName: "ACP Handshake Prepare",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch },
    });

    expect([exec.mock.calls.length, spawn.mock.calls.length]).toEqual([0, 0]);
    expect(instance.prepare).toBeTypeOf("function");
    await instance.prepare!();
    await expect.poll(() => JSON.parse(readFileSync(rpcDump, "utf8"))).toContain("initialize");
    expect(spawn.mock.calls.length).toBe(1);
    expect(JSON.parse(readFileSync(rpcDump, "utf8"))).not.toContain("session/new");
  });

  it.each(["happy", "initialize-hang"])("deduplicates 8 concurrent prepares and disposes every child (%s)", async (mode) => {
    const spawn = vi.spyOn(procs, "spawnCli");
    process.env.FAKE_ACP_MODE = mode;
    instance = await GrokAgentDriver.create({
      instanceId: "acp-hs-prepare-concurrent",
      displayName: "ACP Handshake Concurrent",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch },
    });
    let settled = 0;
    const prepares = Array.from({ length: 8 }, () => instance.prepare!().finally(() => settled++));
    try {
      await expect.poll(() => spawn.mock.results.length).toBeGreaterThan(0);
      if (mode === "happy") await Promise.all(prepares);
      await instance.dispose();
      expect(settled).toBe(8);
      await expect.poll(() => spawn.mock.results.filter(({ value }) => value.exitCode === null && value.signalCode === null)).toHaveLength(0);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      for (const { value } of spawn.mock.results) procs.killCliTree(value);
      await Promise.all(prepares);
    }
  });

  it("awaits pending authentication on dispose without spawning", async () => {
    let release!: (authenticated: boolean) => void;
    const authenticated = new Promise<boolean>((resolve) => { release = resolve; });
    const auth = vi.fn(() => authenticated);
    const spawn = vi.spyOn(procs, "spawnCli");
    const Driver = createAcpDriver({ ...grokSupport, requireAuthenticationBeforeSpawn: true, isAuthenticated: auth });
    instance = await Driver.create({
      instanceId: "acp-hs-prepare-auth",
      displayName: "ACP Handshake Auth",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch },
    });
    const prepares = Array.from({ length: 8 }, () => instance.prepare!());
    await expect.poll(() => auth.mock.calls.length).toBeGreaterThan(0);
    let disposed = false;
    const disposing = instance.dispose().then(() => { disposed = true; });
    try {
      await Promise.resolve();
      expect(disposed).toBe(false);
      expect(auth).toHaveBeenCalledTimes(1);
    } finally {
      release(true);
      await Promise.all([...prepares, disposing]);
    }
    expect(spawn).not.toHaveBeenCalled();
  });

  it("prepare() warms again after the idle child expires", async () => {
    const spawn = vi.spyOn(procs, "spawnCli");
    const Driver = createAcpDriver({ ...grokSupport, warmPool: acceleratedWarmPool(500) });
    instance = await Driver.create({
      instanceId: "acp-hs-prepare-expired",
      displayName: "ACP Handshake Expired",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch },
    });
    await instance.prepare!();
    const child = spawn.mock.results[0].value;
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 5000 }).toBe(true);
    await instance.prepare!();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("prepare() is a no-op when a handshake child is already warm", async () => {
    const spawn = vi.spyOn(procs, "spawnCli");
    const rpcDump = join(scratch, "rpc-prepare-once.json");
    writeFileSync(rpcDump, "[]");
    process.env.FAKE_ACP_RPC_DUMP = rpcDump;
    process.env.FAKE_ACP_MODE = "happy";

    instance = await GrokAgentDriver.create({
      instanceId: "acp-hs-prepare-once",
      displayName: "ACP Handshake Prepare Once",
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: true, workspace: scratch, prewarm: true },
    });
    await expect.poll(() => JSON.parse(readFileSync(rpcDump, "utf8"))).toContain("initialize");
    const afterCreate = spawn.mock.calls.length;
    await instance.prepare!();
    await instance.prepare!();
    expect(spawn.mock.calls.length).toBe(afterCreate);
  });
});

describe("probeCliVersion", () => {
  const probeFor = (answers: Record<string, string | null>) => {
    const seen: string[] = [];
    const probe = async (target: string) => {
      seen.push(target);
      return answers[target] ?? null;
    };
    return { seen, probe };
  };

  it("keeps the bare CLI when it answers, without consulting the wrapper", async () => {
    const { seen, probe } = probeFor({ muse: "1.2.1" });
    const result = await probeCliVersion("muse", {}, "win32", () => "wsl muse", probe);
    expect(result).toEqual({ cli: "muse", version: "1.2.1" });
    expect(seen).toEqual(["muse"]);
  });

  it("falls back to the WSL wrapper on win32 when only the WSL login exists", async () => {
    const { seen, probe } = probeFor({ muse: null, "wsl muse": "1.2.1" });
    const result = await probeCliVersion("muse", {}, "win32", (cli) => `wsl ${cli}`, probe);
    expect(result).toEqual({ cli: "wsl muse", version: "1.2.1" });
    expect(seen).toEqual(["muse", "wsl muse"]);
  });

  it("reports unavailable when neither the bare CLI nor the wrapper answers", async () => {
    const { probe } = probeFor({ muse: null, "wsl muse": null });
    expect(await probeCliVersion("muse", {}, "win32", (cli) => `wsl ${cli}`, probe)).toBeNull();
  });

  it("reports unavailable when the driver offers no wrapper", async () => {
    const { seen, probe } = probeFor({ muse: null });
    expect(await probeCliVersion("muse", {}, "win32", undefined, probe)).toBeNull();
    expect(seen).toEqual(["muse"]);
  });

  it("never wraps off win32, so a native miss stays a miss", async () => {
    const { seen, probe } = probeFor({ muse: null, "wsl muse": "1.2.1" });
    expect(await probeCliVersion("muse", {}, "linux", (cli) => `wsl ${cli}`, probe)).toBeNull();
    expect(seen).toEqual(["muse"]);
  });

  it("resolves through the async hook after the wrapper misses, probing the winner", async () => {
    const { seen, probe } = probeFor({ "wsl muse": null, "wsl /home/ed/.local/bin/muse": "Muse Code 1.2.1" });
    const calls: string[] = [];
    const result = await probeCliVersion("wsl muse", {}, "win32", () => null, probe, async (cli) => {
      calls.push(cli);
      return "wsl /home/ed/.local/bin/muse";
    });
    expect(result).toEqual({ cli: "wsl /home/ed/.local/bin/muse", version: "Muse Code 1.2.1" });
    expect(calls).toEqual(["wsl muse"]);
    expect(seen).toEqual(["wsl muse", "wsl /home/ed/.local/bin/muse"]);
  });

  it("skips the resolver when the direct or wrapper probe already answered", async () => {
    const direct = probeFor({ muse: "1.2.1" });
    let calls = 0;
    await expect(
      probeCliVersion("muse", {}, "win32", (cli) => `wsl ${cli}`, direct.probe, async () => {
        calls++;
        return "wsl /home/ed/.local/bin/muse";
      }),
    ).resolves.toEqual({ cli: "muse", version: "1.2.1" });
    const wrapped = probeFor({ muse: null, "wsl muse": "1.2.1" });
    await expect(
      probeCliVersion("muse", {}, "win32", (cli) => `wsl ${cli}`, wrapped.probe, async () => {
        calls++;
        return "wsl /home/ed/.local/bin/muse";
      }),
    ).resolves.toEqual({ cli: "wsl muse", version: "1.2.1" });
    expect(calls).toBe(0);
    expect(direct.seen).toEqual(["muse"]);
    expect(wrapped.seen).toEqual(["muse", "wsl muse"]);
  });

  it("reports unavailable when the resolver finds nothing new", async () => {
    const { seen, probe } = probeFor({ "wsl muse": null });
    await expect(probeCliVersion("wsl muse", {}, "win32", () => null, probe, async () => null)).resolves.toBeNull();
    expect(seen).toEqual(["wsl muse"]);
    const echo = probeFor({ "wsl muse": null });
    await expect(probeCliVersion("wsl muse", {}, "win32", () => null, echo.probe, async () => "wsl muse")).resolves.toBeNull();
    expect(echo.seen).toEqual(["wsl muse"]);
  });

  it("never resolves off win32", async () => {
    const { seen, probe } = probeFor({ muse: null });
    let calls = 0;
    await expect(
      probeCliVersion("muse", {}, "linux", undefined, probe, async () => {
        calls++;
        return "wsl /home/ed/.local/bin/muse";
      }),
    ).resolves.toBeNull();
    expect(calls).toBe(0);
    expect(seen).toEqual(["muse"]);
  });
});

describe("ACP snapshot", () => {
  it("a missing binary is unavailable", async () => {
    const instance = await GrokAgentDriver.create({
      instanceId: "grok-missing",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: "definitely-not-a-real-grok-binary", fullAuto: false },
    });
    const snap = await instance.snapshot();
    expect(snap).toMatchObject({ state: "unavailable", cliMissing: true });
    await instance.dispose();
  });

  it("an installed CLI whose --version times out is not answering, not missing", async () => {
    process.env.SLOW_VERSION_DELAY_MS = "20000";
    const instance = await GrokAgentDriver.create({
      instanceId: "grok-slow",
      displayName: undefined,
      environment: { SLOW_VERSION_DELAY_MS: "20000" },
      enabled: true,
      config: { cli: SLOW_CLI, fullAuto: false },
    });
    try {
      const snap = await instance.snapshot();
      expect(snap).toMatchObject({ state: "unavailable", reason: `\`${SLOW_CLI}\` did not answer --version` });
      expect(snap.cliMissing).toBe(false);
    } finally {
      delete process.env.SLOW_VERSION_DELAY_MS;
      await instance.dispose();
    }
  });

  it("grok reports the account of its own GROK_HOME, only while signed in", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-grok-account-"));
    const instance = await GrokAgentDriver.create({
      instanceId: "grok-account",
      displayName: undefined,
      environment: { GROK_HOME: scratch },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      writeFileSync(join(scratch, "auth.json"), JSON.stringify({ a: { email: "grok@example.com" } }));
      expect(await instance.snapshot()).toMatchObject({ authenticated: false, account: undefined });
      writeFileSync(join(scratch, "auth.json"), JSON.stringify({ a: { key: "k", email: "grok@example.com" } }));
      expect(await instance.snapshot()).toMatchObject({ authenticated: true, account: "grok@example.com" });
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("awaits an async isAuthenticated", async () => {
    const instance = await AsyncAuthDriver.create({
      instanceId: "async-auth",
      displayName: undefined,
      environment: {},
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      // without the await this is a Promise: truthy, but not `true`
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
    }
  });
});
