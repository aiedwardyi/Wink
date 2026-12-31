// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setDraftAttachments } from "@/lib/drafts";
import { beginStartFlow, endStartFlows, patchStartFlow, startFlow } from "@/lib/start-flow";
import { StoreProvider, type Bot } from "@/state/store";

import { Composer } from "./Composer";

const bot: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: false, messages: [], modelSelection: { instanceId: "claude", model: "m" },
};
const picture = { kind: "image" as const, id: "img", path: "/tmp/cat.jpg", name: "cat.jpg", size: 3, mime: "image/jpeg" };
const paper = { kind: "file" as const, id: "doc", path: "/tmp/plan.pdf", name: "plan.pdf", size: 3, type: "application/pdf" };
const sign = () => startFlow(bot.threadId)?.sign;

let close: (() => Promise<void>) | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "not in this test" }, { status: 404 })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await close?.();
  close = undefined;
  endStartFlows();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  close = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Composer, { bot }))));
  return host;
}

it("asks to send the picture as long as it is attached, also after a reload", async () => {
  beginStartFlow(bot.threadId, "point");
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [picture]);
  const host = await open();
  expect(sign()).toBe("send");
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Remove image"]')!.click());
  expect(sign()).toBeUndefined();
});

it("leaves the line alone with another file, another line or a sign-in under way", async () => {
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [paper]);
  beginStartFlow(bot.threadId, "point");
  await open();
  expect(sign()).toBeUndefined();
  await close?.();
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [picture]);
  beginStartFlow(bot.threadId, "phone", { sign: "scan" });
  await open();
  expect(sign()).toBe("scan");
  await act(async () => beginStartFlow(bot.threadId, "point", { sign: "ai" }));
  expect(sign()).toBe("ai");
  await act(async () => patchStartFlow(bot.threadId, { sign: undefined }));
  expect(sign()).toBe("send");
});

it("asks for the photo as long as its upload failed", async () => {
  beginStartFlow(bot.threadId, "point");
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [{ kind: "upload", id: "up", name: "cat.jpg", size: 3, type: "image/jpeg", lastModified: 1, sent: 0, state: "failed" }]);
  await open();
  expect(sign()).toBeUndefined();
});

it("never waits for a send in the Windows app, where the line points at the screen", async () => {
  vi.stubGlobal("ogb", { platform: "win32" });
  beginStartFlow(bot.threadId, "point");
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [picture]);
  await open();
  expect(sign()).toBeUndefined();
});
