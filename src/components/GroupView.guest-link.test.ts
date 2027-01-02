// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import type { Group, Message } from "@/state/store";
import { deferred } from "../../server/testing/fragile";
import { friendHelloId } from "../../shared/visitors";
import { Transcript } from "./GroupView";

vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { bots: [], instances: [], config: {} }, dispatch: vi.fn() }),
  useStoreDispatch: () => vi.fn(),
}));

const copied = vi.fn();
let root: ReturnType<typeof createRoot>;

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  window.removeEventListener("orbit:guest-link-copied", copied);
  vi.unstubAllGlobals();
});

it("ignores taps until the clipboard settles and allows another copy after failure", async () => {
  const link = deferred<void>();
  const write = deferred<void>();
  const writeText = vi.fn().mockReturnValueOnce(write.promise);
  const read = vi.fn(async () => {
    await link.promise;
    return Response.json({ url: "https://wink.test/join", guests: [] });
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("fetch", (url: string) => url.endsWith("/guest-link") ? read() : Promise.resolve(Response.json({})));
  window.addEventListener("orbit:guest-link-copied", copied);
  const messages: Message[] = [{
    id: "b1", role: "bot", kind: "text", at: 1, text: "We're in!",
    from: { botId: "bot-1", name: "Mira", color: "blue" }, roomEntryId: friendHelloId("r1"),
  }];
  const group: Group = {
    id: "g", name: "Room", threadId: "t", hosted: { roomId: "r1" }, visitors: { since: 1, here: 1 }, memberIds: [], messages,
    defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1,
  };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = () => act(async () => root.render(createElement(I18nProvider, null, createElement(Transcript, {
    group, messages, transcript: messages, members: [], workers: [], streamingMessage: null, dock: null, onReply: vi.fn(), onMessageMenu: vi.fn(),
  }))));
  const copy = () => document.querySelector<HTMLButtonElement>(".orbit-question-card button")!.click();
  await show();
  await act(async () => { copy(); copy(); });
  await act(async () => root.render(null));
  await show();
  await act(async () => copy());
  await act(async () => link.resolve());
  await act(async () => copy());
  await act(async () => write.reject(new Error("Clipboard unavailable")));
  expect.soft(read).toHaveBeenCalledTimes(1);
  expect.soft(writeText).toHaveBeenCalledTimes(1);
  expect.soft(copied).not.toHaveBeenCalled();
  await act(async () => copy());
  expect(read).toHaveBeenCalledTimes(2);
  expect(writeText).toHaveBeenLastCalledWith("https://wink.test/join");
  expect(copied).toHaveBeenCalledTimes(1);
});
