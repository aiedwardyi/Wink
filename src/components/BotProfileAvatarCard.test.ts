import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";
import * as attachments from "@/lib/composer-attachments";
import { I18nProvider } from "@/lib/i18n";
import { BotProfileAvatarCard } from "./BotProfileAvatarCard";

// SAFETY: the card reads only the avatar fields of Bot.
const uploaded = {
  id: "bot-1",
  name: "Friend",
  color: "green",
  mascotStyle: "icon-33",
  avatarUrl: "/api/attachments/abc-123.png",
  avatarCrop: "circle",
} as Bot;

const scrolled = vi.fn();

afterEach(() => {
  document.body.replaceChildren();
  scrolled.mockClear();
});

async function renderCard(bot: Bot, onPatch = vi.fn()) {
  HTMLElement.prototype.scrollIntoView = scrolled;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(I18nProvider, null, createElement(BotProfileAvatarCard, {
      bot,
      activeState: "idle",
      mascotMotion: null,
      onPatch,
    })));
  });
  return { host, root, onPatch };
}

describe("BotProfileAvatarCard", () => {
  it.each(["here", "on the phone"])("keeps a late photo without replacing the preset picked %s during upload", async (where) => {
    let finish!: (image: attachments.ImageAttachment) => void;
    const photo = new Promise<attachments.ImageAttachment>((resolve) => { finish = resolve; });
    const upload = vi.spyOn(attachments, "imageAttachmentFromFile").mockReturnValue(photo);
    const { host, root, onPatch } = await renderCard({ ...uploaded, avatarCrop: "mascot" });
    try {
      const input = host.querySelector("input")!;
      Object.defineProperty(input, "files", { value: [new File([], "new.png")] });
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
      const remote = where === "on the phone" ? { mascotStyle: "icon-50" as const } : {};
      if (where === "here") await act(async () => host.querySelector<HTMLButtonElement>('button[title="Wink geometric"]')!.click());
      else await act(async () => root.render(createElement(I18nProvider, null, createElement(BotProfileAvatarCard, {
        bot: { ...uploaded, ...remote, avatarCrop: "mascot" }, activeState: "idle", mascotMotion: null, onPatch,
      }))));
      await act(async () => finish({ kind: "image", id: "new", name: "new.png", path: "new.png", size: 1, mime: "image/png" }));
      expect(Object.assign({ avatarCrop: "mascot", ...remote }, ...onPatch.mock.calls.map(([patch]) => patch))).toEqual({
        mascotStyle: "icon-50", avatarUrl: "/api/attachments/new.png", avatarCrop: "mascot",
      });
    } finally {
      upload.mockRestore();
      await act(async () => root.unmount());
    }
  });

  it("keeps the preset grid open with an uploaded image, and a pick replaces it", async () => {
    const { host, root, onPatch } = await renderCard(uploaded);
    try {
      const presets = host.querySelectorAll<HTMLButtonElement>("button[aria-pressed]");
      expect(presets.length).toBeGreaterThan(0);
      expect([...presets].some((button) => button.getAttribute("aria-pressed") === "true")).toBe(false);
      expect(scrolled).not.toHaveBeenCalled();
      const geometric = host.querySelector<HTMLButtonElement>('button[title="Wink geometric"]');
      expect(geometric).not.toBeNull();
      await act(async () => geometric!.click());
      expect(onPatch).toHaveBeenCalledWith({ mascotStyle: "icon-50", avatarCrop: "mascot" });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
