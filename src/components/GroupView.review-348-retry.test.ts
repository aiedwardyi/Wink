// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { turnEndStamp } from "../../server/stopped-reply";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import type { Action, Bot, Group, InstanceInfo, Message } from "@/state/store";
import { Transcript } from "./GroupView";
import * as stats from "@/lib/usage-stats";

const { dispatch, state } = vi.hoisted(() => ({
  dispatch: vi.fn<(action: Action) => void>(),
  state: { bots: [] as Bot[], instances: [] as InstanceInfo[], config: {}, routineRuns: [] },
}));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state, dispatch }), useStoreDispatch: () => dispatch,
}));

describe("Retry on a failed group turn", () => {
  const request: Message = { id: "q", at: 1, role: "user", kind: "text", text: "@B check the draft" };
  const from = { name: "B", botId: "B", color: "blue" as const };
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    localStorage.setItem("omb-locale", "en");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    state.bots = ["A", "B", "C"].map(name => ({
      id: name, name, color: "blue", threadId: "chat-" + name, messages: [], notifications: false,
      title: "", description: "", unread: false, modelSelection: { instanceId: "muse", model: "muse-ember-1.1", mode: "pinned" },
    }));
    state.instances = [{
      instanceId: "muse", displayName: "Meta Muse", driverKind: "museAgent", snapshot: { state: "available", authenticated: false },
      models: { default: "muse-ember-1.1", options: [] }, install: { signInCommand: "muse login" },
    } as InstanceInfo];
    dispatch.mockClear();
    root = createRoot(document.body.appendChild(document.createElement("div")));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    applyLocale("en");
    localStorage.clear();
    document.body.innerHTML = "";
  });

  async function show(messages: Message[], defaultResponder: Group["defaultResponder"]) {
    const group = { id: "crew", name: "Crew", threadId: "group-thread", messages, memberIds: ["A", "B", "C"], defaultResponder } as Group;
    await act(async () => root.render(createElement(I18nProvider, null, createElement(Transcript, {
      group, members: state.bots, messages, transcript: messages, streamingMessage: null, dock: null,
      workers: [], onReply: vi.fn(), onMessageMenu: vi.fn(),
    }))));
  }

  it.each([false, true])("keeps Retry after an engine exit, including a stamped failed reply (partial: %s)", async partial => {
    applyLocale("en");
    const reply = { id: "text", at: 2, role: "bot", kind: "text", from, text: "I'll check.", turnLineId: request.id } satisfies Message;
    const error = {
      id: "error", role: "bot", kind: "activity", at: 3, from, turnLineId: request.id,
      tool: { name: "error: museAgent exited before the turn completed", ok: false },
    } satisfies Message;
    const rows = partial ? [reply, error] : [error];
    const stamp = turnEndStamp(rows, { from, turnLineId: request.id, ask: false }, "failed");
    if (partial) expect(stamp).toEqual({ id: reply.id, patch: { turnEnd: true, askEnd: "failed" } });
    if (stamp) Object.assign(reply, stamp.patch);
    await show([request, ...rows], { kind: "mentions" });
    expect(document.body.textContent).toContain(request.text);
    const retry = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Retry");
    expect(retry, document.body.textContent ?? "").toBeDefined();
    const press = vi.spyOn(stats, "trackButton");
    await act(async () => retry!.click());
    expect(press).toHaveBeenCalledExactlyOnceWith("retry", error.id);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "sendGroup", text: request.text }));
  });
});
