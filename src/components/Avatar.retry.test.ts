// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { retryAvatars } from "@/lib/avatar-keep";

import { BotAvatar, InitialsAvatar } from "./Avatar";

const PHOTO = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp";
const OLD = "/api/attachments/223e4567-e89b-12d3-a456-426614174000.webp";
const OLDER = "/api/attachments/323e4567-e89b-12d3-a456-426614174000.webp";

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.ogb;
  document.body.innerHTML = "";
});

async function mount(element: ReactElement) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  await act(async () => createRoot(host).render(element));
  return () => host.querySelector("img");
}

/** A fresh page: its own named list, with `controller` as the service worker in charge. */
async function page(controller: { postMessage: ReturnType<typeof vi.fn> } | null) {
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller } });
  vi.resetModules();
  return import("@/lib/avatar-keep");
}

describe("pictures named to the service worker", () => {
  it("names only shown pictures from this origin, and only once the hydrate has landed", async () => {
    const postMessage = vi.fn();
    const keep = await page({ postMessage });
    keep.avatarShown(`${location.origin}${PHOTO}`);
    keep.avatarShown("data:image/png;base64,AAAA");
    keep.avatarShown("https://elsewhere.test/avatars/icon-31.png");
    expect(postMessage).not.toHaveBeenCalled();
    keep.avatarsInUse([PHOTO, null]);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces", paths: [PHOTO] });
    keep.avatarShown(`${location.origin}/avatars/icon-31.png`);
    keep.avatarShown(`${location.origin}${PHOTO}`);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces", paths: [PHOTO, "/avatars/icon-31.png"] });
  });

  it("names a bot's current photo, not the ones it replaced, so old photos never crowd it out", async () => {
    const postMessage = vi.fn();
    const keep = await page({ postMessage });
    keep.avatarsInUse([OLDER]);
    keep.avatarShown(OLDER);
    keep.avatarsInUse([OLD]);
    keep.avatarShown(OLD);
    keep.avatarsInUse([PHOTO]);
    keep.avatarShown(PHOTO);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces", paths: [PHOTO] });
  });

  it("keeps nothing where no service worker keeps pictures, as in the desktop app", async () => {
    const keep = await page(null);
    keep.avatarShown(PHOTO);
    const postMessage = vi.fn();
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { controller: { postMessage } } });
    keep.avatarsInUse([PHOTO]);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces", paths: [] });

    Object.defineProperty(window, "ogb", { configurable: true, value: {} });
    const desktop = await page({ postMessage });
    postMessage.mockClear();
    desktop.avatarShown(PHOTO);
    desktop.avatarsInUse([PHOTO]);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("tells the worker to drop the kept pictures on sign-out and names none after it", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("caches", { delete: async () => true });
    const keep = await page({ postMessage });
    keep.avatarShown(PHOTO);
    await keep.dropAvatars();
    expect(postMessage).toHaveBeenLastCalledWith({ type: "wink-faces-drop" });
    postMessage.mockClear();
    keep.avatarsInUse([PHOTO]);
    keep.avatarShown(OLD);
    expect(postMessage).not.toHaveBeenCalled();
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
    await act(async () => void img()!.dispatchEvent(new Event("error")));
    const failed = img();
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
