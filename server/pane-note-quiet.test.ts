// A pane-note turn stays quiet only when it answers worker notes alone.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { createAskPrs, withClosed } from "./ask-prs.ts";
import type { Message } from "./store.ts";
import { fileLeftovers, mergeTaskAsks, type TaskAsk } from "./task-asks.ts";
import { turnLeftovers } from "./turn-leftovers.ts";

const index = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");

describe("pane-note quiet finish", () => {
  it("alerts when a user send folded into the start", () => {
    const at = index.indexOf("opts?.paneNoteWake === true");
    expect(at).toBeGreaterThan(0);
    const line = index.slice(index.lastIndexOf("\n", at) + 1, index.indexOf("\n", at));
    expect(line).toContain("folded");
    expect(line).toMatch(/folded\.length\s*===\s*0|!folded\.length/);
  });

  it.each(["\n", "\r\n"])("alerts when a late send joins at dispatch with %j endings", (ending) => {
    const source = ts.createSourceFile("index.ts", index.replace(/\r?\n/g, ending), ts.ScriptTarget.Latest, true);
    let callback: ts.ArrowFunction | undefined;
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === "foldLate" && node.initializer && ts.isArrowFunction(node.initializer)) callback = node.initializer;
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(callback).toBeDefined();
    const script = ts.transpileModule(callback!.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const run = new Function("scope", `with (scope) { return (${script.trim().replace(/;$/, "")})(); }`);
    const paneNoteTurnThreads = new Set(["thread"]);
    const late: string[] = [];
    const foldQueuedSends = vi.fn((): string[] => []);
    const seed: { question?: string } = {};
    const scope = { seed, store: { pathTail: () => [{ id: "human" }], activeLeaf: () => "human" }, bot: { id: "bot" }, threadId: "thread", claimMark: 0, webhook: false, taskOnly: false, reportTurn: false, rootId: null, late, taken: [], foldedOwners: [], foldPeerQueuedSends: foldQueuedSends, live: { adapter: { capabilities: { queueing: true } } }, adoptHumanRoot: vi.fn(() => "root"), clearUnattended: vi.fn(), resumePaneWakes: vi.fn(), paneNoteTurnThreads, lane: false, turnMessageOrder: undefined, deliveredPauseSeq: 0, crossChatPause: { orderOf: () => undefined, pauseFor: () => null } };
    run(scope);
    expect(paneNoteTurnThreads.has("thread")).toBe(true);
    foldQueuedSends.mockReturnValue(["late send"]);
    run(scope);
    expect(late).toEqual(["late send"]);
    expect(seed.question).toBe("human");
    expect(paneNoteTurnThreads.has("thread")).toBe(false);
  });

  it("alerts a continuation adopted after a note, keeps the note turn quiet", () => {
    const at = index.indexOf("adopt: (botId, threadId, turnId) => {");
    expect(at).toBeGreaterThan(0);
    const end = index.indexOf("disown:", at);
    expect(end).toBeGreaterThan(at);
    expect(index.slice(at, end)).toContain("paneNoteTurnThreads.delete(threadId)");
    expect(index).toContain("paneNoteTurn: paneNoteTurnThreads.has(event.threadId)");
  });
});

describe("a pane-note report that ships part of an ask", () => {
  const CLOSED = 1796112108854;
  const BACK = new Date(2026, 11, 9).getTime();
  const bundled: TaskAsk = { id: "A1965", ask: "Card swipe: 3rd tall state + smooth half-drag release", status: "building", ref: "PR #2394", at: 1796101308960, changedAt: 1796101308960 };
  const note = (id: string, text: string): Message => ({ id, role: "bot", kind: "text", text, at: CLOSED - 3_000_000 });

  it("keeps the redesign parked when the bot settles the parts before the PR merge is seen, and a retry changes nothing", async () => {
    const quiet = [note("s2", "S2 delivered 1 of 3 behaviors: the smooth half-drag release. The tall state and its direct swipe-down collapse were deferred together."), note("votes", "The taller card comes back later as its own redesign.")];
    const book = fileLeftovers({ asks: [bundled], lastAskId: 1965 }, turnLeftovers(quiet), CLOSED) ?? { asks: [bundled], lastAskId: 1965 };
    const update = [{ id: "A1965", status: "done" as const, ref: "PR #2394" }, { id: "A1965.2", status: "done" as const, ref: "PR #2394" }, { id: "A1965.1", status: "parked" as const, until: "2026-12-09" }];
    const result = mergeTaskAsks(book, update, CLOSED);
    if ("error" in result) throw new Error(result.error);
    const prs = createAskPrs({ repoDir: () => "C:/repo", now: () => CLOSED, gh: async () => JSON.stringify({ state: "MERGED" }) });
    prs.take("bot", "thread", result.asks);
    await prs.settled();
    const ids = prs.take("bot", "thread", result.asks);
    const after = withClosed(result.asks, ids, CLOSED);
    expect(ids).toEqual([]);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: "A1965", status: "open", until: BACK });
    expect(after[0]!.parts?.map((part) => [part.status, part.ref ?? part.until])).toEqual([["open", BACK], ["done", "PR #2394"]]);
    const retried = mergeTaskAsks({ asks: after, lastAskId: 1965 }, update, CLOSED);
    expect("error" in retried ? retried.error : retried.asks).toEqual(after);
  });
});
