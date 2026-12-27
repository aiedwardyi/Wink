// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { Group, Message } from "@/state/store";
import { Transcript } from "./GroupView";

vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: [], instances: [], config: {} }, dispatch: () => undefined }), useStoreDispatch: () => () => undefined,
}));

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

it("opens a line's links from the folder its turn ran in", async () => {
  const line = (id: string, at: number, replyTurnId: string): Message =>
    ({ id, at, replyTurnId, role: "bot", kind: "text", text: "[memo](memo.txt)", from: { botId: "ann", name: "Ann", color: "teal" } });
  const messages = [line("old", 1, "t1"), line("running", 6, "t2"), line("new", 7, "t3")];
  const group = {
    id: "crew", name: "Crew", threadId: "chat", memberIds: ["ann"], messages, pinnedCwd: "C:\\after",
    tasks: [{ threadId: "chat", title: "", createdAt: 0, pinnedCwd: "C:\\after", leftFolders: [{ cwd: "C:\\before", until: 5, turns: ["t2"] }] }],
  } as unknown as Group;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(Transcript, {
    group, members: [], messages, transcript: messages, streamingMessage: null, dock: null, onReply: vi.fn(), onMessageMenu: vi.fn(), workers: [],
  }))));
  expect([...host.querySelectorAll("[title$='.txt']")].map((link) => link.getAttribute("title"))).toEqual(["C:\\before\\memo.txt", "C:\\before\\memo.txt", "C:\\after\\memo.txt"]);
});
