import { BOT_AVATAR_FILES } from "../../shared/bot-avatar-files";

const MASCOTS: ReadonlySet<string> = new Set(["peach", "teal", "lavender", "coral", "squircle", "circle", "pill"]);
const COLORS: ReadonlySet<string> = new Set(["green", "blue", "red", "orange", "purple", "cyan", "pink", "yellow", "teal", "coral", "white", "black", "gray"]);
const WINK = {
  red: "icon-34", orange: "icon-34", yellow: "icon-34", pink: "icon-34", coral: "icon-34",
  green: "icon-33", teal: "icon-33", cyan: "icon-33",
  blue: "icon-35", purple: "icon-35",
  white: "icon-32", gray: "icon-32",
} as const;

const file = (id: keyof typeof BOT_AVATAR_FILES) => `/avatars/${BOT_AVATAR_FILES[id]}`;

/** The face the app gives this bot, from the PC's own pictures. */
export function botPicture(bot: { color: string; mascotStyle?: string }): string {
  const style = bot.mascotStyle ?? "";
  if (Object.hasOwn(BOT_AVATAR_FILES, style)) return file(style as keyof typeof BOT_AVATAR_FILES);
  if (MASCOTS.has(style)) return `/notify-icons/${style}-${COLORS.has(bot.color) ? bot.color : "white"}.png`;
  return file(Object.hasOwn(WINK, bot.color) ? WINK[bot.color as keyof typeof WINK] : "icon-31");
}

/** As profileInitials in Avatar.tsx. */
export const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((word) => [...word][0]?.toUpperCase() ?? "").join("");
