// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { syncChatLanguage } from "./chat-language";

const key = "t3code:client-settings:v1";
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("uses the resolved app language on first open and when it changes", () => {
  syncChatLanguage("ko");
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ language: "ko" });
  localStorage.setItem(key, JSON.stringify({ language: "ko", fontSizePrompt: 17, favorites: ["keep"] }));
  const write = vi.spyOn(Storage.prototype, "setItem");
  syncChatLanguage("ko");
  expect(write).not.toHaveBeenCalled();
  syncChatLanguage("en");
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ language: "en", fontSizePrompt: 17, favorites: ["keep"] });
});

it("leaves unreadable preferences alone and works without storage access", () => {
  localStorage.setItem(key, "{");
  syncChatLanguage("en");
  expect(localStorage.getItem(key)).toBe("{");
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("unavailable"); });
  expect(() => syncChatLanguage("ko")).not.toThrow();
});
