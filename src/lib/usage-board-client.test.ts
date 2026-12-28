// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUsageBoardClient, mergeBoard, checkedMain } from "./usage-board-client";
import { usageBoardFixture } from "./usage-board.fixture";
import type { UsageBoard, UsageBoardSample } from "./usage-board";

const fresh = (patch: Partial<UsageBoard> = {}): UsageBoard => ({ ...structuredClone(usageBoardFixture), ...patch });
const claude = (board: UsageBoard) => board.engines.find((engine) => engine.engine === "claude")!;
const account = (board: UsageBoard, id: string) => claude(board).accounts.find((each) => each.id === id)!;
const samples = (from: number, count: number, used = 10): UsageBoardSample[] =>
  Array.from({ length: count }, (_, i) => [from + i, used, used]);

describe("mergeBoard", () => {
  it.each([
    ["equal", 42],
    ["older", 41],
  ])("drops a reply whose revision is %s", (_name, revision) => {
    expect(mergeBoard(fresh(), fresh({ revision }))).toBeNull();
  });

  it("takes live workers from an equal-revision reply and keeps the shown cursor and history", () => {
    const shown = fresh();
    account(shown, "claude").history = { fine: [[100, 1, 1]], coarse: [] };
    const reply = fresh({ cursor: "c-again", full: false });
    account(reply, "claude").workers = [];
    account(reply, "claude").history = { fine: [[200, 9, 9]], coarse: [] };
    const merged = mergeBoard(shown, reply);
    expect(merged).not.toBeNull();
    expect(account(merged!, "claude").workers).toEqual([]);
    expect(account(merged!, "claude").history.fine).toEqual([[100, 1, 1]]);
    expect(merged!.cursor).toBe("fixture-42");
  });

  it("lets a good equal-revision retry replace Workers unknown", () => {
    const shown = fresh({ runs: "unknown" });
    for (const engine of shown.engines) for (const each of engine.accounts) each.workers = null;
    const merged = mergeBoard(shown, fresh());
    expect(merged).not.toBeNull();
    expect(merged!.runs).toBe("known");
    expect(account(merged!, "claude").workers).toEqual(account(fresh(), "claude").workers);
  });

  it.each(["signed-out", "signing-in", "ready"] as const)("takes live sign-in state %s without replacing history or the cursor", (signIn) => {
    const shown = fresh();
    account(shown, "claude").signIn = signIn === "ready" ? "signed-out" : "ready";
    const reply = fresh({ full: false, cursor: "c-again" });
    account(reply, "claude").signIn = signIn;
    account(reply, "claude").history = { fine: [], coarse: [] };
    const merged = mergeBoard(shown, reply);
    expect(merged).not.toBeNull();
    expect(account(merged!, "claude").signIn).toBe(signIn);
    expect(account(merged!, "claude").history).toEqual(account(shown, "claude").history);
    expect(merged!.cursor).toBe(shown.cursor);
  });

  it("takes the first reply whatever its revision", () => {
    const reply = fresh({ revision: 1, full: false });
    expect(mergeBoard(null, reply)).toBe(reply);
  });

  it("replaces on a full reply, so a missing account is gone with its history", () => {
    const reply = fresh({ revision: 43, cursor: "c-43" });
    claude(reply).accounts = claude(reply).accounts.filter((each) => each.id !== "claude");
    const merged = mergeBoard(fresh(), reply)!;
    expect(merged).toBe(reply);
    expect(claude(merged).accounts.some((each) => each.id === "claude")).toBe(false);
  });

  it("upserts a partial by minute, fine and coarse apart, keeping earlier points", () => {
    const shown = fresh();
    account(shown, "claude").history = { fine: [[100, 1, 1], [101, 2, 2]], coarse: [[100, 50, 50]] };
    const reply = fresh({ revision: 43, full: false, cursor: "c-43" });
    account(reply, "claude").history = { fine: [[101, 9, 9], [102, 3, 3]], coarse: [] };
    const merged = account(mergeBoard(shown, reply)!, "claude").history;
    expect(merged.fine).toEqual([[100, 1, 1], [101, 9, 9], [102, 3, 3]]);
    expect(merged.coarse).toEqual([[100, 50, 50]]);
  });

  it("merges a second instance of one driver into its own group by base", () => {
    const withTwin = (board: UsageBoard) => {
      const twin = structuredClone(claude(board));
      twin.base = "claude-work";
      twin.mainId = "work-a";
      twin.events = [];
      twin.accounts = [{ ...twin.accounts[0]!, id: "work-a", workers: [{ id: "w1" } as never] }];
      board.engines.push(twin);
      return board;
    };
    const twinOf = (board: UsageBoard) => board.engines.find((engine) => engine.base === "claude-work")!.accounts[0]!;
    const shown = withTwin(fresh());
    twinOf(shown).history = { fine: [[100, 1, 1]], coarse: [] };
    const partial = withTwin(fresh({ revision: 43, full: false, cursor: "c-43" }));
    twinOf(partial).history = { fine: [[101, 2, 2]], coarse: [] };
    const merged = mergeBoard(shown, partial)!;
    expect(twinOf(merged).history.fine).toEqual([[100, 1, 1], [101, 2, 2]]);
    expect(merged.engines.find((engine) => engine.base === "claude-work")!.events).toEqual([]);
    const same = withTwin(fresh({ cursor: "c-again", full: false }));
    twinOf(same).workers = [];
    expect(mergeBoard(shown, same), "equal-revision worker update").not.toBeNull();
    expect(twinOf(mergeBoard(shown, same)!).workers).toEqual([]);
  });

  it("upserts events by seq and keeps the newest 64", () => {
    const shown = fresh();
    claude(shown).events = Array.from({ length: 64 }, (_, i) => ({ seq: i + 1, at: i, kind: "limit" as const }));
    const reply = fresh({ revision: 43, full: false });
    claude(reply).events = [{ seq: 64, at: 99, kind: "reset" }, { seq: 65, at: 100, kind: "main", from: "a", to: "b" }];
    const events = claude(mergeBoard(shown, reply)!).events;
    expect(events).toHaveLength(64);
    expect(events[0]!.seq).toBe(2);
    expect(events.find((event) => event.seq === 64)!.kind).toBe("reset");
    expect(events.at(-1)!.seq).toBe(65);
  });

  it.each([
    ["fine", 288],
    ["coarse", 168],
  ] as const)("trims %s history to %i", (column, cap) => {
    const shown = fresh();
    account(shown, "claude").history = { fine: [], coarse: [], [column]: samples(0, cap) };
    const reply = fresh({ revision: 43, full: false });
    account(reply, "claude").history = { fine: [], coarse: [], [column]: samples(cap, 5) };
    const merged = account(mergeBoard(shown, reply)!, "claude").history[column];
    expect(merged).toHaveLength(cap);
    expect(merged[0]![0]).toBe(5);
    expect(merged.at(-1)![0]).toBe(cap + 4);
  });

  it("keeps the new cursor and takes new windows and roster from a partial", () => {
    const reply = fresh({ revision: 43, full: false, cursor: "c-43" });
    account(reply, "claude").windows[0]!.usedPercent = 90;
    const merged = mergeBoard(fresh(), reply)!;
    expect(merged.cursor).toBe("c-43");
    expect(account(merged, "claude").windows[0]!.usedPercent).toBe(90);
  });
});

describe("createUsageBoardClient", () => {
  let reads: Array<{ cursor: string | null; resolve: (board: UsageBoard) => void; reject: (error: unknown) => void }>;
  let saves: Array<{ id: string; resolve: () => void; reject: (error: unknown) => void }>;
  let make: () => ReturnType<typeof createUsageBoardClient>;
  const stops: Array<() => void> = [];
  const flush = () => new Promise<void>((done) => setTimeout(done, 0));

  beforeEach(() => {
    reads = [];
    saves = [];
    make = () => {
      const client = createUsageBoardClient(
        (cursor) => new Promise((resolve, reject) => reads.push({ cursor, resolve, reject })),
        (id) => new Promise((resolve, reject) => saves.push({ id, resolve: () => resolve(undefined), reject })),
      );
      const subscribe = client.subscribe;
      client.subscribe = (listener) => { const stop = subscribe(listener); stops.push(stop); return stop; };
      return client;
    };
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });
  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  it("reads nothing until subscribed, then full first and by cursor after", async () => {
    const client = make();
    const observer = vi.fn();
    const unobserve = client.observe(observer);
    expect(reads).toHaveLength(0);
    const stop = client.subscribe(() => {});
    expect(reads.map((read) => read.cursor)).toEqual([null]);
    reads[0]!.resolve(fresh());
    await flush();
    expect(observer).toHaveBeenCalledOnce();
    client.frame(43);
    expect(reads.map((read) => read.cursor)).toEqual([null, "fixture-42"]);
    stop();
    unobserve();
  });

  it("does not offer another login's cached verification link before the first live read", () => {
    const kept = fresh();
    const row = account(kept, "claude");
    row.signIn = "verify";
    row.verifyUrl = "https://accounts.google.com/old";
    const client = createUsageBoardClient(async () => fresh(), async () => {}, { read: () => kept, write: () => {} });
    client.instances([{ instanceId: "claude", snapshot: { account: "next@example.test", authenticated: true } }]);
    const shown = account(client.snapshot().board!, "claude");
    expect(shown.verifyUrl).toBeUndefined();
    expect(shown.signIn).not.toBe("verify");
    expect(shown.windows).toEqual([]);
  });

  it("clears a signed-in row on sign-out even if its address was never known", async () => {
    const client = make();
    client.instances([{ instanceId: "claude", snapshot: { authenticated: true } }]);
    stops.push(client.subscribe(() => {}));
    reads[0]!.resolve(fresh());
    await flush();
    client.instances([{ instanceId: "claude", snapshot: { authenticated: false } }]);
    const row = account(client.snapshot().board!, "claude");
    expect(row.signIn).toBe("signed-out");
    expect(row.windows).toEqual([]);
  });

  it("shows the last board before the first read, then takes the read whole whatever its revision", async () => {
    const kept = fresh({ revision: 90, cursor: "old-90" });
    const written: UsageBoard[] = [];
    const client = createUsageBoardClient((cursor) => new Promise((resolve, reject) => reads.push({ cursor, resolve, reject })), async () => {},
      { read: () => kept, write: (board) => written.push(board) });
    expect(client.snapshot().board).toBe(kept);
    stops.push(client.subscribe(() => {}));
    expect(reads.map((read) => read.cursor)).toEqual([null]);
    const reply = fresh({ revision: 3, cursor: "new-3" });
    reads[0]!.resolve(reply);
    await flush();
    expect(client.snapshot().board).toBe(reply);
    expect(written.at(-1)).toBe(reply);
    client.frame(4);
    expect(reads[1]!.cursor).toBe("new-3");
  });

  it("shows Not Installed and a finished check once boot checks land, with no reload", async () => {
    vi.useFakeTimers();
    try {
      const { createUsageBoard } = await import("../../server/usage-board");
      type Row = ReturnType<Parameters<typeof createUsageBoard>[0]["accounts"]["list"]>[number];
      // Boot: Claude's install check has not landed, and Muse, signed in last time, is being checked again.
      const signedIn = { state: "available" as const, authenticated: true };
      const rows: Row[] = [
        { id: "claude", of: "claude", driverKind: "claudeAgent", generation: 0, existing: true, state: "ready" },
        { id: "muse", of: "muse", driverKind: "muse", generation: 0, existing: true, state: "ready", checking: true, status: signedIn },
      ];
      const empty = () => ({ version: 1 as const, accounts: {}, events: {}, seq: 0, counter: 0 });
      const server = createUsageBoard({
        accounts: { list: () => rows, defaultFor: () => undefined, drains: {} },
        names: { get: () => null }, rateLimits: { get: () => undefined, delete: () => false },
        history: { snapshot: empty, since: empty, record: () => {}, event: () => undefined, purge: () => {} },
        runs: async () => ({ known: true, runs: [] }), bots: () => [], now: () => 1_000,
      });
      const cached: UsageBoard[] = [];
      const client = createUsageBoardClient((cursor) => server.read(cursor ?? undefined), async () => {},
        { read: () => null, write: (board) => cached.push(board) });
      const signIn = (board: UsageBoard | null | undefined, id: string) => board?.engines.flatMap((engine) => engine.accounts).find((each) => each.id === id)?.signIn;
      stops.push(server.onFrame((frame) => client.frame(frame.revision)));
      stops.push(client.subscribe(() => {}));
      await vi.advanceTimersByTimeAsync(0);
      expect(signIn(client.snapshot().board, "claude")).toBe("unknown");
      expect(signIn(client.snapshot().board, "muse")).toBe("unknown");
      // The checks land: Claude is not installed, Muse is still signed in. The server notices them on its next sync.
      rows[0] = { ...rows[0]!, status: { state: "unavailable", cliMissing: true } };
      rows[1] = { ...rows[1]!, checking: false };
      server.sync();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(signIn(client.snapshot().board, "claude")).toBe("cli-missing");
      expect(signIn(client.snapshot().board, "muse")).toBe("ready");
      expect(signIn(cached.at(-1), "claude")).toBe("cli-missing");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps asking through a slow boot and on any frame while it shows the last board", async () => {
    vi.useFakeTimers();
    try {
      const client = createUsageBoardClient((cursor) => new Promise((resolve, reject) => reads.push({ cursor, resolve, reject })), async () => {},
        { read: () => fresh({ revision: 90, cursor: "old-90" }), write: () => {} });
      stops.push(client.subscribe(() => {}));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(client.snapshot().status).toBe("loading");
      expect(reads).toHaveLength(2);
      reads[1]!.reject(new Error("offline"));
      await vi.advanceTimersByTimeAsync(0);
      client.frame(3);
      expect(reads).toHaveLength(3);
      reads[2]!.resolve(fresh({ revision: 3, cursor: "new-3" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(client.snapshot()).toMatchObject({ status: "ready", board: { revision: 3 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears swapped windows and history immediately and ignores an older in-flight read", async () => {
    const client = make();
    const instances = (account: string) => [{ instanceId: "claude", snapshot: { authenticated: true, account } }];
    client.instances(instances("old@example.test"));
    client.subscribe(() => {});
    reads[0].resolve(fresh());
    await flush();
    const kept = client.snapshot().board;
    client.instances(instances("old@example.test"));
    expect(client.snapshot().board).toBe(kept);
    expect(reads).toHaveLength(1);
    client.invalidate();
    client.instances(instances("new@example.test"));
    expect(account(client.snapshot().board!, "claude")).toMatchObject({ windows: [], observedAt: null, history: { fine: [], coarse: [] } });
    reads[1].resolve(fresh({ revision: 43 }));
    await flush();
    expect(account(client.snapshot().board!, "claude").windows).toEqual([]);
    expect(reads).toHaveLength(3);
    expect(reads[2].cursor).toBe("");
    reads[2].resolve(fresh({ revision: 44 }));
    await flush();
    expect(account(client.snapshot().board!, "claude").windows.length).toBeGreaterThan(0);
  });

  it("restores usage from a same-revision full read after the board arrives before the swap", async () => {
    const client = make();
    const instances = (account: string) => [{ instanceId: "grok", snapshot: { authenticated: true, account } }];
    const grok = (board: UsageBoard) => board.engines.find((engine) => engine.engine === "grok")!;
    client.instances(instances("old@example.test"));
    client.subscribe(() => {});
    const before = fresh();
    grok(before).accounts[0].windows = [{ id: "five_hour", kind: "session", usedPercent: 100, resetsAt: before.at + 3_600_000, windowMinutes: 300 }];
    grok(before).accounts[0].observedAt = before.at;
    reads[0].resolve(before);
    await flush();
    client.frame(43);
    const reply = fresh({ revision: 43, cursor: "c-43" });
    grok(reply).accounts[0].windows = grok(before).accounts[0].windows.map((window) => ({ ...window, usedPercent: 37 }));
    grok(reply).accounts[0].observedAt = reply.at;
    grok(reply).accounts[0].history = { fine: [[100, 37, null]], coarse: [[60, 37, null]] };
    grok(reply).events = [{ seq: 11, at: reply.at, kind: "reset", accountId: "grok" }];
    reads[1].resolve(reply);
    await flush();
    expect(client.snapshot().board).toEqual(reply);
    client.instances(instances("new@example.test"));
    expect(grok(client.snapshot().board!).accounts[0]).toMatchObject({ windows: [], observedAt: null, history: { fine: [], coarse: [] } });
    expect(grok(client.snapshot().board!).events).toEqual([]);
    expect(reads).toHaveLength(3);
    expect(reads[2].cursor).toBe("");
    reads[2].resolve(fresh({ ...reply, cursor: "c-43-full" }));
    await flush();
    expect(client.snapshot().board).toEqual({ ...reply, cursor: "c-43-full" });
    expect(reads).toHaveLength(3);
  });

  it("keeps one read in flight and coalesces triggers into one follow-up", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    client.frame(43);
    client.frame(44);
    client.invalidate();
    window.dispatchEvent(new Event("focus"));
    expect(reads).toHaveLength(2);
    reads[1]!.resolve(fresh({ revision: 43, cursor: "c-43", full: false }));
    await flush();
    expect(reads).toHaveLength(3);
    expect(reads[2]!.cursor).toBe("c-43");
    reads[2]!.resolve(fresh({ revision: 44, cursor: "c-44", full: false }));
    await flush();
    expect(reads).toHaveLength(3);
  });

  it("ignores a frame whose revision is not higher", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    client.frame(42);
    client.frame(41);
    expect(reads).toHaveLength(1);
  });

  it("waits while hidden and reads once on return", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    client.frame(43);
    client.frame(44);
    expect(reads).toHaveLength(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(reads).toHaveLength(2);
  });

  it("stops listening for focus when the last subscriber leaves", async () => {
    const client = make();
    const stop = client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    stop();
    window.dispatchEvent(new Event("focus"));
    expect(reads).toHaveLength(1);
  });

  it("keeps the last good board when a read fails", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    client.frame(43);
    reads[1]!.reject(new Error("404"));
    await flush();
    expect(client.snapshot().status).toBe("error");
    expect(client.snapshot().board!.revision).toBe(42);
  });

  it("gives up on a read after 10 s and never lets its late reply overwrite a newer one", async () => {
    vi.useFakeTimers();
    try {
      const client = make();
      client.subscribe(() => {});
      reads[0]!.resolve(fresh());
      await vi.advanceTimersByTimeAsync(0);
      client.frame(43);
      expect(reads).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(client.snapshot().status).toBe("error");
      client.frame(44);
      expect(reads).toHaveLength(3);
      reads[2]!.resolve(fresh({ revision: 44, cursor: "c-44", full: false }));
      await vi.advanceTimersByTimeAsync(0);
      reads[1]!.resolve(fresh({ revision: 43, cursor: "c-43", full: false }));
      await vi.advanceTimersByTimeAsync(0);
      expect(client.snapshot()).toMatchObject({ status: "ready", board: { revision: 44, cursor: "c-44" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the numbers are old when a read stalls after a reconnect, and asks again by itself for the whole board", async () => {
    vi.useFakeTimers();
    try {
      const client = make();
      client.subscribe(() => {});
      reads[0]!.resolve(fresh());
      await vi.advanceTimersByTimeAsync(0);
      client.requestMain("claude", "acct-b");
      saves[0]!.resolve();
      await vi.advanceTimersByTimeAsync(0);
      client.reconnect();
      reads[1]!.resolve(fresh());
      await vi.advanceTimersByTimeAsync(0);
      expect(reads[2]!.cursor).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(client.snapshot()).toMatchObject({ status: "error", board: { revision: 42 }, pending: { claude: { target: "acct-b" } } });
      expect(reads[3]?.cursor, "a saved Main waits for a read nobody asked for").toBeNull();
      reads[3]!.resolve(fresh({ revision: 3, cursor: "new-3" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(client.snapshot()).toMatchObject({ status: "ready", board: { revision: 3 }, pending: {} });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays loading through a slow first read and asks again", async () => {
    vi.useFakeTimers();
    try {
      const client = make();
      client.subscribe(() => {});
      await vi.advanceTimersByTimeAsync(10_000);
      expect(client.snapshot().status).toBe("loading");
      expect(reads).toHaveLength(2);
      reads[1]!.resolve(fresh());
      await vi.advanceTimersByTimeAsync(0);
      expect(client.snapshot()).toMatchObject({ status: "ready", board: { revision: 42 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a pane change from an equal-revision read", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    client.invalidate();
    const reply = fresh({ full: false });
    account(reply, "claude").workers = [];
    reads[1]!.resolve(reply);
    await flush();
    expect(account(client.snapshot().board!, "claude").workers).toEqual([]);
  });

  it.each([0, 4])("revalidates %i workers once when the first subscriber returns", async (count) => {
    const client = make();
    const stop = client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    stop();
    const reply = fresh({ full: false });
    account(reply, "claude").workers = Array.from({ length: count }, (_, i) => ({ ...account(fresh(), "claude").workers![0]!, paneId: `pane-${i}` }));
    const cached = client.snapshot().board;
    client.subscribe(() => {});
    client.subscribe(() => {});
    expect(client.snapshot().board).toBe(cached);
    expect(reads.map((read) => read.cursor)).toEqual([null, "fixture-42"]);
    reads[1]!.resolve(reply);
    await flush();
    expect(account(client.snapshot().board!, "claude").workers).toHaveLength(count);
    expect(reads).toHaveLength(2);
  });

  it("treats a reply that is not a board as a failed read", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve({ report: {} } as unknown as UsageBoard);
    await flush();
    expect(client.snapshot()).toMatchObject({ board: null, status: "error" });
  });

  it("confirms Main only from a read started after the save resolved", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    client.requestMain("claude", "acct-b");
    client.requestMain("claude", "acct-c");
    expect(saves.map((save) => save.id)).toEqual(["acct-b"]);
    expect(checkedMain(client.snapshot(), "claude")).toBe("claude");
    client.frame(43);
    expect(reads).toHaveLength(2);
    saves[0]!.resolve();
    await flush();
    const early = fresh({ revision: 43 });
    claude(early).mainId = "acct-b";
    reads[1]!.resolve(early);
    await flush();
    expect(client.snapshot().pending.claude).toBeDefined();
    expect(checkedMain(client.snapshot(), "claude")).toBe("claude");
    expect(reads).toHaveLength(3);
    const confirm = fresh({ revision: 44 });
    claude(confirm).mainId = "acct-b";
    reads[2]!.resolve(confirm);
    await flush();
    expect(client.snapshot().pending.claude).toBeUndefined();
    expect(checkedMain(client.snapshot(), "claude")).toBe("acct-b");
  });

  it("ends the wait when the confirming read names another Main", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    client.requestMain("claude", "acct-b");
    saves[0]!.resolve();
    await flush();
    const other = fresh({ revision: 43 });
    claude(other).mainId = "acct-z";
    reads[1]!.resolve(other);
    await flush();
    expect(client.snapshot().pending.claude).toBeUndefined();
    expect(checkedMain(client.snapshot(), "claude")).toBe("acct-z");
  });

  it("keeps one pending save per engine and leaves other engines free", async () => {
    const client = make();
    client.subscribe(() => {});
    reads[0]!.resolve(fresh());
    await flush();
    client.requestMain("claude", "acct-b");
    client.requestMain("codex", "acct-x");
    client.requestMain("claude", "acct-b");
    expect(saves.map((save) => save.id)).toEqual(["acct-b", "acct-x"]);
  });

  it("marks a failed save, keeps Main and never confirms by time", async () => {
    vi.useFakeTimers();
    try {
      const client = make();
      client.subscribe(() => {});
      reads[0]!.resolve(fresh());
      await vi.advanceTimersByTimeAsync(0);
      client.requestMain("claude", "acct-b");
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(client.snapshot().pending.claude).toBeDefined();
      expect(reads).toHaveLength(1);
      saves[0]!.reject(new Error("409"));
      await vi.advanceTimersByTimeAsync(0);
      expect(client.snapshot().pending.claude).toBeUndefined();
      expect(client.snapshot().failed.has("claude")).toBe(true);
      expect(checkedMain(client.snapshot(), "claude")).toBe("claude");
      expect(reads).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
