// How often a bot's picture is checked, counted instead of timed: every redraw asks for every bot's picture.
import { describe, expect, it, vi } from "vitest";
import { botAvatarChoiceSchema, botAvatarCropSchema, botAvatarUrlSchema, MASCOT_STYLES, mascotStyleSchema } from "../../shared/bot-avatar";
import { botFace, type BotAvatarProps } from "./Avatar";

type Bot = BotAvatarProps["bot"];

describe("bot pictures over many redraws", () => {
  it("checks a picture when it changes, not on every redraw", () => {
    const checks = [botAvatarUrlSchema, botAvatarCropSchema, botAvatarChoiceSchema, mascotStyleSchema].map((schema) => vi.spyOn(schema, "safeParse"));
    const checked = () => checks.reduce((sum, check) => sum + check.mock.calls.length, 0);
    let bots: Bot[] = Array.from({ length: 60 }, (_, i) => ({ name: `Bot ${i}`, color: "blue", avatarUrl: `/api/attachments/redraw-${i}.png`, avatarCrop: "circle" }));
    bots.map(botFace);
    const first = checked();
    // a reply streaming in gives a bot a new record with the same picture
    for (let redraw = 0; redraw < 20; redraw++) {
      bots = bots.map((bot) => ({ ...bot }));
      bots.map(botFace);
    }
    expect(checked()).toBe(first);
    bots[7] = { ...bots[7]!, avatarUrl: "/api/attachments/redraw-new.png" };
    expect(bots.map(botFace)[7]).toBe("/api/attachments/redraw-new.png");
    expect(checked() - first).toBeLessThanOrEqual(first / 60);
    for (const check of checks) check.mockRestore();
  });

  it("draws the old mascot for a stored mascot pick only", () => {
    for (const mascotStyle of MASCOT_STYLES) expect(botFace({ color: "blue", mascotStyle })).toBeUndefined();
    for (const mascotStyle of [undefined, null, "", "no-such-style", "icon-31"]) expect(botFace({ color: "blue", mascotStyle })).toMatch(/^\/avatars\//);
  });
});
