import "./ProfileFields.test-dom.ts";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import type { UsageBoard } from "@/lib/usage-board";

const chatAuth = vi.hoisted(() => ({ value: "login" as "login" | "key" }));

const board = {
  engines: [{
    engine: "gemini", base: "antigravity", mainId: "antigravity",
    accounts: [{ id: "antigravity", number: 1, nickname: null, name: "Gemini", main: true, signIn: "signed-out", coverage: "unknown", windows: [], observedAt: null,
      history: { fine: [], coarse: [] }, bots: [], workers: null }],
  }],
} as unknown as UsageBoard;

vi.mock("@/lib/use-usage-board", () => ({ useUsageBoard: () => ({ board }) }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { instances: [{ instanceId: "antigravity", driverKind: "antigravityAgent" }], config: { gemini: { configured: false, chatAuth: chatAuth.value } } } }),
}));

import { ChatPlanMeters } from "./ChatPlanMeters";

const status = (locale: "en" | "ko", mode: "login" | "key") => {
  applyLocale(locale);
  chatAuth.value = mode;
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(ChatPlanMeters, { windows: undefined, instanceId: "antigravity", now: 0, onOpenUsage: () => {} }));
  return host.querySelector("[data-meter-off]")?.textContent;
};

describe("Gemini chat status on a key", () => {
  it.each([["en", "Needs a key", "Signed out"], ["ko", "키 필요", "로그아웃됨"]] as const)("asks for a key, not a sign-in (%s)", (locale, key, login) => {
    expect(status(locale, "key")).toBe(key);
    expect(status(locale, "login")).toBe(login);
  });
});
