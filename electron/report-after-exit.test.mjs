import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { createTerminalHost } from "./terminal-host.mjs";

afterEach(() => vi.useRealTimers());

function fixture() {
  const owner = { id: 1, isDestroyed: () => false, send() {} };
  const children = [];
  const notes = [];
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const host = createTerminalHost({
    platform: "win32", env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "0" }, freeMemory: () => 1024 ** 4,
    owner: () => owner, authorize() {}, resolveCwd: async () => tmpdir(),
    mailbox: async () => ({ url: "http://fixture.invalid", token: "fixture" }),
    notePane: async (_mail, scope, text) => notes.push([scope.pane, text.split(":")[0]]),
    loadPty: () => ({ spawn() {
      const child = { onData() {}, onExit(cb) { this.exit = cb; }, write() {}, resize() {}, kill() {} };
      children.push(child);
      return child;
    } }),
  });
  return { host, owner, children, notes };
}

it("a report that reaches the host between shell exit and the check supersedes the exit notice", async () => {
  const { host, children, notes } = fixture();
  try {
    const early = await host.openForBot("bot", { label: "One | Astra | high", command: "codex example" });
    const late = await host.openForBot("bot", { label: "Two | Astra | high", command: "codex example" });
    host.attendBot("bot", early.sessionId, "report", "FAIL One branch=x sha=y dirty=no");
    for (const child of children) child.exit({ exitCode: 1 });
    host.attendBot("bot", late.sessionId, "report", "FAIL Two branch=x sha=y dirty=no");
    await vi.advanceTimersToNextTimerAsync();
    expect(notes.filter(([pane]) => pane === early.sessionId)).toEqual([]);
    expect(notes.filter(([pane]) => pane === late.sessionId).map(([, kind]) => kind)).toEqual([]);
  } finally {
    await host.dispose();
  }
});
