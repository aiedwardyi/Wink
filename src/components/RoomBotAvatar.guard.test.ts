// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { botAvatarAssetPath } from "../../shared/bot-avatar";

const here = dirname(fileURLToPath(import.meta.url));

const ROOM_VIEWS = [
  "Composer.tsx",
  "GroupView.tsx",
  "JoinedRoomView.tsx",
  "RoomDetailsBots.tsx",
  "RoomDetailsRows.tsx",
  "RoomTeamBots.tsx",
  "TeamRoomRow.tsx",
  "TeamRoomView.tsx",
];

const botProp = (tag: string) => {
  const start = tag.indexOf("bot={");
  if (start < 0) return "";
  for (let at = start + 4, depth = 0; at < tag.length; at++) {
    depth += tag[at] === "{" ? 1 : tag[at] === "}" ? -1 : 0;
    if (!depth) return tag.slice(start + 5, at);
  }
  return "";
};

describe("room bot faces", () => {
  it.each(ROOM_VIEWS)("%s draws a room bot only through RoomBotAvatar", (file) => {
    const source = readFileSync(join(here, file), "utf8");
    expect(source, "draw a room bot with RoomBotAvatar, not lucide's Bot icon").not.toMatch(/import \{[^}]*\bBot\b[^}]*\} from "lucide-react"/);
    const bare = [...source.matchAll(/<BotAvatar\b[\s\S]*?\/>/g)].map((tag) => tag[0]).filter((tag) => /\{\s*(?:\.\.\.|\w+\s*[:,}])/.test(botProp(tag)));
    expect(bare, "a room record ({ name, color, mascotStyle }) goes through RoomBotAvatar").toEqual([]);
  });

  it("draws a teammate's shared picture over the default, and never a picture from a URL", async () => {
    const { RoomBotAvatar } = await import("./Avatar");
    const face = (portrait: string) => renderToStaticMarkup(createElement(RoomBotAvatar, { bot: { name: "Helper", portrait, mascotStyle: "icon-31" }, size: 24 }));
    const image = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";
    expect(face(image)).toContain(image);
    expect(face("https://example.com/avatar")).not.toContain("example.com");
    expect(face(image.replace("UklGRk", "UklGRE"))).not.toContain("UklGRE");
  });

  it("draws a host bot's photo from this PC's own address like a teammate's bot's, and no other address", async () => {
    const { RoomBotAvatar, roomBotFace } = await import("./Avatar");
    const face = (portrait: string) => renderToStaticMarkup(createElement(RoomBotAvatar, { bot: { name: "NBS", portrait, mascotStyle: "icon-31" }, size: 24 }));
    const photo = "/api/room-photos/r1/nbs?v=AbCdEfGhIjKlMnOp";
    expect(face(photo)).toContain(`src="${photo}"`);
    expect(face(photo)).toContain("border-radius:22%");
    expect(roomBotFace({ name: "NBS", portrait: photo })).toBe(photo);
    for (const other of [`https://example.com${photo}`, `/${photo}`, "/api/attachments/a.png", `${photo}&x=1`, "/api/room-photos/../nbs?v=AbCdEfGhIjKlMnOp"]) {
      expect(face(other)).toContain(botAvatarAssetPath("icon-31"));
    }
  });

  it("draws a teammate's pick, and one default for a record without one", async () => {
    const { RoomBotAvatar } = await import("./Avatar");
    const face = (bot: { name: string; color?: string; mascotStyle?: string }) => renderToStaticMarkup(createElement(RoomBotAvatar, { bot, size: 24 }));
    expect(face({ name: "포키", color: "", mascotStyle: "icon-11" })).toContain(botAvatarAssetPath("icon-11"));
    expect(face({ name: "포키", color: "" })).toBe(face({ name: "포키" }));
    expect(face({ name: "포키" })).toBe(face({ name: "포키", color: "white" }));
  });
});
