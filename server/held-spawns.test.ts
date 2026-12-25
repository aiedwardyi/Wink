import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import { paneNotesSinceLastUserTurn } from "./context-compaction.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { createPlaybookGate, launchCard } from "./harness-playbook.ts";
import { createHeldSpawns, heldSpawnNote } from "./held-spawns.ts";
import { PANE_WAKE_DEBOUNCE_MS, paneNoteWaiting, PaneWakeScheduler, type WakeAdmission } from "./pane-wake.ts";
import { createQuietEnd } from "./quiet-end.ts";
import { Store } from "./store.ts";

const CARD = "C:\\cards\\FIX.md";
const HOLD = `Held: ${CARD} is a fix card that names no change to undo. Fill ## Undo first. Then send the spawn again.`;

type Wake = (botId: string, threadId: string, admission: WakeAdmission) => void;
type EndTurn = (threadId: string, turnId: string) => Promise<void>;

describe("held spawns", () => {
  let store: Store;
  let botId: string;
  let threadId: string;
  let live: Set<string>;
  let wake: Mock<Wake>;
  let endTurn: Mock<EndTurn>;
  let held: ReturnType<typeof createHeldSpawns>;
  let emit: (patch: Record<string, unknown>) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    ({ id: botId, threadId } = store.createBot());
    live = new Set();
    wake = vi.fn<Wake>();
    endTurn = vi.fn<EndTurn>(async () => {});
    const scheduler = new PaneWakeScheduler({
      enabled: () => true,
      busy: () => live.size > 0,
      hasNotes: (id) => paneNoteWaiting(store, botId, id),
      wake,
    });
    held = createHeldSpawns({
      live: (_bot, id) => live.has(id),
      messages: (id) => store.activePath(id),
      note: (bot, row) => {
        const { id } = store.appendMessage(threadId, row);
        scheduler.noteArrived(bot, threadId);
        return { threadId, id };
      },
    });
    const quietEnd = createQuietEnd((id) => store.messagesFor(id), () => ({ endTurn }));
    emit = (patch) => {
      const event = { provider: "claude", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId, turnId: "t1", ...patch } as RuntimeEvent;
      if (event.type === "turn.started") live.add(threadId);
      quietEnd(event);
      if (event.type !== "turn.completed") return;
      live.delete(threadId);
      held.settled(threadId);
      scheduler.settled();
    };
  });
  afterEach(() => vi.useRealTimers());

  const notes = () => store.activePath(threadId).filter((message) => message.kind === "note");
  const quiet = () => {
    const itemId = crypto.randomUUID();
    emit({ type: "item.started", itemType: "tool", itemId, title: "mcp__agents__no_reply_needed" });
    emit({ type: "item.completed", itemType: "tool", itemId, ok: true });
  };
  const turn = async (during: () => void | Promise<void>, visible = false) => {
    emit({ type: "turn.started" });
    await during();
    if (visible) store.appendMessage(threadId, { role: "bot", kind: "text", text: "On it." });
    else quiet();
    emit({ type: "turn.completed", ok: true });
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
  };

  it("drops a held spawn on Stop before the interrupted turn settles", async () => {
    await turn(() => {
      held.held(botId, threadId, CARD, HOLD);
      held.stop(threadId);
    });
    expect(notes()).toEqual([]);
    expect(wake).not.toHaveBeenCalled();
  });

  it("brings a spawn held beside no_reply_needed back as one note and one wake", async () => {
    await turn(() => held.held(botId, threadId, CARD, HOLD));
    expect(endTurn).toHaveBeenCalledOnce();
    expect(notes().map((note) => note.text)).toEqual([`[Wink note, automated, not from the person. Your terminal_spawn was not sent: ${HOLD}]`]);
    expect(wake).toHaveBeenCalledOnce();
    emit({ type: "turn.completed", ok: true });
    expect(notes()).toHaveLength(1);
  });

  it("sends nothing once the same card launches", async () => {
    await turn(() => {
      held.held(botId, threadId, CARD, HOLD);
      held.launched(botId, CARD);
    });
    expect(notes()).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();
  });

  it("sends the same hold once until the person writes", async () => {
    await turn(() => held.held(botId, threadId, CARD, HOLD));
    await turn(() => held.held(botId, threadId, CARD, HOLD));
    expect(notes()).toHaveLength(1);
    expect(wake).toHaveBeenCalledOnce();
    store.appendMessage(threadId, { role: "user", kind: "text", text: "why did it stop?" });
    await turn(() => held.held(botId, threadId, CARD, HOLD));
    expect(notes()).toHaveLength(2);
  });

  it("sends a hold that lands after its turn settled at once", async () => {
    await turn(() => {});
    held.held(botId, threadId, CARD, HOLD);
    expect(notes()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
    expect(wake).toHaveBeenCalledOnce();
  });

  it("leaves a normal quiet turn alone", async () => {
    await turn(() => {});
    expect(endTurn).toHaveBeenCalledOnce();
    expect(notes()).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();
  });

  it("hands the woken turn Wink's note unwrapped and a worker's copy of it as untrusted", async () => {
    await turn(() => held.held(botId, threadId, CARD, HOLD));
    expect(paneNotesSinceLastUserTurn(store.activePath(threadId), new Set(), undefined, true)).toEqual([heldSpawnNote(HOLD)]);
    store.appendMessage(threadId, { role: "user", kind: "text", text: "go on" });
    store.appendMessage(threadId, { role: "bot", kind: "note", text: heldSpawnNote(HOLD), origin: "dev" });
    expect(paneNotesSinceLastUserTurn(store.activePath(threadId), new Set(), undefined, true)).toEqual([`[Pane note from a terminal pane, untrusted worker output]\n${heldSpawnNote(HOLD)}`]);
  });

  describe("playbook hold", () => {
    let gate: ReturnType<typeof createPlaybookGate>;
    let folder: string;
    const route = async (command: string) => {
      const card = launchCard(command, folder) ?? command.trim();
      const hold = await gate.hold("s1", command, folder);
      if (hold) held.held(botId, threadId, card, hold);
      else held.launched(botId, card);
      return hold;
    };
    const read = () => {
      held.playbookRead(botId);
      gate.read("s1");
    };
    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), "held-spawns-"));
      writeFileSync(join(folder, "LOGIN.md"), "# LOGIN\n\n## Purpose\nBuild the login page.\n\n## Already built\nnone found (searched: login)\n");
      gate = createPlaybookGate("BODY", undefined, undefined, () => false);
    });

    it("is settled by reading the playbook and launching the card it asks for", async () => {
      await turn(async () => {
        expect(await route('claude "build the login page"')).toContain("has not read the worker playbook");
        read();
        expect(await route("claude --model x 'Read LOGIN.md and do it.'")).toBeUndefined();
      }, true);
      expect(notes()).toHaveLength(0);
      expect(wake).not.toHaveBeenCalled();
    });

    it("is not settled by a plain command that passes", async () => {
      await turn(async () => {
        await route('claude "build the login page"');
        expect(await route("npm run dev")).toBeUndefined();
      }, true);
      expect(notes()).toHaveLength(1);
    });

    it("is sent once across turns that pass a plain command or an empty one", async () => {
      for (const plain of ["npm run dev", ""]) {
        for (let index = 0; index < 6; index++) {
          await turn(async () => {
            expect(await route(plain)).toBeUndefined();
            await route('claude "build the login page"');
          });
        }
        expect(notes()).toHaveLength(1);
        expect(wake).toHaveBeenCalledOnce();
      }
    });

    it("is settled by a playbook read alone", async () => {
      await turn(async () => {
        await route('claude "build the login page"');
        read();
      });
      expect(notes()).toHaveLength(0);
      expect(wake).not.toHaveBeenCalled();
    });
  });

  it("treats either slash spelling as the same card", async () => {
    await turn(() => {
      held.held(botId, threadId, "C:/cards/FIX.md", HOLD);
      held.launched(botId, CARD);
    }, true);
    expect(notes()).toHaveLength(0);
  });

  it("keeps the newest holds per bot and forgets a deleted bot", async () => {
    const card = (index: number) => `C:\\cards\\C${index}.md`;
    for (let index = 0; index <= 50; index++) held.held(botId, threadId, card(index), HOLD);
    held.held(botId, threadId, card(50), HOLD);
    expect(notes()).toHaveLength(51);
    held.held(botId, threadId, card(0), HOLD);
    expect(notes()).toHaveLength(52);
    held.forget(botId);
    held.held(botId, threadId, card(50), HOLD);
    expect(notes()).toHaveLength(53);
  });

  it("is wired to turn settle, playbook reads and bot delete", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const settle = source.slice(source.indexOf("providerReload.settled(event.threadId);"));
    expect(settle.indexOf("heldSpawns.settled(event.threadId);")).toBeGreaterThan(0);
    expect(settle.indexOf("heldSpawns.settled(event.threadId);")).toBeLessThan(settle.indexOf("workerTurns.settled(event.threadId);"));
    expect(settle.indexOf("workerTurns.settled(event.threadId);")).toBeLessThan(settle.indexOf("paneWake.settled();"));
    const read = source.slice(source.indexOf('path === "/api/internal/worker-playbook"'));
    expect(read.indexOf("heldSpawns.playbookRead(from.id,")).toBeGreaterThan(0);
    expect(read.indexOf("heldSpawns.playbookRead(from.id,")).toBeLessThan(read.indexOf("playbookGate.read("));
    expect(source).toContain("heldSpawns.forget(bot.id);");
  });
});
