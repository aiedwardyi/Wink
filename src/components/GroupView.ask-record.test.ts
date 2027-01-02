// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { askEndLine } from "../../shared/ask-end";
import { applyLocale, I18nProvider, translate } from "@/lib/i18n";
import type { Action, Bot, Group, InstanceInfo, Message } from "@/state/store";
import { Transcript } from "./GroupView";

const { dispatch, state } = vi.hoisted(() => ({
  dispatch: vi.fn<(action: Action) => void>(),
  state: { bots: [] as Bot[], instances: [] as InstanceInfo[], config: {}, routineRuns: [] },
}));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state, dispatch }), useStoreDispatch: () => dispatch,
}));

const ask: Message = {
  id: "q1",
  role: "bot",
  kind: "options",
  at: 1,
  card: { title: "Your bot has a question", subtitle: "Prod or staging?", options: ["Prod", "Staging"], askUser: true },
};
const reply: Message = { id: "u1", role: "user", kind: "text", at: 2, text: "Staging" };

describe("GroupView ask records", () => {
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await act(async () => root?.unmount());
    root = null;
    document.body.innerHTML = "";
  });

  it("reads the shown transcript, not the live room, for a card in a jump window", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const group = { id: "room-1", name: "Room", threadId: "t1", messages: [] } as unknown as Group;
    await act(async () =>
      root!.render(
        createElement(
          I18nProvider,
          null,
          createElement(Transcript, {
            group,
            members: [],
            messages: [ask, reply],
            transcript: [ask, reply],
            streamingMessage: null,
            dock: null,
            onReply: () => undefined,
            onMessageMenu: () => undefined,
            workers: [],
          }),
        ),
      ),
    );
    expect(host.querySelector("[data-ask-user-record]")?.getAttribute("data-ask-user-record")).toBe("answered");
  });
});

describe("group post cards", () => {
  const oldRequest = "@B add one more row to the table";
  const handoff = "@B please check this";
  const from = (name: string) => ({ name, botId: name, color: "blue" as const });
  const posted: Message = { id: "post", at: 3, role: "bot", kind: "text", from: from("A"), text: handoff };
  const previous: Message[] = [
    { id: "old", at: 1, role: "user", kind: "text", text: oldRequest },
    { id: "done", at: 2, role: "bot", kind: "text", from: from("B"), text: "Row added.", turnLineId: "old", turnEnd: true },
  ];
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

  const rules = [{ kind: "member", botId: "C" }, { kind: "everyone" }, { kind: "mentions" }] as const;
  it.each(rules)("Retry on B's sign-in failure after A posts never repeats completed work under $kind", async rule => {
    applyLocale("en");
    const error: Message = {
      id: "auth", role: "bot", kind: "activity", at: 4, from: from("B"), turnLineId: "old",
      tool: { name: "error: Muse CLI is not signed in — run `muse login` in a terminal and complete the browser sign-in", signIn: true, ok: false },
    };
    await show([...previous, posted, error], rule);
    expect(document.body.textContent).toContain(handoff);
    const retry = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Retry");
    if (retry) await act(async () => retry.click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "sendGroup", text: handoff, threadId: "group-thread", pasted: [[0, 0]] }));
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "sendGroup", text: oldRequest }));
  });

  it.each(["en", "ko"] as const)("describes a stopped handoff as cancelled in %s", async locale => {
    localStorage.setItem("omb-locale", locale);
    applyLocale(locale);
    const notice: Message = {
      id: "stop", role: "bot", kind: "activity", at: 4, from: from("B"),
      tool: { name: "error: " + askEndLine("cancelled", "B"), ok: false },
    };
    await show([posted, notice], { kind: "mentions" });
    expect(document.documentElement.lang).toMatch(new RegExp("^" + locale));
    expect(document.body.textContent).toContain(handoff);
    expect(document.body.textContent).toContain(translate(locale, "askEnd.youStopped"));
    expect(document.body.textContent).not.toContain(translate(locale, "errors.unfinished", { bot: "B" }));
  });
});
