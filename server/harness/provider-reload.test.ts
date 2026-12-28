import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import type { InstanceConfigMap } from "../contracts.ts";
import { createWarmPool, type Lease } from "../drivers/warm-pool.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { EventBus } from "./bus.ts";
import { ProviderReload } from "./provider-reload.ts";
import { ProviderRegistry } from "./registry.ts";

describe("provider settings reload", () => {
  it("keeps each Gemini caller on its own sign-in until its last turn ends", async () => {
    const google = makeFakeDriver({ kind: "antigravityAgent" });
    const registry = new ProviderRegistry([google.driver]);
    const login = { gemini: { driver: "antigravityAgent" } };
    const key = { gemini: { driver: "antigravityAgent", config: { auth: "key" } } };
    await registry.load(key);
    const reload = new ProviderReload(registry, new EventBus(() => {}), key);
    const caller = reload.started("caller", "gemini");
    reload.started("other", "gemini");
    await reload.reload(login);
    const peer = reload.started("peer", "gemini");
    expect(peer).not.toBe(caller);
    expect(reload.current("caller")).toBe(caller);
    reload.settled("caller");
    await reload.reload(key);
    expect(registry.get("gemini")).not.toBe(peer);
    expect(reload.current("peer")).toBe(peer);
    expect(google.disposed).toEqual([]);
    reload.settled("other");
    await reload.reload(key);
    expect(google.disposed).toEqual(["gemini"]);
    await registry.disposeAll();
    expect(google.disposed).toHaveLength(3);
  });

  it("keeps a Claude turn running when Muse settings change", async () => {
    const claude = makeFakeDriver({ kind: "claudeAgent" });
    const muse = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([claude.driver, muse.driver]);
    const initial = {
      claude: { driver: "claudeAgent" },
      muse: { driver: "museAgent" },
    };
    await registry.load(initial);
    const bus = new EventBus(() => {});
    bus.attach(registry.instances());
    const reload = new ProviderReload(registry, bus, initial);
    const runningClaude = registry.get("claude");
    reload.started("claude-thread", "claude");

    await reload.reload({
      ...initial,
      muse: { driver: "museAgent", config: { cli: "muse-preset" } },
    });

    expect(registry.get("claude")).toBe(runningClaude);
    expect(claude.disposed).toEqual([]);
    expect(muse.disposed).toEqual(["muse"]);
    expect((await registry.describe()).find((entry) => entry.instanceId === "muse")?.cli).toBe("muse-preset");
    reload.settled("claude-thread");
  });

  it("applies a changed provider after its running turn settles", async () => {
    const muse = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([muse.driver]);
    const initial = { muse: { driver: "museAgent" } };
    await registry.load(initial);
    const bus = new EventBus(() => {});
    bus.attach(registry.instances());
    const reload = new ProviderReload(registry, bus, initial);
    const runningMuse = registry.get("muse");
    reload.started("muse-thread", "muse");

    await reload.reload({ muse: { driver: "museAgent", config: { cli: "muse-preset" } } });
    let ready = false;
    void reload.wait("muse").then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(registry.get("muse")).toBe(runningMuse);
    expect(muse.disposed).toEqual([]);

    reload.settled("muse-thread");
    await reload.wait("muse");
    expect(registry.get("muse")).not.toBe(runningMuse);
    expect(muse.disposed).toEqual(["muse"]);
    expect((await registry.describe())[0].cli).toBe("muse-preset");
  });

  it("ignores an old settlement on the same thread and instance", async () => {
    const driver = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([driver.driver]);
    const initial = { muse: { driver: "museAgent" } };
    await registry.load(initial);
    const reload = new ProviderReload(registry, new EventBus(() => {}), initial);
    const first = {}, second = {};
    reload.started("thread", "muse", first);
    const live = reload.started("thread", "muse", second);
    expect(reload.settled("thread", first)).toBe(false);
    expect(reload.current("thread")).toBe(live);
    expect(reload.inUse("muse")).toBe(true);
    expect(reload.settled("thread", second)).toBe(true);
    expect(reload.inUse("muse")).toBe(false);
    await registry.disposeAll();
  });

  it("dispatches onto the replacement when a reload lands before dispatch", async () => {
    const muse = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([muse.driver]);
    const initial = { muse: { driver: "museAgent" } };
    await registry.load(initial);
    const bus = new EventBus(() => {});
    bus.attach(registry.instances());
    const reload = new ProviderReload(registry, bus, initial);
    const captured = registry.get("muse");

    await reload.reload({ muse: { driver: "museAgent", config: { cli: "muse-preset" } } });

    const live = reload.started("muse-thread", "muse");
    expect(live).not.toBe(captured);
    expect(live).toBe(registry.get("muse"));
    reload.settled("muse-thread");
  });

  it("creates the replacement before the old dispose, which spares the replacement's leases", async () => {
    const pool = createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 });
    const muse = makeFakeDriver({ kind: "museAgent" });
    const order: string[] = [];
    const leases = new Map<string, Lease>();
    const create = muse.driver.create.bind(muse.driver);
    muse.driver.create = async (input) => {
      const instance = await create(input);
      const incarnation = `muse-${leases.size + 1}`;
      order.push(`create ${incarnation}`);
      const lease = pool.reserve({ engine: "museAgent", instanceId: input.instanceId, threadId: `t-${incarnation}` }, "fp", { generation: 0, incarnation, identity: "auth-hash" }, "speculative");
      if (typeof lease === "string") throw new Error(lease);
      leases.set(incarnation, lease);
      const dispose = instance.dispose;
      instance.dispose = async () => {
        order.push(`dispose ${incarnation}`);
        pool.invalidate({ instanceId: input.instanceId, incarnation }, "dispose");
        await dispose();
      };
      return instance;
    };
    const registry = new ProviderRegistry([muse.driver], { warmPool: pool });
    const initial = { muse: { driver: "museAgent" } };
    await registry.load(initial);
    const bus = new EventBus(() => {});
    bus.attach(registry.instances());
    const reload = new ProviderReload(registry, bus, initial);

    await reload.reload({ muse: { driver: "museAgent", config: { cli: "muse-preset" } } });

    expect(order).toEqual(["create muse-1", "create muse-2", "dispose muse-1"]);
    expect(leases.get("muse-1")!.signal.aborted).toBe(true);
    expect(leases.get("muse-2")!.signal.aborted).toBe(false);
    expect(pool.stats().pending).toBe(1);
  });

  it("a reload invalidates the old incarnation's leases without the driver's help", async () => {
    const pool = createWarmPool({ totalmem: () => 32 * 1024 ** 3, freemem: () => 16 * 1024 ** 3, cpus: () => 16 });
    const muse = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([muse.driver], { warmPool: pool });
    const initial = { muse: { driver: "museAgent" } };
    await registry.load(initial);
    const bus = new EventBus(() => {});
    bus.attach(registry.instances());
    const reload = new ProviderReload(registry, bus, initial);
    const reserve = (threadId: string) => {
      const incarnation = registry.incarnation?.("muse") ?? "";
      const lease = pool.reserve({ engine: "museAgent", instanceId: "muse", threadId }, "fp", { generation: 0, incarnation, identity: "auth-hash" }, "speculative");
      if (typeof lease === "string") throw new Error(lease);
      return lease;
    };
    const old = reserve("t-old");

    await reload.reload({ muse: { driver: "museAgent", config: { cli: "muse-preset" } } });

    expect(old.signal.aborted).toBe(true);
    const next = reserve("t-new");
    expect(next.captured.incarnation).not.toBe(old.captured.incarnation);
    expect(next.signal.aborted).toBe(false);
    registry.remove("muse");
    expect(next.signal.aborted).toBe(true);
  });
});

describe("a provider load that fails", () => {
  const preset = (cli = "muse-preset") => ({ driver: "museAgent", config: { cli } });

  async function loaded(...ids: string[]) {
    const muse = makeFakeDriver({ kind: "museAgent" });
    const registry = new ProviderRegistry([muse.driver]);
    const initial: InstanceConfigMap = Object.fromEntries(ids.map((id) => [id, { driver: "museAgent" }]));
    await registry.load(initial);
    const bus = new EventBus(() => {});
    bus.attach(registry.instances());
    const reload = new ProviderReload(registry, bus, initial);
    const sent: string[] = [];
    const send = (id: string) => void reload.wait(id).then(() => { sent.push(id); });
    const clis = async () => (await registry.describe()).map((entry) => entry.cli);
    return { muse, registry, bus, reload, sent, send, clis };
  }

  it("lets a waiting send go on with what is loaded, and is tried again by the next reload", async () => {
    const { muse, registry, reload, sent, send, clis } = await loaded("muse");
    const before = registry.get("muse");
    vi.spyOn(registry, "load").mockRejectedValueOnce(new Error("disk is full"));

    const failing = reload.reload({ muse: preset() });
    send("muse");
    await expect(failing).rejects.toThrow("disk is full");

    expect(sent).toEqual(["muse"]);
    expect(reload.started("thread", "muse")).toBe(before);
    expect(muse.disposed).toEqual([]);
    reload.settled("thread");
    await reload.reload({ muse: preset() });
    expect(await clis()).toEqual(["muse-preset"]);
  });

  it("keeps a send to an AI in use waiting for the end of its turn", async () => {
    const { muse, registry, reload, sent, send, clis } = await loaded("busy", "idle");
    vi.spyOn(registry, "load").mockRejectedValueOnce(new Error("disk is full"));
    reload.started("thread", "busy");

    const failing = reload.reload({ busy: preset(), idle: preset() });
    send("busy");
    send("idle");
    await expect(failing).rejects.toThrow("disk is full");
    expect(sent).toEqual(["idle"]);
    expect(muse.disposed).toEqual([]);

    reload.settled("thread");
    await vi.waitFor(() => expect(sent).toEqual(["idle", "busy"]));
    expect(await clis()).toEqual(["muse-preset", "muse-preset"]);
  });

  it("leaves a waiting send to the change behind the failed one, which is still loaded", async () => {
    const { registry, reload, sent, send, clis } = await loaded("muse");
    const load = registry.load.bind(registry);
    let fail!: (error: Error) => void;
    let open!: () => void;
    const first = new Promise<void>((_, reject) => { fail = reject; });
    const second = new Promise<void>((resolve) => { open = resolve; });
    const loads = vi.spyOn(registry, "load")
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(async (configs) => { await second; await load(configs); });

    const failing = reload.reload({ muse: preset("first") });
    await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(1));
    const behind = reload.reload({ muse: preset("second") });
    send("muse");
    fail(new Error("disk is full"));
    await expect(failing).rejects.toThrow("disk is full");
    expect(sent).toEqual([]);

    open();
    await behind;
    expect(sent).toEqual(["muse"]);
    expect(await clis()).toEqual(["second"]);
  });

  it("hears an AI that was put in place before the load failed", async () => {
    const { muse, bus, registry, reload } = await loaded("muse");
    const create = muse.driver.create.bind(muse.driver);
    vi.spyOn(muse.driver, "create").mockImplementationOnce(async (input) =>
      Object.assign(await create(input), { setAccountBlocked: () => { throw new Error("halfway"); } }));
    const heard: string[] = [];
    bus.subscribe((event) => heard.push(event.type));

    await expect(reload.reload({ muse: preset() })).rejects.toThrow("halfway");

    const { instance, emit } = muse.created.get("muse")!;
    expect(registry.get("muse")).toBe(instance);
    emit({ eventId: "e", provider: "museAgent", threadId: "thread", createdAt: "2026-12-28T00:00:00.000Z", type: "runtime.error", message: "x" });
    expect(heard).toEqual(["runtime.error"]);
    expect(muse.disposed).toEqual(["muse"]);
  });
});

describe("reload wait at dispatch", () => {
  const indexSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../index.ts"), "utf8");

  it("skips the wait for a nested turn whose caller still holds the instance", () => {
    // ask_bot: the caller's turn stays active on the instance until the reply
    // lands, so a pending reload never resolves while the callee waits on it.
    expect(indexSource).toMatch(/if \(opts\?\.runOn !== "cloud" && !commsDepth\) \{\s*await providerReload\.wait\(selection\.instanceId\);\s*if \(!ownsSend\(\)\) return startedTurn/);
    expect(indexSource).not.toContain('if (opts?.runOn !== "cloud") await providerReload.wait(');
  });
});
