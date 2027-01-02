import fs, { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as readers from "./history-readers.ts";
import { scanHistory, type ScanInput } from "./history-scan.ts";
import { createReplyHistory, historyBoundary } from "./reply-history.ts";
import { createFixtureHome } from "./testing/test-home.ts";
import { openWhatsNew } from "./whats-new.ts";

let input: ScanInput;
let claude: string;
let codex: string;
const cutoff = Date.UTC(2025, 10, 2, 20);
const stamp = (at = cutoff - 1) => new Date(at).toISOString();
const user = { type: "user", sessionId: "native-session", entrypoint: "cli", message: { role: "user", content: "private-question" } };
const answer = (id: string, at = cutoff - 1, stop: string | null = "end_turn") => ({
  ...user, type: "assistant", timestamp: stamp(at), message: { role: "assistant", id, stop_reason: stop, content: [{ type: "text", text: "private-answer" }] },
});
const meta = (more = {}) => ({ type: "session_meta", payload: { id: "native-thread", originator: "codex-tui", source: "cli", ...more } });
const turn = (turn_id: string, at = cutoff - 1) => [
  { type: "event_msg", payload: { type: "task_started", turn_id } },
  { type: "event_msg", payload: { type: "item_completed", turn_id, item: { type: "AgentMessage", phase: "final_answer" } } },
  { type: "event_msg", timestamp: stamp(at), payload: { type: "task_complete", turn_id, last_agent_message: "private-answer" } },
] as const;
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
function save(path: string, ...rows: unknown[]) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines(...rows));
}
const scan = () => scanHistory(input);
const cache = () => readFileSync(join(input.dataDir, "history-cache.json"), "utf8");

beforeEach(() => {
  vi.stubEnv("TZ", "America/Los_Angeles");
  // Windows TEMP can use a short name. The scanner skips aliased roots.
  const home = fs.realpathSync.native(createFixtureHome("history-scan-"));
  input = { home, dataDir: join(home, ".orbit"), cutoff, owned: [] };
  mkdirSync(input.dataDir);
  claude = join(home, ".claude", "projects", "private-project", "native-session.jsonl");
  codex = join(home, ".codex", "sessions", "2025", "11", "02", "rollout-private.jsonl");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("joins split text only to its terminal message, dates the stop locally, and rejects ambiguous replies", () => {
  const split = answer("private-split", cutoff - 86400000, null);
  const end = answer("private-split");
  end.message.content = [];
  save(claude, answer("unprompted"), user, split, end, end, user, answer("private-split"),
    user, answer("tool", cutoff - 1, "tool_use"), user, answer("thinking", cutoff - 1, null), { ...end, message: { ...end.message, id: "other" } },
    user, { ...answer("error"), isApiErrorMessage: true }, user, { ...answer("child"), isSidechain: true },
    user, { ...answer("bad"), timestamp: "bad" }, user, answer("equal", cutoff), user, answer("late", cutoff + 1));
  expect(scan()).toEqual([{ engine: "claudeAgent", day: "2025-11-02", count: 1 }]);
  expect(cache()).not.toMatch(/native-|private-|jsonl|assistant|message|content/);
});

it("requires a matching Codex start, final item and nonempty completion and ignores parallel records", () => {
  const [start, final, end] = turn("private-turn");
  const [other, , complete] = turn("other");
  save(codex, meta(), start, final, final, { ...final, type: "response_item" }, end, end, ...turn("private-turn"),
    other, final, complete, other, { ...final, payload: { ...final.payload, turn_id: "other", item: { type: "AgentMessage", phase: "commentary" } } }, complete,
    ...turn("late", cutoff), ...turn("after", cutoff + 1), other, ...turn("empty").slice(0, 2),
    { ...complete, payload: { ...complete.payload, turn_id: "empty", last_agent_message: "" } },
    ...turn("cancel").slice(0, 2), { type: "event_msg", payload: { type: "turn_aborted" } }, turn("cancel")[2]);
  expect(scan()).toEqual([{ engine: "codex", day: "2025-11-02", count: 1 }]);
  expect(cache()).not.toMatch(/private-|native-|rollout|jsonl|last_agent_message/);
});

it("excludes message-only Codex history without skipping later confirmed replies", () => {
  save(codex, meta(), { type: "event_msg", timestamp: stamp(), payload: { type: "agent_message", message: "private-answer" } });
  expect(scan()).toEqual([]);
  appendFileSync(codex, lines(...turn("confirmed")));
  expect(scan()).toEqual([{ engine: "codex", day: "2025-11-02", count: 1 }]);
});

it("vetoes owned sessions, SDK runs, pane sessions, forks, children and managed homes", () => {
  save(claude, user, answer("owned"));
  input.owned = [readers.sessionKey(user.sessionId)];
  save(join(dirname(claude), "sdk.jsonl"), { ...user, entrypoint: "sdk-cli", sessionId: "sdk" }, { ...answer("sdk"), sessionId: "sdk" });
  save(join(dirname(claude), "subagents", "nested.jsonl"), user, answer("nested"));
  save(codex, meta({ originator: "openmausbot" }), ...turn("driven"));
  const other = (id: string, extra = {}) => save(join(dirname(codex), "rollout-" + id + ".jsonl"), meta({ id, ...extra }), ...turn(id));
  other("fork", { forked_from_id: "a" });
  other("child", { source: { subagent: {} } });
  other("pane");
  other("closed-pane");
  input.userData = input.home;
  writeFileSync(join(input.home, "pane-runs.json"), JSON.stringify([{ session: { nativeId: "pane" } }]));
  writeFileSync(join(input.home, "closed-pane-runs.json"), JSON.stringify([{ session: { nativeId: "closed-pane" } }]));
  input.codexHome = join(input.dataDir, "accounts", "managed");
  save(join(input.codexHome, "archived_sessions", "rollout-managed.jsonl"), meta({ id: "managed" }), ...turn("managed"));
  expect(scan()).toEqual([]);
});

it("keeps deleted days, collapses archive copies and copied prefixes, and applies a later veto", () => {
  const archived = join(input.home, ".codex", "archived_sessions", "rollout-copy.jsonl");
  save(codex, meta(), ...turn("first"));
  expect(scan()[0]?.count).toBe(1);
  unlinkSync(codex);
  expect(scan()[0]?.count).toBe(1);
  save(archived, meta(), ...turn("first"), ...turn("second"));
  input.codexHome = join(input.home, "other-home");
  save(join(input.codexHome, "archived_sessions", "rollout-copy.jsonl"), meta(), ...turn("first"));
  expect(scan()[0]?.count).toBe(2);
  input.owned = [readers.sessionKey("native-thread")];
  expect(scan()).toEqual([]);
  input.owned = [];
  expect(scan()).toEqual([]);
});

it("retains deleted replies through a clock rollback without displaying future replies", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(cutoff + 1);
  save(codex, meta(), ...turn("early", cutoff - 5000), ...turn("late"));
  expect(scan()[0]?.count).toBe(2);
  unlinkSync(codex);
  clock.mockReturnValue(cutoff - 1000);
  expect(scan()[0]?.count).toBe(1);
  clock.mockReturnValue(cutoff + 1);
  expect(scan()[0]?.count).toBe(2);
});

it("keeps an owned session excluded when its log grows after the pane record disappears", () => {
  input.userData = input.home;
  const panes = join(input.home, "pane-runs.json");
  writeFileSync(panes, JSON.stringify([{ session: { nativeId: "native-thread" } }]));
  save(codex, meta(), ...turn("owned"));
  expect(scan()).toEqual([]);
  unlinkSync(panes);
  appendFileSync(codex, lines(...turn("also-owned")));
  expect(scan()).toEqual([]);
  save(codex, meta({ id: "independent" }), ...turn("independent"));
  expect(scan()[0]?.count).toBe(1);
  save(join(dirname(codex), "rollout-copy.jsonl"), meta(), ...turn("owned"));
  expect(scan()[0]?.count).toBe(1);
});

it("reads zero transcript bytes on a warm restart with an unchanged file", ({ skip }) => {
  save(codex, meta(), ...turn("first"), { padding: "x".repeat(512 * 1024) }, ...turn("second"));
  const { size, ctimeNs } = fs.statSync(codex, { bigint: true });
  if (ctimeNs % 1_000_000n === 0n) skip("Requires sub-millisecond change time");
  const read = vi.spyOn(fs, "readSync");
  const bytes = () => read.mock.results.reduce((sum, result) => sum + result.value, 0);
  expect(scan()[0]?.count).toBe(2);
  expect(bytes()).toBe(Number(size));
  read.mockClear();
  expect(scan()[0]?.count).toBe(2);
  expect(bytes()).toBe(0);
});

it("skips parsing unchanged files, replays an incomplete tail, and replaces rewritten or truncated contributions", () => {
  save(claude, user, answer("a"), user);
  appendFileSync(claude, lines(answer("b")).slice(0, -1));
  expect(scan()[0]?.count).toBe(1);
  const decode = vi.spyOn(readers, "decode");
  expect(scan()[0]?.count).toBe(1);
  expect(decode).not.toHaveBeenCalled();
  const read = vi.spyOn(fs, "readSync");
  appendFileSync(claude, "\n");
  expect(scan()[0]?.count).toBe(2);
  expect(read).toHaveBeenCalledWith(expect.any(Number), expect.any(Buffer), 0, expect.any(Number), Buffer.byteLength(lines(user)));
  save(claude, user, answer("replaced"), user, answer("new"), user, answer("third"));
  expect(scan()[0]?.count).toBe(3);
  save(claude, user, answer("last"));
  expect(scan()[0]?.count).toBe(1);
});

it("regroups across a DST midnight and discards overlapping days even after deletion", () => {
  save(codex, meta(), ...turn("before", Date.UTC(2025, 10, 2, 6, 59)), ...turn("midnight", Date.UTC(2025, 10, 2, 7)));
  expect(scan().map(row => row.day)).toEqual(["2025-11-01", "2025-11-02"]);
  vi.stubEnv("TZ", "Asia/Seoul");
  expect(scan()).toEqual([{ engine: "codex", day: "2025-11-02", count: 2 }]);
  unlinkSync(codex);
  input.cutoff = new Date(2025, 10, 2).getTime();
  expect(scan()).toEqual([]);
});

it("rechecks session ownership on a growing rewrite even when the last completion is unchanged", () => {
  save(codex, meta({ originator: "externalcli" }), ...turn("same"));
  expect(scan()[0]?.count).toBe(1);
  save(codex, meta({ originator: "openmausbot" }), ...turn("same"), ...turn("later"));
  expect(scan()).toEqual([]);
});

it("rechecks middle ownership metadata when both ends of a growing transcript match", () => {
  const rewrite = (originator: string, ...tail: unknown[]) =>
    save(codex, meta(), ...turn("first"), meta({ originator }), ...turn("second"), ...tail);
  rewrite("externalcli");
  expect(scan()[0]?.count).toBe(2);
  rewrite("openmausbot", ...turn("third"));
  expect(scan()).toEqual([]);
});

it.each([
  { change: "middle ownership", count: 0 },
  { change: "completion time", count: 1 },
  { change: "trailing ownership", count: 0 },
])("rechecks $change after a same-size overwrite with preserved mtime", async ({ change, count }) => {
  const rewrite = (edit: string) => {
    const owner = (where: string) => meta({ originator: edit === where ? "openmausbot" : "externalcli" });
    save(codex, meta(), ...turn("first", edit === "completion time" ? cutoff + 1 : cutoff - 1),
      owner("middle ownership"), ...turn("second"), owner("trailing ownership"));
    fs.utimesSync(codex, cutoff / 1000, cutoff / 1000);
    const { size, mtimeNs, ino, birthtimeNs } = fs.statSync(codex, { bigint: true });
    return { size, mtimeNs, ino, birthtimeNs };
  };
  const before = rewrite("");
  const changeTime = () => fs.statSync(codex, { bigint: true }).ctimeNs;
  const initial = changeTime();
  expect(scan()[0]?.count).toBe(2);
  expect(rewrite(change)).toEqual(before);
  // Windows can give both writes the same change time within one clock tick.
  // Preserve mtime and wait for the filesystem to record the metadata change.
  if (initial % 1_000_000n !== 0n && changeTime() === initial) {
    await vi.waitFor(() => {
      fs.utimesSync(codex, cutoff / 1000, cutoff / 1000);
      expect(changeTime()).not.toBe(initial);
    });
  }
  const warm = scan();
  unlinkSync(join(input.dataDir, "history-cache.json"));
  const fresh = scan();
  expect(fresh[0]?.count ?? 0).toBe(count);
  expect(warm).toEqual(fresh);
});

it("splits a deleted UTC day at the restored local midnight", () => {
  vi.stubEnv("TZ", "UTC");
  const restored = Date.UTC(2025, 5, 1, 20);
  input.cutoff = historyBoundary(input.dataDir, cutoff, () => false)(null);
  save(codex, meta(), ...turn("early", Date.UTC(2025, 5, 1, 14)), ...turn("same", restored));
  expect(scan()).toEqual([{ engine: "codex", day: "2025-06-01", count: 2 }]);
  unlinkSync(codex);
  vi.stubEnv("TZ", "Asia/Seoul");
  input.cutoff = historyBoundary(input.dataDir, null, () => true)(restored);
  expect(input.cutoff).toBe(Date.UTC(2025, 5, 1, 15));
  expect(scan()).toEqual([{ engine: "codex", day: "2025-06-01", count: 1 }]);
});

it("keeps deleted history visible when an unrelated session starts", async () => {
  vi.stubEnv("HOME", input.home);
  vi.stubEnv("USERPROFILE", input.home);
  vi.stubEnv("CODEX_HOME", join(input.home, ".codex"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(input.home, ".claude"));
  vi.stubEnv("OMB_USER_DATA", input.home);
  save(codex, meta(), ...turn("first"));
  const changed = vi.fn();
  const history = createReplyHistory({
    dataDir: input.dataDir, firstStart: cutoff, joined: () => false, firstReply: () => null,
    busy: () => false, cursors: () => [], changed,
  });
  try {
    history.start();
    const rows = [{ engine: "codex", day: "2025-11-02", count: 1 }];
    await vi.waitFor(() => expect(history.current()).toEqual(rows), { timeout: 10000 });
    unlinkSync(codex);
    history.driven("unrelated");
    expect(history.current()).toEqual(rows);
    expect(changed).toHaveBeenCalledTimes(1);
    history.driven("native-thread");
    await vi.waitFor(() => expect(history.current()).toEqual([]), { timeout: 10000 });
  } finally {
    history.close();
  }
}, 25000);

it("never crosses a malformed line or opens history indexes, nested agents or hard links", () => {
  save(claude, user);
  appendFileSync(claude, "{bad\n" + lines(answer("orphan")));
  save(join(dirname(claude), "history.jsonl"), user, answer("index"));
  save(join(dirname(claude), "subagents", "agent.jsonl"), user, answer("agent"));
  const outside = join(input.home, "outside.jsonl");
  save(outside, user, answer("linked"));
  fs.linkSync(outside, join(dirname(claude), "linked.jsonl"));
  const open = vi.spyOn(fs, "openSync");
  expect(scan()).toEqual([]);
  expect(open.mock.calls.filter(([file]) => String(file).endsWith(".jsonl")).map(([file]) => file)).toEqual([claude]);
});

it("recovers an interrupted first launch before any history scan or graceful close", () => {
  openWhatsNew(input.dataDir, "1.0.0", cutoff);
  const restart = openWhatsNew(input.dataDir, "1.0.1", cutoff + 1000);
  expect(restart.fresh).toBe(false);
  input.cutoff = historyBoundary(input.dataDir, restart.firstStart, () => false)(null);
  save(codex, meta(), ...turn("before"), ...turn("after", cutoff + 1));
  expect(scan()[0]?.count).toBe(1);
  expect(input.cutoff).toBe(cutoff);
  restart.markTheme("snow");
  expect(openWhatsNew(input.dataDir, "1.0.1", cutoff + 2000).firstStart).toBe(cutoff);
  writeFileSync(join(input.home, "messages.db"), "");
  expect(openWhatsNew(input.home, "1.0.0", cutoff).firstStart).toBeNull();
});

it("remembers the earliest reply across repeated restores on one day and a zone change", () => {
  vi.stubEnv("TZ", "UTC");
  const midnight = Date.UTC(2025, 5, 1);
  const open = () => historyBoundary(input.dataDir, cutoff, () => false);
  expect(open()(Date.UTC(2025, 5, 1, 23))).toBe(midnight);
  expect(open()(Date.UTC(2025, 5, 1, 1))).toBe(midnight);
  vi.stubEnv("TZ", "America/Los_Angeles");
  expect(open()(null)).toBe(Date.UTC(2025, 4, 31, 7));
  vi.stubEnv("TZ", "UTC");
  expect(open()(null)).toBe(Date.UTC(2025, 4, 31, 7));
});

it("never advances a frozen boundary, including after restore, zone change or clearing messages", () => {
  const open = (start: number | null) => historyBoundary(input.dataDir, start, () => false);
  expect(open(cutoff)(null)).toBe(cutoff);
  expect(open(cutoff + 1000)(null)).toBe(cutoff);
  expect(open(null)(cutoff - 1)).toBe(Date.UTC(2025, 10, 2, 7));
  vi.stubEnv("TZ", "UTC");
  expect(open(null)(null)).toBe(Date.UTC(2025, 10, 2));
  vi.stubEnv("TZ", "America/Los_Angeles");
  expect(open(null)(null)).toBe(Date.UTC(2025, 10, 2));
});

it("refuses to infer a first launch from a cleared profile or prior sync", () => {
  expect(historyBoundary(input.dataDir, null, () => false)(null)).toBe(0);
  expect(historyBoundary(input.home, cutoff, () => true)(null)).toBe(0);
});
