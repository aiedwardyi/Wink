// @vitest-environment happy-dom
// Keys go to whatever has the focus: none may fall between the first sheet and the chat it opens.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { botDraftId, getDraft } from "@/lib/drafts";
import { StoreProvider, useStore, type Bot } from "@/state/store";
import { ChatView } from "./ChatView";
import { CreateBotSheet } from "./CreateBotSheet";

let stream: { onopen?: () => void; onmessage?: (event: { data: string; lastEventId: string }) => void };
let host: HTMLDivElement;
let root: Root;
const mira: Bot = {
  id: "mira", threadId: "t-mira", name: "Mira", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "m" }, messages: [],
};
const tell = (frame: object) => act(async () => stream.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));

function App({ fades }: { fades: boolean }) {
  const bot = useStore().state.bots[0];
  return createElement("div", null,
    bot && createElement(ChatView, { bot }),
    (fades || !bot) && createElement(CreateBotSheet, { required: true, closing: Boolean(bot) }));
}

async function press(letters: string) {
  for (const letter of letters) {
    const box = document.activeElement as HTMLTextAreaElement;
    if (box.tagName !== "TEXTAREA" || box.closest("[inert]")) continue;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, box.value + letter);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}

/** Presses the button; the bot is there once the returned answer is given. */
async function submit(fades: boolean) {
  let made = (_answer: Response) => {};
  const answer = new Promise<Response>((done) => { made = done; });
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    url === "/api/bots" && init?.method === "POST" ? answer
      : url.startsWith("/api/bots?") ? Promise.resolve(Response.json({ bots: [], groups: [], computerControl: {} }))
        : url.includes("/about-you") ? Promise.resolve(Response.json({})) : new Promise(() => {}));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(App, { fades }))));
  await act(async () => stream.onopen!());
  await tell({ kind: "hello", resumed: false, cursor: "c1" });
  await act(async () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  return () => act(async () => made(Response.json({ bot: mira })));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", class { onopen?: () => void; constructor() { stream = this; } close() {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each([
  ["answer", true], ["answer", false], ["event", true], ["event", false],
] as const)("keeps every letter when the bot's %s opens its chat, sheet fades: %s", async (first, fades) => {
  const reply = await submit(fades);
  await press("hi ");
  if (first === "answer") await reply();
  else await tell({ kind: "bot", bot: mira });
  await press("the");
  if (first === "event") await reply();
  await press("re");
  expect(host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!.value).toBe("hi there");
});

it.each([true, false])("keeps the first words for the bot just made when another window's bot shows first, sheet fades: %s", async (fades) => {
  const reply = await submit(fades);
  await press("hi there");
  await tell({ kind: "bot", bot: { ...mira, id: "other", threadId: "t-other", name: "Elsewhere" } });
  expect(getDraft(localStorage, botDraftId("other", "t-other"))).toBe("");
  await reply();
  expect([getDraft(localStorage, botDraftId("mira", "t-mira")), getDraft(localStorage, botDraftId("other", "t-other"))]).toEqual(["hi there", ""]);
});
