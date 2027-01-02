// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- a line only needs a dispatch and an empty store to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStore: () => ({ state: { bots: [], instances: [], config: {} }, dispatch: () => {} }), useStoreDispatch: () => () => {} }));

import { I18nProvider } from "@/lib/i18n";
import type { Group, Message } from "@/state/store";
import { Bubble, versionProps } from "./ChatBubble";
import { Transcript } from "./GroupView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const line = (path: string): Message => ({ id: "m2", at: 1, role: "bot", kind: "text", text: `[report](${path})`, from: { botId: "b1", name: "Bot", color: "teal" } });
// SAFETY: the transcript reads only these fields of a group.
const group = { id: "g1", name: "Team", threadId: "t1", memberIds: [], messages: [] } as unknown as Group;
const bubble = (message: Message) => createElement(Bubble, {
  botId: "b1", threadId: "t1", botName: "Bot", botFolder: undefined, hasMore: false, pinned: false, message,
  ...versionProps([message], message), editing: false, isLastBotText: false,
  onStartEdit: () => {}, onCancelEdit: () => {}, onSubmitEdit: () => {}, onReply: () => {}, onMessageMenu: () => {},
});
const inGroup = (message: Message) => createElement(Transcript, {
  group, members: [], messages: [message], transcript: [message], streamingMessage: null, dock: null, onReply: () => {}, onMessageMenu: () => {}, workers: [],
});

async function named(app: boolean, view: ReactElement): Promise<string[]> {
  vi.unstubAllGlobals();
  const urls: string[] = [];
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return Response.json({ error: "not found" }, { status: 404 });
  }));
  if (app) vi.stubGlobal("ogb", { openFile: vi.fn().mockRejectedValue(new Error("That file no longer exists")) });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, view)));
  const link = host.querySelector<HTMLElement>("[data-file-link], [data-show-card]");
  if (app) await act(async () => link!.click());
  await act(async () => root.unmount());
  return urls.filter((url) => new URL(url, "http://x").searchParams.get("row") === "m2");
}

it.each([
  ["a chat", bubble, "C:/a/report.txt"], ["a chat's file card", bubble, "C:/a/report.pdf"],
  ["a group", inGroup, "C:/a/report.txt"], ["a group's file card", inGroup, "C:/a/report.pdf"],
] as const)("asks which PC has a file by the line it was tapped in, in %s", async (_where, view, path) => {
  const asks = `/api/threads/t1/linked-file?path=${encodeURIComponent(path)}&row=m2`;
  expect(await named(true, view(line(path)))).toEqual([asks]);
  expect(await named(false, view(line(path)))).toEqual([asks]);
});
