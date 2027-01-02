// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { dropAvatars, FACE_CACHE, keepFaces, retryAvatars } from "@/lib/avatar-keep";

import { BotAvatar, botFace, InitialsAvatar } from "./Avatar";

const PHOTO = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp";
const OLD = "/api/attachments/223e4567-e89b-12d3-a456-426614174000.webp";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

async function mount(element: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () => createRoot(host).render(element));
  return () => host.querySelector("img");
}

describe("pictures named to the service worker", () => {
  function worker() {
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: { postMessage } } });
    return postMessage;
  }

  it("names this origin's bot and profile pictures, and nothing else", () => {
    const postMessage = worker();
    keepFaces([`${location.origin}${PHOTO}`, "/avatars/icon-31.png", "data:image/png;base64,AAAA", "https://elsewhere.test/avatars/icon-31.png", "/api/bots", null, undefined]);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces", paths: [PHOTO, "/avatars/icon-31.png"] });
  });

  it("names the photo a bot shows, not one it kept under a stock icon", () => {
    expect(botFace({ name: "Scout", color: "blue", avatarUrl: PHOTO, avatarCrop: "circle" })).toBe(PHOTO);
    expect(botFace({ name: "Scout", color: "blue", avatarUrl: OLD, avatarCrop: "mascot", mascotStyle: "icon-31" })).toMatch(/^\/avatars\/.+/);
    expect(botFace({ name: "Scout", color: "blue", avatarUrl: OLD, avatarCrop: "mascot" })).not.toBe(OLD);
  });

  it("tells the worker to drop the kept pictures on sign-out", async () => {
    const postMessage = worker();
    const deleted: string[] = [];
    vi.stubGlobal("caches", { delete: async (name: string) => (deleted.push(name), true) });
    await dropAvatars();
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces-drop" });
    expect(deleted).toEqual([FACE_CACHE]);
  });
});

describe("a picture that failed to load", () => {
  it("tries the bot's picture again once the PC answers", async () => {
    const img = await mount(createElement(BotAvatar, { bot: { name: "Scout", color: "blue", avatarUrl: PHOTO, avatarCrop: "circle" } }));
    expect(img()?.getAttribute("src")).toBe(PHOTO);
    await act(async () => void img()!.dispatchEvent(new Event("error")));
    expect(img()?.getAttribute("src")).not.toBe(PHOTO);
    await act(async () => retryAvatars());
    expect(img()?.getAttribute("src")).toBe(PHOTO);
  });

  it("tries a stock icon again once the PC answers", async () => {
    const img = await mount(createElement(BotAvatar, { bot: { name: "Scout", color: "blue" } }));
    const logo = img()!.getAttribute("src");
    expect(logo).toContain("icon-35");
    const failed = img();
    await act(async () => void img()!.dispatchEvent(new Event("error")));
    // the browser does not ask again until the PC answers
    expect(img()).toBe(failed);
    await act(async () => retryAvatars());
    expect(img()).not.toBe(failed);
    expect(img()?.getAttribute("src")).toBe(logo);
  });

  it("tries the profile picture again after the next hydrate", async () => {
    const img = await mount(createElement(InitialsAvatar, { initials: "E", imageUrl: PHOTO }));
    await act(async () => void img()!.dispatchEvent(new Event("error")));
    expect(img()).toBeNull();
    await act(async () => retryAvatars());
    expect(img()?.getAttribute("src")).toBe(PHOTO);
  });
});
