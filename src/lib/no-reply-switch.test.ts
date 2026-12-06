import "../components/ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TurnPresence } from "@/components/TurnPresence";
import type { Action, Bot, ModelSelection } from "@/state/store";
import { switchAccount, switchFromNoReply, useNoReplySwitch } from "./no-reply-switch";

const main = vi.hoisted(() => ({ ok: true, calls: [] as string[][] }));
vi.mock("@/lib/usage-board-client", () => ({
  requestMain: vi.fn((engine: string, id: string, afterSave?: () => unknown, failed?: () => void) => {
    main.calls.push([engine, id]);
    if (main.ok) afterSave?.(); else failed?.();
  }),
}));

let root: Root;
let host: HTMLDivElement;
let control: ReturnType<typeof useNoReplySwitch> & { onRerunSettled?: () => void };
const bot: Bot = { id: "b1", threadId: "t1", name: "Test", title: "", description: "", color: "green", notifications: false, unread: false, modelSelection: { instanceId: "test", model: "test" }, messages: [] };

function Probe({ userId, busy, signal }: { userId: string; busy: boolean; signal: boolean }) {
  control = useNoReplySwitch({ ...bot, busy }, userId, signal);
  return createElement(TurnPresence, { avatar: null, visible: control.active || busy || signal, label: "Working" });
}

async function render(userId = "u1", busy = false, signal = false) {
  await act(async () => root.render(createElement(Probe, { userId, busy, signal })));
}

beforeEach(() => {
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("no reply switch transition", () => {
  it.each(["busy", "signal"])("clears permanently when the fork starts with %s", async (start) => {
    await render();
    const settled = control.onRerunSettled;
    await act(async () => control.onSwitching("saving"));
    expect(control.active).toBe(true);
    await act(async () => control.onSwitching("rerunning"));
    await render("u2", start === "busy", start === "signal");
    expect(control.active).toBe(false);
    await act(async () => settled?.());
    await render("u2");
    expect(control.active).toBe(false);
    await act(async () => vi.advanceTimersByTime(300));
    expect(host.querySelector(".turn-presence")).toBeNull();
    await render("u3", true, true);
    await render("u3");
    expect(control.active).toBe(false);
  });

  it("holds the fork-to-start gap, then clears a rerun that ended before busy was seen", async () => {
    await render();
    const settled = control.onRerunSettled;
    await act(async () => control.onSwitching("saving"));
    await act(async () => control.onSwitching("rerunning"));
    await render("u2");
    expect(control.active).toBe(true);
    expect(host.querySelector(".thinking-shimmer")).not.toBeNull();
    await act(async () => settled?.());
    expect(control.active).toBe(false);
    await act(async () => vi.advanceTimersByTime(300));
    expect(host.querySelector(".turn-presence")).toBeNull();
  });
});

describe("switch from a limit card", () => {
  const picked: ModelSelection = { instanceId: "claude", model: "claude-opus-5-5" };
  const limited: Bot = { ...bot, modelSelection: { instanceId: "codex", model: "gpt-6.1-terra" }, messages: [
    { id: "send", at: 1, role: "user", kind: "text", text: "keep going" },
    { id: "limit", at: 2, role: "bot", kind: "activity", tool: { name: "error: limit", usageLimit: { resetsAt: null } } },
  ] };

  function run(rerunIdle: boolean) {
    const actions: Action[] = [];
    const dispatch = vi.fn((action: Action) => {
      actions.push(action);
      if (action.type === "setModel") action.onApplied?.({ ...limited, modelSelection: picked });
    });
    switchFromNoReply(limited, picked, "send", [], () => false, dispatch, vi.fn(), vi.fn(), rerunIdle);
    return actions;
  }

  it("a pick sends the held line again on the new model", () => {
    expect(run(true).find((action) => action.type === "editMessage")).toMatchObject({ type: "editMessage", botId: "b1", messageId: "send", text: "keep going", expectedSelection: picked });
  });

  it("an idle no-reply pick only saves the model", () => {
    expect(run(false).map((action) => action.type)).toEqual(["setModel"]);
  });

  it("another account takes Main and the held line goes again once on the same model", () => {
    main.ok = true; main.calls = [];
    const actions: Action[] = [];
    const reload = vi.fn(); const fallback = vi.fn();
    switchAccount(limited, "codex", "codex-b", (action) => actions.push(action), vi.fn(), vi.fn(), reload, fallback);
    expect(main.calls).toEqual([["codex", "codex-b"]]);
    expect(actions).toEqual([expect.objectContaining({ type: "editMessage", botId: "b1", messageId: "send", text: "keep going", expectedSelection: limited.modelSelection })]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("a refused account move opens the picker instead of sending", () => {
    main.ok = false; main.calls = [];
    const actions: Action[] = [];
    const onSwitching = vi.fn(); const fallback = vi.fn();
    switchAccount(limited, "codex", "codex-b", (action) => actions.push(action), onSwitching, vi.fn(), vi.fn(), fallback);
    expect(actions).toEqual([]);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(onSwitching).toHaveBeenLastCalledWith(null);
  });
});
