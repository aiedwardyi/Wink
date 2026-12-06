// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { avatarShown, avatarsHydrated, retryAvatars } from "@/lib/avatar-keep";

import { BotAvatar, InitialsAvatar } from "./Avatar";

const PHOTO = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp";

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
  it("names only shown pictures from this origin, and only once the hydrate has landed", () => {
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: { postMessage } } });
    avatarShown(`${location.origin}${PHOTO}`);
    avatarShown("data:image/png;base64,AAAA");
    avatarShown("https://elsewhere.test/avatars/icon-31.png");
    expect(postMessage).not.toHaveBeenCalled();
    avatarsHydrated();
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces", paths: [PHOTO] });
    avatarShown(`${location.origin}/avatars/icon-31.png`);
    avatarShown(`${location.origin}${PHOTO}`);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces", paths: [PHOTO, "/avatars/icon-31.png"] });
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

  it("tries the profile picture again after the next hydrate", async () => {
    const img = await mount(createElement(InitialsAvatar, { initials: "E", imageUrl: PHOTO }));
    await act(async () => void img()!.dispatchEvent(new Event("error")));
    expect(img()).toBeNull();
    await act(async () => avatarsHydrated());
    expect(img()?.getAttribute("src")).toBe(PHOTO);
  });
});
