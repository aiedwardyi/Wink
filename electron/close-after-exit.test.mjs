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

it("keeps one unreported exit when the person closes the pane before the next check", async () => {
  const { host, owner, children, notes } = fixture();
  try {
    const open = await host.openForBot("bot", { label: "One | Astra | high", command: "codex example" });
    const closed = await host.openForBot("bot", { label: "Two | Astra | high", command: "codex example" });
    for (const child of children) child.exit({ exitCode: 1 });
    await host.close({ sender: owner }, closed.sessionId);
    await vi.advanceTimersToNextTimerAsync();
    await vi.advanceTimersToNextTimerAsync();
    expect(notes.filter(([pane]) => pane === open.sessionId)).toEqual([[open.sessionId, "EXITED"]]);
    expect(notes.filter(([pane]) => pane === closed.sessionId)).toEqual([[closed.sessionId, "EXITED"]]);
  } finally {
    await host.dispose();
  }
});
