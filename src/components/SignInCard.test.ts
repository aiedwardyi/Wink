// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { applyLocale, I18nProvider, persistPreference, translate } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { ErrorRow } from "./ChatView";

function instance(snapshot: InstanceInfo["snapshot"]): InstanceInfo {
  // SAFETY: the sign-in rows read only these fields.
  return {
    instanceId: "codex",
    driverKind: "codex",
    displayName: "Codex",
    models: { default: "gpt-5.5", options: [] },
    snapshot,
    install: { login: { args: ["login"] }, signInCommand: "codex login" },
  } as InstanceInfo;
}

const row = (setupInstance: InstanceInfo, onRetry?: () => void) =>
  renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: "Codex is not signed in", setupInstance, onRetry })));

async function pendingCard(capture: { url?: string; inputGeneration?: number }) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ state: "pending", ...capture })));
  const host = document.createElement("div");
  await act(async () => createRoot(host).render(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: "Claude is not signed in.", signIn: true, bound: true,
      setupInstance: { ...instance({ state: "available", authenticated: true }), instanceId: "acct_3", displayName: "Studio", accountState: "stopped", loginState: "pending" } }))));
  return host;
}

it("shows a signed-out turn as a calm sign-in card, not a red error", () => {
  const html = row(instance({ state: "available", authenticated: false }));
  expect(html).toContain("data-sign-in-card");
  expect(html).toContain("Sign in to Codex");
  expect(html).toContain(">Sign In<");
  expect(html).not.toContain("danger");
  expect(html).not.toContain(">Codex is not signed in<");
});

it("flips to Retry once the engine is signed in", () => {
  const html = row(instance({ state: "available", authenticated: true }), () => {});
  expect(html).toContain("Codex is ready");
  expect(html).toContain("Retry");
  expect(html).not.toContain(">Sign In<");
  expect(html).not.toContain("danger");
});

const gemini = (snapshot: InstanceInfo["snapshot"]): InstanceInfo =>
  ({ ...instance(snapshot), instanceId: "gemini", driverKind: "antigravityAgent", displayName: "Gemini (Antigravity)" });
const signInRow = (snapshot: InstanceInfo["snapshot"]) => renderToStaticMarkup(createElement(I18nProvider, null,
  createElement(ErrorRow, { botId: "bot", message: "authentication failed or timed out", signIn: true, onRetry: () => {}, setupInstance: gemini(snapshot) })));

it("never says Sign in beside Connected: a sign-in error on an engine that is signed in by now offers Retry", () => {
  const html = signInRow({ state: "available", authenticated: true });
  expect(html).toContain("Gemini (Antigravity) is ready");
  expect(html).toContain("Retry");
  expect(html).not.toContain("Sign in to");
  expect(html).not.toContain("Connected");
});

it.each([["claude", "claudeAgent", "Claude"], ["codex", "codex", "Codex"], ["grok", "grokAgent", "Grok"], ["muse", "museAgent", "Muse"]])("keeps %s's sign-in error a sign-in card even once it reads signed in", (instanceId, driverKind, displayName) => {
  for (const authenticated of [true, false]) {
    const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(ErrorRow, { botId: "bot", message: `${displayName} is not signed in.`, signIn: true, onRetry: () => {},
      setupInstance: { ...instance({ state: "available", authenticated }), instanceId, driverKind, displayName, install: { login: { args: ["login"] }, signInCommand: `${instanceId} login` } } })));
    expect(html).toContain(`Sign in to ${displayName}`);
    expect(html).toContain("Retry");
    expect(html).not.toContain(`${displayName} is ready`);
  }
});

it.each([false, undefined])("offers Sign In for a sign-in error while the engine does not read signed in: %s", (authenticated) => {
  const html = signInRow({ state: "available", authenticated });
  expect(html).toContain("Sign in to Gemini (Antigravity)");
  expect(html).toContain(">Sign In<");
  expect(html).toContain("Retry");
  expect(html).not.toContain("Connected");
});

it.each([
  ["Google's AI service is off", "Agent Platform API has not been used in project atlas-notes-4127 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/aiplatform.googleapis.com/overview?project=atlas-notes-4127 then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.",
    "https://console.developers.google.com/apis/api/aiplatform.googleapis.com/overview?project=atlas-notes-4127", ["Turn on Google's AI service for this project.", "Open Link"], ["이 프로젝트에서 Google AI 서비스를 켜야 해요.", "링크 열기"]],
  ["the account can't use Antigravity", "This account is not eligible for Antigravity. Please verify your account in your browser to continue: https://accounts.google.com/signin/continue?sarp=1",
    "https://accounts.google.com/signin/continue?sarp=1", ["This account can't use Antigravity.", "Verify your account"], ["이 계정으로는 Antigravity를 사용할 수 없어요.", "계정 인증하기"]],
] as const)("says that %s in plain words, with Google's link as a button, its own line in Details, and Retry", (_name, message, link, english, korean) => {
  for (const [locale, [words, open]] of [["en", english], ["ko", korean]] as const) {
    applyLocale(locale);
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(ErrorRow, { botId: "bot", botName: "Eddie", message, accountRefused: true, onRetry: () => {} }));
    applyLocale("en");
    const details = host.querySelector("details");
    details?.remove();
    expect(host.textContent).toBe(`${words}${open} ${translate(locale, "composer.retry")}`);
    expect(host.querySelector("a")?.getAttribute("href")).toBe(link);
    expect(details?.textContent).toContain(message);
    expect(host.querySelector("[data-sign-in-card]")).toBeNull();
  }
});

it("keeps the install card in the error box while the CLI is missing", () => {
  const html = row(instance({ state: "unavailable" }));
  expect(html).not.toContain("data-sign-in-card");
  expect(html).toContain("border-hairline/50 bg-inset");
});

it("keeps a bound sign-out card until that account is ready, then offers Retry", () => {
  const bound = (partial: Partial<InstanceInfo>) => renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: "Claude is not signed in.", signIn: true, bound: true, onRetry: () => {},
      setupInstance: { ...instance({ state: "available", authenticated: true }), instanceId: "acct_3", displayName: "Studio", ...partial } })));
  const stopped = bound({ accountState: "stopped" });
  expect(stopped).toContain("Studio is signed out");
  expect(stopped).toContain(">Sign In Again<");
  expect(stopped).not.toContain("Retry");
  const ready = bound({ accountState: "ready" });
  expect(ready).toContain("Studio is ready");
  expect(ready).toContain("Retry");
  expect(ready).not.toContain("Sign In Again");
});

it("puts Retry left of Sign In on one row, and leaves the card alone without onRetry", () => {
  const card = (onRetry?: () => void) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(I18nProvider, null,
      createElement(ErrorRow, { botId: "bot", message: "Codex is not signed in", signIn: true, onRetry,
        setupInstance: instance({ state: "available", authenticated: false }) })));
    return host.querySelector<HTMLElement>("[data-sign-in-card] > :last-child > :first-child")!;
  };
  const group = card(() => {});
  expect(Array.from(group.children, (el) => el.textContent)).toEqual(["Retry", "Sign In"]);
  expect(group.className).toContain("items-center");
  expect(group.className).not.toContain("flex-col");
  expect(Array.from(card().children, (el) => el.textContent)).toEqual(["Sign In"]);
});

it("stacks the computer-only instruction under the text instead of squeezing it beside", () => {
  const original = window.matchMedia;
  window.matchMedia = (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  const html = renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(ErrorRow, { botId: "bot", message: "Claude is not signed in.", signIn: true, bound: true,
      setupInstance: { ...instance({ state: "available", authenticated: true }), instanceId: "acct_3", displayName: "Studio", accountState: "stopped" } })));
  window.matchMedia = original;
  const host = document.createElement("div");
  host.innerHTML = html;
  const card = host.querySelector("[data-sign-in-card]")!;
  expect(card.textContent).toContain("Sign in on computer");
  expect(card.className).toContain("flex-wrap");
  expect(card.lastElementChild!.className).toContain("basis-full");
});

it("gives the sign-in code input room for its whole placeholder", async () => {
  const host = await pendingCard({ inputGeneration: 1 });
  expect(host.querySelector("input[type=password]")!.className).toContain(" w-60 ");
});

it("keeps the open sign-in row beside the text and wraps it under only when the title no longer fits", async () => {
  const host = await pendingCard({ inputGeneration: 1, url: "https://example.test/login" });
  const card = host.querySelector("[data-sign-in-card]")!;
  const row = card.querySelector("[data-sign-in-open]")!;
  const text = card.children[1] as HTMLElement;
  const slot = card.lastElementChild as HTMLElement;
  expect(row.querySelector("input[type=password]")).not.toBeNull();
  expect(slot.contains(row)).toBe(true);
  // wraps (right-aligned) only when the text's own width plus the row no longer fit
  expect(card.className).toContain("[data-sign-in-open]");
  expect(card.className).toContain("flex-wrap");
  expect(text.className).toContain("in-[[data-sign-in-card]:has([data-sign-in-open])]:basis-52");
  expect(slot.className).toContain("has-[[data-sign-in-open]]:ml-auto");
  expect(slot.className).toContain("has-[[data-sign-in-open]]:max-w-full");
  // never forced onto its own line: that would leave a gap beside the text on wide cards
  expect(slot.className).not.toContain("[data-sign-in-open]]:basis-full");
  expect(row.className).toContain("items-end");
});

it("says sign in with your browser under the title while the code row shows, not beside it", async () => {
  vi.stubGlobal("localStorage", window.localStorage);
  for (const [locale, line, help] of [["en", "Sign in with your browser", "Sign in, then send your message again."], ["ko", "브라우저로 로그인하세요", "로그인한 뒤 메시지를 다시 보내세요."]] as const) {
    persistPreference(locale);
    const host = await pendingCard({ inputGeneration: 1, url: "https://example.test/login" });
    const card = host.querySelector("[data-sign-in-card]")!;
    const row = card.querySelector("[data-sign-in-open]")!;
    expect(row.hasAttribute("data-sign-in-code"), locale).toBe(true);
    expect(row.textContent, locale).not.toContain(line);
    const [shown, swapped] = Array.from((card.children[1] as HTMLElement).querySelectorAll("p"));
    expect(shown!.textContent).toBe(help);
    expect(shown!.className).toContain("in-[[data-sign-in-card]:has([data-sign-in-code])]:hidden");
    expect(swapped!.textContent).toBe(line);
    expect(swapped!.className).toContain("in-[[data-sign-in-card]:has([data-sign-in-code])]:block");
  }
  persistPreference("en");
});
