import { z } from "zod";
import { BOT_AVATAR_FILES } from "./bot-avatar-files.ts";

/** The mascot is a first-class avatar choice; the other values crop an image.
 *  `circle` here is a photo crop, not MASCOT_STYLES.circle. Distinct namespaces. */
const BOT_AVATAR_CROPS = ["mascot", "circle", "rounded", "square"] as const;
export const botAvatarCropSchema = z.enum(BOT_AVATAR_CROPS);
export type BotAvatarCrop = z.infer<typeof botAvatarCropSchema>;

/** Static cute faces that replaced the Cursor arrow-head silhouette.
 *  `circle` here is the round mascot, not BOT_AVATAR_CROPS.circle. Distinct namespaces. */
export const MASCOT_STYLES = ["peach", "teal", "lavender", "coral", "squircle", "circle", "pill"] as const;
export const mascotStyleSchema = z.enum(MASCOT_STYLES);
export type MascotStyle = z.infer<typeof mascotStyleSchema>;
export const DEFAULT_MASCOT_STYLE = "squircle" as const satisfies MascotStyle;

export const MASCOT_STYLE_ASSETS = {
  peach: "peach.svg",
  teal: "teal.svg",
  lavender: "lavender.svg",
  coral: "coral.svg",
  squircle: "squircle.svg",
  circle: "circle.svg",
  pill: "pill.svg",
} satisfies Record<MascotStyle, string>;

export const BOT_AVATAR_IDS = [
  "icon-01",
  "icon-02",
  "icon-03",
  "icon-04",
  "icon-05",
  "icon-06",
  "icon-07",
  "icon-08",
  "icon-09",
  "icon-10",
  "icon-11",
  "icon-12",
  "icon-13",
  "icon-14",
  "icon-15",
  "icon-16",
  "icon-17",
  "icon-18",
  "icon-19",
  "icon-20",
  "icon-21",
  "icon-22",
  "icon-23",
  "icon-24",
  "icon-25",
  "icon-26",
  "icon-27",
  "icon-28",
  "icon-29",
  "icon-30",
  "icon-31",
  "icon-32",
  "icon-33",
  "icon-34",
  "icon-35",
  "icon-36",
  "icon-37",
  "icon-38",
  "icon-39",
  "icon-40",
  "icon-41",
  "icon-42",
  "icon-43",
  "icon-44",
  "icon-45",
  "icon-46",
  "icon-47",
  "icon-48",
  "icon-49",
  "icon-50",
  "icon-51",
  "icon-52",
  "icon-53",
  "icon-54",
  "icon-55",
  "icon-56",
  "icon-57",
  "icon-58",
  "icon-59",
  "icon-60",
  "icon-61",
  "icon-62",
  "icon-63",
  "icon-64",
  "icon-65",
  "icon-66",
  "icon-67",
  "icon-68",
] as const;
const botAvatarIdSchema = z.enum(BOT_AVATAR_IDS);
export type BotAvatarId = z.infer<typeof botAvatarIdSchema>;
export type BotAvatarChoice = MascotStyle | BotAvatarId;
export const botAvatarChoiceSchema = z.union([mascotStyleSchema, botAvatarIdSchema]);

export const BOT_AVATAR_ASSETS = BOT_AVATAR_FILES satisfies Record<BotAvatarId, string>;

export const BOT_AVATAR_LABELS = {
  "icon-01": "Cobalt planet",
  "icon-02": "Phosphor",
  "icon-03": "Amber TUI",
  "icon-04": "Calm dark",
  "icon-05": "Ledger white",
  "icon-06": "Pure white ink",
  "icon-07": "Soft graphite",
  "icon-08": "Tokyo lavender",
  "icon-09": "Ice blue",
  "icon-10": "Mint field",
  "icon-11": "Peach warm",
  "icon-12": "Mono O",
  "icon-13": "Mono O invert",
  "icon-14": "Double ring",
  "icon-15": "Soft squircle face",
  "icon-16": "Pill orbit",
  "icon-17": "Gem crystal",
  "icon-18": "Terminal block",
  "icon-19": "Soft cloud",
  "icon-20": "Sunrise",
  "icon-21": "Star burst",
  "icon-22": "Radar rings",
  "icon-23": "Hex badge",
  "icon-24": "Half moon",
  "icon-25": "Pixel bot",
  "icon-26": "Crescent orbit",
  "icon-27": "Delta mark",
  "icon-28": "Wave bars",
  "icon-29": "Infinity knot",
  "icon-30": "Shield orbit",
  "icon-31": "Wink",
  "icon-32": "Wink light",
  "icon-33": "Wink mint",
  "icon-34": "Wink peach",
  "icon-35": "Wink lavender",
  "icon-36": "Wink calm",
  "icon-37": "Code",
  "icon-38": "Research",
  "icon-39": "Design",
  "icon-40": "Ops",
  "icon-41": "Writing",
  "icon-42": "Data",
  "icon-43": "Review",
  "icon-44": "Chat",
  "icon-45": "Claude",
  "icon-46": "Codex",
  "icon-47": "Gemini",
  "icon-48": "Grok",
  "icon-49": "Muse",
  "icon-50": "Wink geometric",
  "icon-51": "Wink ink",
  "icon-52": "Wink warp",
  "icon-53": "Wink neon",
  "icon-54": "Wink arcade",
  "icon-55": "Wink gold",
  "icon-56": "Wink circuit",
  "icon-57": "Wink glass",
  "icon-58": "Wink sakura",
  "icon-59": "Orange planet",
  "icon-60": "Blue planet",
  "icon-61": "Green planet",
  "icon-62": "Moon",
  "icon-63": "Violet planet",
  "icon-64": "Orange helmet",
  "icon-65": "Blue helmet",
  "icon-66": "Green helmet",
  "icon-67": "Silver helmet",
  "icon-68": "Violet helmet",
} satisfies Record<BotAvatarId, string>;

export const WINK_ICON_IDS = ["icon-31", "icon-32", "icon-33", "icon-34", "icon-35", "icon-36"] as const satisfies readonly BotAvatarId[];

/** The Wink color after the newest Wink bot's, wrapping; icon-31 when there is none. */
export function nextWinkAvatar(bots: readonly { mascotStyle?: string | null; createdAt?: number }[]): (typeof WINK_ICON_IDS)[number] {
  let last = -1;
  let newest = -1;
  for (const bot of bots) {
    const index = WINK_ICON_IDS.findIndex((id) => id === bot.mascotStyle);
    const at = bot.createdAt ?? 0;
    if (index >= 0 && (at > newest || (at === newest && index > last))) {
      last = index;
      newest = at;
    }
  }
  return WINK_ICON_IDS[(last + 1) % WINK_ICON_IDS.length]!;
}

/** Older ids stay valid and still render; the picker just stops offering them. */
export const BOT_AVATAR_PICKER_ORDER = [
  ...WINK_ICON_IDS,
  "icon-50", "icon-51", "icon-52", "icon-53", "icon-54", "icon-55", "icon-56", "icon-57", "icon-58",
  "icon-45", "icon-46", "icon-47", "icon-48", "icon-49",
  "icon-59", "icon-60", "icon-61", "icon-62", "icon-63",
  "icon-64", "icon-65", "icon-66", "icon-67", "icon-68",
] as const satisfies readonly BotAvatarId[];

/** Pictures that came later, by the ending of the sync file that carries one. A PC without a picture reports its file as damaged, so new ones need an ending no older version reads. */
export const LATER_AVATAR_IDS = {
  style: [
    "icon-36",
    "icon-37", "icon-38", "icon-39", "icon-40", "icon-41", "icon-42", "icon-43", "icon-44",
    "icon-45", "icon-46", "icon-47", "icon-48", "icon-49",
    "icon-50", "icon-51", "icon-52", "icon-53", "icon-54", "icon-55", "icon-56", "icon-57", "icon-58",
  ],
  look: [
    "icon-59", "icon-60", "icon-61", "icon-62", "icon-63",
    "icon-64", "icon-65", "icon-66", "icon-67", "icon-68",
  ],
} as const satisfies Record<string, readonly BotAvatarId[]>;

// Older sync and share readers reject these ids.
export const EXTENDED_BOT_AVATAR_IDS: ReadonlySet<string> = new Set(Object.values(LATER_AVATAR_IDS).flat());

const BOT_AVATAR_ID_SET = new Set<string>(BOT_AVATAR_IDS);

export function isBotAvatarId(value: BotAvatarChoice): value is BotAvatarId {
  return BOT_AVATAR_ID_SET.has(value);
}

export function botAvatarAssetPath(id: BotAvatarId): string {
  return `/avatars/${BOT_AVATAR_ASSETS[id]}`;
}

/** Existing arrow-head bots keep their color and receive a matching cute face. */
export function mascotStyleFromColor(color: string | null | undefined): MascotStyle {
  switch (color) {
    case "red":
    case "orange":
    case "yellow":
    case "white":
    case "black":
    case "gray":
      return "peach";
    case "green":
    case "teal":
    case "cyan":
      return "teal";
    case "blue":
    case "purple":
      return "lavender";
    case "pink":
    case "coral":
      return "coral";
    default:
      return "peach";
  }
}

export function portableBotAvatarChoice(style: BotAvatarChoice, color: string): BotAvatarChoice {
  return EXTENDED_BOT_AVATAR_IDS.has(style) ? mascotStyleFromColor(color) : style;
}

/** Stored style wins; missing or junk ids color-map so old profiles stay valid. */
export function resolveMascotStyle(style: string | null | undefined, color?: string | null): MascotStyle {
  const parsed = mascotStyleSchema.safeParse(style);
  if (parsed.success) return parsed.data;
  return mascotStyleFromColor(color);
}

export function resolveBotAvatarChoice(
  style: string | null | undefined,
  color?: string | null,
): BotAvatarChoice {
  const parsed = botAvatarChoiceSchema.safeParse(style);
  if (parsed.success) return parsed.data;
  return mascotStyleFromColor(color);
}

/**
 * Custom avatars are deliberately limited to this app's attachment server.
 * Besides making persisted profiles portable across desktop/browser clients,
 * this prevents a bot profile from becoming an external tracking pixel or a
 * script-capable SVG.
 */
export const botAvatarUrlSchema = z
  .string()
  .regex(
    /^\/api\/attachments\/[A-Za-z0-9-]+\.(?:png|jpg|gif|webp)$/,
    "must be a stored PNG, JPEG, GIF, or WebP attachment",
  );

export function botAvatarUrlFromStoredPath(path: string): string | null {
  const name = path.replaceAll("\\", "/").split("/").pop();
  if (!name) return null;
  const url = `/api/attachments/${name}`;
  return botAvatarUrlSchema.safeParse(url).success ? url : null;
}

/** Runtime-safe defaults for untrusted persisted/SSE profile data. */
export interface BotAvatarProfileInput {
  avatarUrl?: unknown;
  avatarCrop?: unknown;
  mascotStyle?: unknown;
  color?: unknown;
}

export interface BotAvatarProfile {
  avatarUrl?: string;
  avatarCrop: BotAvatarCrop;
  mascotStyle: BotAvatarChoice;
}

/** Every redraw asks for every bot, so each picture is checked once and looked up after that. */
const checkedProfiles = new Map<string, Readonly<BotAvatarProfile>>();

export function botAvatarProfile(value: BotAvatarProfileInput): Readonly<BotAvatarProfile> {
  const key = JSON.stringify([value.avatarUrl, value.avatarCrop, value.mascotStyle, value.color]);
  const checked = checkedProfiles.get(key);
  if (checked) return checked;
  const style = z.string().safeParse(value.mascotStyle);
  const color = z.string().safeParse(value.color);
  const profile: BotAvatarProfile = {
    avatarCrop: botAvatarCropSchema.safeParse(value.avatarCrop).data ?? "mascot",
    mascotStyle: resolveBotAvatarChoice(style.success ? style.data : undefined, color.success ? color.data : undefined),
  };
  const url = botAvatarUrlSchema.safeParse(value.avatarUrl);
  if (url.success) profile.avatarUrl = url.data;
  checkedProfiles.set(key, profile);
  return profile;
}

/** The photo a bot shows, or none while it shows an icon. */
export function botPhotoUrl(bot: BotAvatarProfileInput): string | undefined {
  const profile = botAvatarProfile(bot);
  return profile.avatarCrop === "mascot" ? undefined : profile.avatarUrl;
}

/** Mirrors MAUS_COLOR_NAMES in src/lib/mascot.ts; public/notify-icons has one PNG per style x color. */
export const NOTIFY_ICON_COLORS = [
  "green",
  "blue",
  "red",
  "orange",
  "purple",
  "cyan",
  "pink",
  "yellow",
  "teal",
  "coral",
  "white",
  "black",
  "gray",
] as const;

export const APP_NOTIFY_ICON = "/app-icon-192.png?v=2";

export function mascotNotifyIconPath(style: MascotStyle, color: (typeof NOTIFY_ICON_COLORS)[number]): string {
  return `/notify-icons/${style}-${color}.png`;
}

/** A notification's icon, in BotAvatar's order. Paths only: phones fetch them from this origin. */
export function botNotifyIconPath(bot: BotAvatarProfileInput | null | undefined): string {
  if (!bot) return APP_NOTIFY_ICON;
  const profile = botAvatarProfile(bot);
  if (profile.avatarCrop === "mascot" && isBotAvatarId(profile.mascotStyle)) return botAvatarAssetPath(profile.mascotStyle);
  if (profile.avatarCrop !== "mascot" && profile.avatarUrl) return profile.avatarUrl;
  const color = NOTIFY_ICON_COLORS.find((name) => name === bot.color) ?? "white";
  return mascotNotifyIconPath(resolveMascotStyle(profile.mascotStyle, color), color);
}
