import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { createHeldSpawns } from "./held-spawns.ts";
import { PANE_WAKE_DEBOUNCE_MS, paneNoteWaiting, PaneWakeScheduler } from "./pane-wake.ts";
import { createQuietEnd } from "./quiet-end.ts";
import { Store } from "./store.ts";

const CARD = "C:\\cards\\FIX.md";
const HOLD = `Held: ${CARD} is a fix card that names no change to undo. Fill ## Undo first. Then send the spawn again.`;

describe("held spawns", () => {
  let store: Store;
  let botId: string;
  let threadId: string;
  let live: Set<string>;
  let wake: ReturnType<typeof vi.fn>;
  let endTurn: ReturnType<typeof vi.fn>;
  let held: ReturnType<typeof createHeldSpawns>;
  let emit: (patch: Record<string, unknown>) => void;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new Store(() => ({ instanceId: "fake", model: "fake" }));
    ({ id: botId, threadId } = store.createBot());
    live = new Set();
    wake = vi.fn();
    endTurn = vi.fn(async () => {});
    const scheduler = new PaneWakeScheduler({
      enabled: () => true,
      busy: () => live.size > 0,
      hasNotes: (id) => paneNoteWaiting(store, botId, id),
      wake,
    });
    held = createHeldSpawns({
      live: (_bot, id) => live.has(id),
      messages: (id) => store.activePath(id),
      note: (bot, text) => {
        const { id } = store.appendMessage(threadId, { role: "bot", kind: "note", text });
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
  const turn = async (during: () => void) => {
    emit({ type: "turn.started" });
    during();
    quiet();
    emit({ type: "turn.completed", ok: true });
    await vi.advanceTimersByTimeAsync(PANE_WAKE_DEBOUNCE_MS);
  };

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
});
