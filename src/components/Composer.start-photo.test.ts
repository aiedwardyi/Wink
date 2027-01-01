// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setDraftAttachments } from "@/lib/drafts";
import { I18nProvider } from "@/lib/i18n";
import { beginStartFlow, endStartFlows, patchStartFlow, startFlow } from "@/lib/start-flow";
import { appMakerId, makeLine } from "../../shared/app-maker";
import { StoreProvider, type Bot } from "@/state/store";

import { Composer } from "./Composer";

const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: false, messages: [], modelSelection: { instanceId: "claude", model: "m" },
};
const picture = { kind: "image" as const, id: "img", path: "/tmp/cat.jpg", name: "cat.jpg", size: 3, mime: "image/jpeg" };
const paper = { kind: "file" as const, id: "doc", path: "/tmp/plan.pdf", name: "plan.pdf", size: 3, type: "application/pdf" };
const sign = () => startFlow(nova.threadId)?.sign;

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

async function open(bot = nova) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  close = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Composer, { bot })))));
  return host;
}

it("asks to send the picture as long as it is attached, also after a reload", async () => {
  beginStartFlow(nova.threadId, "point");
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [picture]);
  const host = await open();
  expect(sign()).toBe("send");
  await act(async () => host.querySelector<HTMLElement>('[aria-label="Remove image"]')!.click());
  expect(sign()).toBeUndefined();
});

it("leaves the line alone with another file, another line or a sign-in under way", async () => {
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [paper]);
  beginStartFlow(nova.threadId, "point");
  await open();
  expect(sign()).toBeUndefined();
  await close?.();
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [picture]);
  beginStartFlow(nova.threadId, "phone", { sign: "scan" });
  await open();
  expect(sign()).toBe("scan");
  await act(async () => beginStartFlow(nova.threadId, "point", { sign: "ai" }));
  expect(sign()).toBe("ai");
  await act(async () => patchStartFlow(nova.threadId, { sign: undefined }));
  expect(sign()).toBe("send");
});

it("asks for the photo as long as its upload failed", async () => {
  beginStartFlow(nova.threadId, "point");
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [{ kind: "upload", id: "up", name: "cat.jpg", size: 3, type: "image/jpeg", lastModified: 1, sent: 0, state: "failed" }]);
  await open();
  expect(sign()).toBeUndefined();
});

it("never waits for a send in the Windows app, where the line points at the screen", async () => {
  vi.stubGlobal("ogb", { platform: "win32" });
  beginStartFlow(nova.threadId, "point");
  setDraftAttachments(localStorage, "bot:nova:thread-nova", [picture]);
  await open();
  expect(sign()).toBeUndefined();
});

const ideas = (pick: string, options: string[] = []) => ({
  ...nova,
  messages: [
    { id: "make", at: 1, role: "user", kind: "text", text: makeLine.en, sendId: appMakerId("scan-") },
    { id: "ideas", at: 2, role: "bot", kind: "options", card: { title: "Question", subtitle: "Which one?", options: [pick, "Timer", "Colors"], askUser: true } },
    { id: "pick", at: 3, role: "user", kind: "text", text: pick, answersCard: "ideas" },
    { id: "asks", at: 4, role: "bot", kind: "options", card: { title: "Question", subtitle: "What does your business do?", options, askUser: true } },
  ],
}) as Bot;
const addPhoto = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => /^(Add a photo|사진 추가)$/.test(button.textContent!));

it.each([["Pitch page: your coffee", "en", "Add a photo"], ["회사 소개: 원두", "ko", "사진 추가"]])("offers a photo with what it asks about the business (%s)", async (pick, locale, label) => {
  localStorage.setItem("omb-locale", locale);
  beginStartFlow(nova.threadId, "build");
  const host = await open(ideas(pick));
  await vi.waitFor(() => expect(addPhoto(host)?.textContent).toBe(label));
  const input = host.querySelector<HTMLInputElement>("input[type=file][multiple]")!;
  let accept: string | undefined;
  input.click = () => { accept = input.accept; };
  await act(async () => addPhoto(host)!.click());
  expect(accept).toBe("image/*");
});

const card = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-orbit-composer-frame] [data-box-question]");

it("is one card with the message box, with Menu, a fold and an X", async () => {
  beginStartFlow(nova.threadId, "build");
  const bot = ideas("Pitch page: your coffee");
  bot.messages[3]!.card!.subtitle = "What does your business do?\nIts name and one or two sentences are enough.";
  const host = await open(bot);
  const press = (name: string) => act(async () => card(host)!.querySelector<HTMLElement>(`[aria-label="${name}"]`)!.click());
  expect(host.querySelector("[data-question-body]")).toBeNull();
  expect([...card(host)!.querySelectorAll("p")].map((line) => line.textContent)).toEqual(["What does your business do?", "Its name and one or two sentences are enough."]);
  expect(host.querySelector("textarea")?.placeholder).toBe("Type your answer");
  const menu = await vi.waitFor(() => {
    const found = [...card(host)!.querySelectorAll("button")].find((button) => button.textContent === "Menu");
    expect(found).toBeDefined();
    return found!;
  });
  await press("Fold question");
  expect(card(host)!.querySelector("[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
  expect(card(host)!.querySelector("p")?.textContent).toBe("What does your business do?");
  await press("Expand question");
  expect(card(host)!.querySelector("[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
  const main = document.createElement("main");
  host.replaceWith(main);
  main.append(host);
  await act(async () => menu.click());
  expect(startFlow(nova.threadId)?.open).toBe(true);
  await press("Dismiss question");
  await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url, init]) => String(url).includes("/cards/asks") && String(init?.body).includes('"dismissed":true'))).toBe(true));
  main.remove();
});

it.each([
  ["without a start line", false, "Pitch page: your coffee"],
  ["about an app", true, "Pour timer"],
])("leaves every other typed question above the box (%s)", async (_, started, pick) => {
  if (started) beginStartFlow(nova.threadId, "build");
  const host = await open(ideas(pick));
  expect(card(host)).toBeNull();
  expect(host.querySelector("[data-question-body]")?.textContent).toContain("What does your business do?");
  expect(host.querySelector('[aria-label="Attach files"], [title^="Attach"]')).not.toBeNull();
});

it("offers no photo for an app, or under a question with choices", async () => {
  beginStartFlow(nova.threadId, "build");
  expect(addPhoto(await open(ideas("Pour timer")))).toBeUndefined();
  await close?.();
  expect(addPhoto(await open(ideas("Pitch page: your coffee", ["Yes", "No"])))).toBeUndefined();
});
