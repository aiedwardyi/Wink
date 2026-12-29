import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  APP_NOTIFY_ICON,
  BOT_AVATAR_ASSETS,
  BOT_AVATAR_IDS,
  BOT_AVATAR_LABELS,
  BOT_AVATAR_PICKER_ORDER,
  botAvatarAssetPath,
  botAvatarChoiceSchema,
  botAvatarProfile,
  botAvatarCropSchema,
  botAvatarUrlFromStoredPath,
  botAvatarUrlSchema,
  botNotifyIconPath,
  DEFAULT_MASCOT_STYLE,
  EXTENDED_BOT_AVATAR_IDS,
  LATER_AVATAR_IDS,
  MASCOT_STYLE_ASSETS,
  MASCOT_STYLES,
  mascotStyleFromColor,
  mascotStyleSchema,
  nextWinkAvatar,
  WINK_ICON_IDS,
  resolveBotAvatarChoice,
  resolveMascotStyle,
} from "../shared/bot-avatar.ts";

describe("bot avatar profile schema", () => {
  it("accepts the four supported display shapes", () => {
    for (const crop of ["mascot", "circle", "rounded", "square"]) {
      expect(botAvatarCropSchema.parse(crop)).toBe(crop);
    }
    expect(botAvatarCropSchema.safeParse("hexagon").success).toBe(false);
  });

  it("only accepts app-owned raster attachments", () => {
    expect(botAvatarUrlSchema.parse("/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp"))
      .toContain("/api/attachments/");
    for (const value of [
      "https://tracker.example/avatar.png",
      "/api/attachments/avatar.svg",
      "/api/attachments/../../config.json",
      "data:image/png;base64,abc",
    ]) {
      expect(botAvatarUrlSchema.safeParse(value).success).toBe(false);
    }
  });

  it("turns a saved attachment path into a safe serving URL", () => {
    expect(botAvatarUrlFromStoredPath("/tmp/attachments/abc-123.png"))
      .toBe("/api/attachments/abc-123.png");
    expect(botAvatarUrlFromStoredPath("C:\\data\\attachments\\abc-123.jpg"))
      .toBe("/api/attachments/abc-123.jpg");
    expect(botAvatarUrlFromStoredPath("/tmp/attachments/avatar.svg")).toBeNull();
  });

  it("falls back safely for malformed persisted data", () => {
    expect(botAvatarProfile({ avatarUrl: "https://example.test/pixel.png", avatarCrop: "round" }))
      .toEqual({ avatarCrop: "mascot", mascotStyle: "peach" });
  });

  it("names squircle as the stored default for new bots", () => {
    expect(DEFAULT_MASCOT_STYLE).toBe("squircle");
  });
});

describe("mascot style ids", () => {
  it("names the approved static styles", () => {
    expect(MASCOT_STYLES).toEqual([
      "peach",
      "teal",
      "lavender",
      "coral",
      "squircle",
      "circle",
      "pill",
    ]);
    for (const style of MASCOT_STYLES) {
      expect(mascotStyleSchema.parse(style)).toBe(style);
      expect(MASCOT_STYLE_ASSETS[style]).toMatch(new RegExp(`${style}\\.svg$`));
    }
    expect(mascotStyleSchema.safeParse("arrow-head").success).toBe(false);
    expect(mascotStyleSchema.safeParse("cursor").success).toBe(false);
  });

  it("keeps sixty-eight stable artwork ids and offers Wink, brand, engine, then planet and helmet icons", () => {
    expect(BOT_AVATAR_IDS).toEqual(Array.from({ length: 68 }, (_, index) => `icon-${String(index + 1).padStart(2, "0")}`));
    expect(BOT_AVATAR_PICKER_ORDER).toEqual([...WINK_ICON_IDS, ...BOT_AVATAR_IDS.slice(49, 58), ...BOT_AVATAR_IDS.slice(44, 49), ...BOT_AVATAR_IDS.slice(58)]);
    expect([...EXTENDED_BOT_AVATAR_IDS]).toEqual(BOT_AVATAR_IDS.slice(35));
    expect(LATER_AVATAR_IDS, "1.0.361 reads these and no others: give newer pictures an ending of their own, and add it where profile-sync.ts, drive-mirror.ts and google-sync.ts list the endings")
      .toEqual({ style: BOT_AVATAR_IDS.slice(35, 58), look: BOT_AVATAR_IDS.slice(58, 68) });
    for (const id of BOT_AVATAR_IDS) {
      expect(botAvatarChoiceSchema.parse(id)).toBe(id);
      expect(BOT_AVATAR_ASSETS[id]).toMatch(new RegExp(`^${id}-`));
      expect(BOT_AVATAR_LABELS[id]).toBeTruthy();
      expect(botAvatarAssetPath(id)).toBe(`/avatars/${BOT_AVATAR_ASSETS[id]}`);
    }
  });

  it("offers the brand winks right after the Wink icons, bundled", () => {
    const brand = ["icon-50", "icon-51", "icon-52", "icon-53", "icon-54", "icon-55", "icon-56", "icon-57", "icon-58"] as const;
    expect(BOT_AVATAR_PICKER_ORDER.slice(WINK_ICON_IDS.length, WINK_ICON_IDS.length + brand.length)).toEqual(brand);
    expect(brand.slice(3).map((id) => BOT_AVATAR_LABELS[id])).toEqual(["Wink neon", "Wink arcade", "Wink gold", "Wink circuit", "Wink glass", "Wink sakura"]);
    for (const id of brand) {
      expect(EXTENDED_BOT_AVATAR_IDS.has(id)).toBe(true);
      expect(existsSync(new URL(`../public${botAvatarAssetPath(id)}`, import.meta.url))).toBe(true);
    }
  });

  it("hides the job icons from the picker but still renders bots that use them", () => {
    for (const id of ["icon-37", "icon-38", "icon-39", "icon-40", "icon-41", "icon-42", "icon-43", "icon-44"] as const) {
      expect(BOT_AVATAR_PICKER_ORDER).not.toContain(id);
      expect(botAvatarProfile({ mascotStyle: id, color: "red" }).mascotStyle).toBe(id);
      expect(existsSync(new URL(`../public${botAvatarAssetPath(id)}`, import.meta.url))).toBe(true);
    }
  });

  it("preserves fixed artwork through profile resolution", () => {
    expect(resolveBotAvatarChoice("icon-11", "red")).toBe("icon-11");
    expect(botAvatarProfile({ mascotStyle: "icon-11", color: "red" })).toEqual({
      avatarCrop: "mascot",
      mascotStyle: "icon-11",
    });
  });

  it("maps existing arrow-head colors onto a cute style without rewriting the profile", () => {
    expect(mascotStyleFromColor("red")).toBe("peach");
    expect(mascotStyleFromColor("orange")).toBe("peach");
    expect(mascotStyleFromColor("yellow")).toBe("peach");
    expect(mascotStyleFromColor("green")).toBe("teal");
    expect(mascotStyleFromColor("teal")).toBe("teal");
    expect(mascotStyleFromColor("cyan")).toBe("teal");
    expect(mascotStyleFromColor("blue")).toBe("lavender");
    expect(mascotStyleFromColor("purple")).toBe("lavender");
    expect(mascotStyleFromColor("pink")).toBe("coral");
    expect(mascotStyleFromColor("coral")).toBe("coral");
    expect(mascotStyleFromColor("white")).toBe("peach");
    expect(mascotStyleFromColor("black")).toBe("peach");
    expect(mascotStyleFromColor("gray")).toBe("peach");
    expect(mascotStyleFromColor("not-a-color")).toBe("peach");
    expect(mascotStyleFromColor(undefined)).toBe("peach");
  });

  it("keeps an explicit style and color-maps only when the stored id is missing or junk", () => {
    expect(resolveMascotStyle("lavender", "red")).toBe("lavender");
    expect(resolveMascotStyle(undefined, "teal")).toBe("teal");
    expect(resolveMascotStyle("triangle", "purple")).toBe("lavender");
    expect(resolveMascotStyle("__proto__", "green")).toBe("teal");
  });

  it("includes the resolved style on a runtime-safe avatar profile", () => {
    expect(
      botAvatarProfile({
        avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp",
        avatarCrop: "circle",
        mascotStyle: "teal",
        color: "red",
      }),
    ).toEqual({
      avatarCrop: "circle",
      avatarUrl: "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp",
      mascotStyle: "teal",
    });
    expect(botAvatarProfile({ color: "purple" })).toEqual({
      avatarCrop: "mascot",
      mascotStyle: "lavender",
    });
  });
});

describe("botNotifyIconPath", () => {
  const avatarUrl = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.webp";

  it("uses a built-in icon's PNG, even over an uploaded image", () => {
    expect(botNotifyIconPath({ avatarCrop: "mascot", mascotStyle: "icon-05", avatarUrl })).toBe("/avatars/icon-05-ledger-white.png");
  });

  it("uses the pre-rendered PNG for a painted mascot's style and color", () => {
    expect(botNotifyIconPath({ avatarCrop: "mascot", mascotStyle: "pill", color: "orange" })).toBe("/notify-icons/pill-orange.png");
    expect(botNotifyIconPath({ mascotStyle: "squircle", color: "not-a-color" })).toBe("/notify-icons/squircle-white.png");
    expect(botNotifyIconPath({ color: "purple" })).toBe("/notify-icons/lavender-purple.png");
    expect(botNotifyIconPath({ avatarCrop: "mascot", mascotStyle: "teal", color: "red", avatarUrl })).toBe("/notify-icons/teal-red.png");
  });

  it("uses an uploaded image's own url", () => {
    expect(botNotifyIconPath({ avatarCrop: "circle", mascotStyle: "teal", avatarUrl })).toBe(avatarUrl);
    expect(botNotifyIconPath({ avatarCrop: "square", avatarUrl: "https://tracker.example/a.png", color: "blue" }))
      .toBe("/notify-icons/lavender-blue.png");
  });

  it("falls back like BotAvatar, and to the app icon with no bot", () => {
    expect(botNotifyIconPath({})).toBe("/notify-icons/peach-white.png");
    expect(botNotifyIconPath({ avatarCrop: "rounded", mascotStyle: "icon-05", color: "green" })).toBe("/notify-icons/teal-green.png");
    expect(botNotifyIconPath(undefined)).toBe(APP_NOTIFY_ICON);
    expect(botNotifyIconPath(null)).toBe("/app-icon-192.png?v=2");
  });
});

describe("nextWinkAvatar", () => {
  it("starts on icon-31 and steps through the picker order", () => {
    expect(nextWinkAvatar([])).toBe("icon-31");
    WINK_ICON_IDS.forEach((id, index) => {
      expect(nextWinkAvatar([{ mascotStyle: id, createdAt: 1 }])).toBe(WINK_ICON_IDS[(index + 1) % WINK_ICON_IDS.length]);
    });
  });

  it("breaks createdAt ties the same way for any array order", () => {
    const pair = [{ mascotStyle: "icon-31", createdAt: 7 }, { mascotStyle: "icon-32", createdAt: 7 }];
    expect(nextWinkAvatar(pair)).toBe("icon-33");
    expect(nextWinkAvatar([...pair].reverse())).toBe("icon-33");
  });

  it("follows the newest Wink bot and ignores other avatars", () => {
    expect(nextWinkAvatar([
      { mascotStyle: "icon-11", createdAt: 9 },
      { mascotStyle: "icon-33", createdAt: 5 },
      { mascotStyle: "icon-32", createdAt: 2 },
      { mascotStyle: null, createdAt: 8 },
    ])).toBe("icon-34");
  });
});
