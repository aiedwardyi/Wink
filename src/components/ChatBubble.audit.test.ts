// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bubble only needs a dispatch to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStoreDispatch: () => () => {} }));

import type { Message } from "@/state/store";
import { applyLocale } from "@/lib/i18n";
import { auditPrompt, githubPrompt } from "../../shared/github-prompt";
import { Bubble, versionProps } from "./ChatBubble";
import { paint, PLAYWRIGHT } from "./paint.test-dom";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => applyLocale("en"));

const url = "https://github.com/harbor-shop/harbor-shop/pull/128";

async function bubble(text: string) {
  const message: Message = { id: "m1", at: 1, role: "user", kind: "text", text };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await act(async () => root.render(createElement(Bubble, {
    botId: "b1", threadId: "t1", botName: "Bot", botFolder: undefined, hasMore: false, pinned: false, message,
    ...versionProps([message], message), editing: false, isLastBotText: false,
    onStartEdit: () => {}, onCancelEdit: () => {}, onSubmitEdit: () => {}, onReply: () => {}, onMessageMenu: () => {},
  })));
  return host;
}

it("shows an asked audit as the person's words and the pull request, its title as plain text", async () => {
  const title = "**Win** [now](https://evil.example) https://evil.example";
  const host = await bubble(auditPrompt("Audit this pull request", { number: 128, title, url }));
  const surface = host.querySelector("[data-orbit-message-content]")!;
  expect(surface.textContent).toBe(`Audit this pull request${title}#128`);
  expect([...surface.querySelectorAll("a")].map(link => [link.getAttribute("href"), link.target, link.rel])).toEqual([[url, "_blank", "noopener noreferrer"]]);
  expect(surface.querySelector("strong, details, pre")).toBeNull();
  expect(host.querySelector("[aria-label='Edit message']")).toBeNull();
});

it.each([
  ["en", "opened", "Pull request opened"],
  ["en", "deployment.failed", "Started by itself"],
  ["ko", "deployment.failed", "자동으로 시작됨"],
] as const)("shows a started task (%s, %s) as its words alone, why it started above them and the details behind that", async (locale, event, why) => {
  applyLocale(locale);
  const data = JSON.stringify({ event, url });
  const host = await bubble(githubPrompt("Look for risks", [{ event, data }]));
  expect(host.querySelector("[data-orbit-message-content]")!.textContent).toBe("Look for risks");
  const line = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect([line.textContent, line.getAttribute("aria-expanded"), host.textContent.includes(url)]).toEqual([why, "false", false]);
  await act(async () => line.click());
  expect([line.getAttribute("aria-expanded"), line.nextElementSibling!.textContent]).toEqual(["true", data]);
});

it("says why a task started without a button when nothing came with the start", async () => {
  const host = await bubble(githubPrompt("Look for risks", [{ event: "checks", data: "" }]));
  expect(host.textContent).toContain("Pull request checks finished");
  expect(host.querySelector("[aria-expanded]")).toBeNull();
});

it.skipIf(!PLAYWRIGHT).each([["astra", "right"], ["terminal", "left"]])("in %s keeps a started task, why it started and its open details whole on a phone, all on the %s", { timeout: 60_000 }, async (skin, side) => {
  const host = await bubble(githubPrompt("Look for risks", [{ event: "comment", data: JSON.stringify({ event: "comment", url, comment: "Why?".repeat(100) }) }]));
  const closed = host.innerHTML;
  await act(async () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click());
  const tab = await paint(`<div style="padding: 0 16px">${closed}${host.innerHTML}</div>`, { skin, viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  await tab.goto("http://wink.test/");
  await tab.evaluate(() => document.fonts.ready);
  const seen = await tab.$$eval("[data-orbit-message]", (messages: HTMLElement[]) => messages.map((message) => {
    const [words, why] = ["[data-orbit-message-content]", "button[aria-expanded]"].map((part) => message.querySelector(part)?.getBoundingClientRect());
    return {
      cut: [...message.querySelectorAll("*")].filter((part) => part.getBoundingClientRect().right > innerWidth - 15.5 || (getComputedStyle(part).overflowX !== "visible" && part.scrollWidth > part.clientWidth)).map((part) => part.className),
      sides: why && (["left", "right"] as const).filter((side) => Math.abs(why[side] - words![side]) < 1),
      at: Math.round(words!.left),
    };
  }));
  const whole = { cut: [], sides: [side], at: seen[0].at };
  expect(seen).toEqual([whole, whole]);
});
