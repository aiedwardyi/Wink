import { createHash } from "node:crypto";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createTerminalHost, type TerminalHost } from "../../electron/terminal-host.mjs";
import { ram, scarce } from "../testing/ram.ts";
import { paneMailbox, terminalFakes } from "../testing/terminal-fakes.ts";

type Host = TerminalHost & {
  close(event: unknown, id: string, keep?: boolean): void | Promise<void>;
  closeForBot(botId: string, id: string): void | Promise<void>;
  attendBot(botId: string, id: string, kind: "report" | "auto", text?: string, sent?: { messageId: string; sentAt: number }): void;
};

const hosts: TerminalHost[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
});

afterEach(async () => {
  try {
    await Promise.all(hosts.splice(0).map((host) => host.dispose()));
  } finally {
    vi.useRealTimers();
  }
});

function tabs(os?: ReturnType<typeof ram>) {
  const { defaults, event, owner, children } = terminalFakes();
  const { notes, ...mail } = paneMailbox();
  const options = {
    ...defaults,
    ...mail,
    authorize: () => {},
    owner: () => owner,
    stallCheckMs: 1_000,
    ...(os ? { platform: os.memory.platform, freeMemory: os.freemem, vmStat: os.memory.vmStat } : {}),
  };
  const host = createTerminalHost(options) as Host;
  hosts.push(host);
  const start = async (label: string) => {
    const pane = await host.openForBot("bot-1", { label, command: "codex go" });
    const child = children.at(-1)!;
    child.data!("codex go\r\nWorking (esc to interrupt)\r\n");
    return { id: pane.sessionId, child };
  };
  const close = (id: string, keep = false) => host.close(event, id, keep);
  return { host, children, notes, start, close };
}

it("the bot hears once that a person closed its working helper tab", async () => {
  const f = tabs();
  const { id, child } = await f.start("Review");
  await vi.advanceTimersByTimeAsync(1_000);
  await f.close(id);
  await vi.advanceTimersByTimeAsync(10_000);

  expect(f.notes).toHaveLength(1);
  const { scope, text } = f.notes[0];
  expect(Object.values(scope)).toEqual(expect.arrayContaining(["bot-1", id]));
  const reason = text.split("Last lines:")[0];
  expect(reason).toMatch(/\b(?:tab|pane|terminal)\b/i);
  expect(reason).toMatch(/\b(?:closed?|closing|closure|shut)\b/i);
  expect(reason).toMatch(/\b(?:manual(?:ly)?|by hand|by (?:the )?(?:user|person|human)|(?:user|person|human)\b[^.]*\b(?:closed|shut))\b/i);

  child.exit!({ exitCode: 1 });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.notes).toHaveLength(1);
});

it("the bot hears of a closed tab that already held an earlier helper", async () => {
  const f = tabs();
  const pane = await f.host.openForBot("bot-1", { label: "Reused", command: "claude first" });
  const id = pane.sessionId;
  const child = f.children[0];
  child.data!(`\x1b]133;D;${id};0\x07\x1b]133;C;${id};\x07claude first\r\nWorking\r\n`);
  f.host.attendBot("bot-1", id, "report");
  child.data!(`bye\r\n\x1b]133;D;${id};1\x07`);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(f.notes).toHaveLength(0);

  await f.host.sendBot("bot-1", { sessionId: id, generation: pane.generation, text: "claude second\r" });
  child.data!(`\x1b]133;C;${id};\x07claude second\r\nWorking (esc to interrupt)\r\n`);
  await vi.advanceTimersByTimeAsync(1_000);
  await f.close(id);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.notes).toHaveLength(1);
  expect(f.notes[0].text).toMatch(/closed by hand/);
});

it("a helper's last words still reach the bot when its tab is closed before they went out", async () => {
  const f = tabs();
  const spoke = await f.start("Spoke");
  f.host.attendBot("bot-1", spoke.id, "auto", "작업 완료했습니다", { messageId: "auto-1", sentAt: Date.now() });
  await vi.advanceTimersByTimeAsync(5_000);
  await f.close(spoke.id);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.notes.map((note) => note.text)).toEqual([expect.stringContaining("작업 완료했습니다")]);

  const pane = await f.host.openForBot("bot-1", { label: "Done", command: "claude go" });
  const hash = createHash("sha256").update("claude go").digest("base64");
  f.children.at(-1)!.data!(`\x1b]133;D;${pane.sessionId};0\x07\x1b]133;C;${pane.sessionId};${hash}\x07claude go\r\n`);
  await vi.advanceTimersByTimeAsync(1_000);
  f.children.at(-1)!.data!(`all done\r\n\x1b]133;D;${pane.sessionId};1\x07`);
  await f.close(pane.sessionId);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.notes).toHaveLength(2);
  expect(f.notes[1].text).toMatch(/^FINISHED:/);
});

it("ended, reported and empty tabs add no close notice, nor does a bot closing its own tab", async () => {
  const f = tabs();
  const ended = await f.start("Ended");
  ended.child.exit!({ exitCode: 1 });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.notes).toHaveLength(1);
  expect(f.notes[0].text).toMatch(/^EXITED:/);
  await f.close(ended.id);

  const reported = await f.start("Reported");
  f.host.attendBot("bot-1", reported.id, "report");
  await f.close(reported.id);

  const empty = await f.host.openForBot("bot-1", { label: "Empty" });
  await f.close(empty.sessionId);

  const own = await f.start("Cancelled");
  await f.host.closeForBot("bot-1", own.id);
  for (const child of f.children.slice(1)) child.exit!({ exitCode: 1 });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.notes).toHaveLength(1);
});

it("keeping a helper for the next launch or quitting Wink sends no manual close notice", async () => {
  const f = tabs();
  const kept = await f.start("Keep");
  Object.assign(kept.child, { hosted: () => true, detach: () => true });
  await f.close(kept.id, true);
  await vi.advanceTimersByTimeAsync(10_000);
  await f.start("Quit");
  await f.host.dispose();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.notes).toHaveLength(0);
});

it("a Mac with little free memory can start a helper using its file cache", async () => {
  const f = tabs(ram("darwin", "cached"));
  const pane = await f.host.openForBot("bot-1", { command: "claude review" });
  expect(pane.sessionId).toBeTruthy();
  expect(f.children).toHaveLength(1);
});

it("a full Mac and low-memory Windows and Linux PCs keep the same terminal refusal", async () => {
  const message = "Not enough free memory for another terminal (0.1 GB free, 0.6 GB needed). Close a finished pane with terminal_close or open it on another PC with host.";
  for (const [platform, state] of scarce) {
    const f = tabs(ram(platform, state));
    await expect(f.host.openForBot("bot-1", { command: "claude review" }), platform).rejects.toMatchObject({ message });
    expect(f.children, platform).toHaveLength(0);
  }
});
