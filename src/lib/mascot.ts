import type { MausColor as ServerMausColor } from "../../server/store";

const CURSOR_STATES = [
  "sleeping",
  "waking",
  "idle",
  "listening",
  "thinking",
  "searching",
  "working",
  "excited",
  "surprised",
  "suspicious",
  "angry",
  "drowsy",
  "happy",
  "curious",
  "confused",
  "bored",
  "proud",
  "shy",
  "sad",
  "laughing",
  "scared",
  "playful",
  "celebrate",
  "orbit",
  "radar",
  "progress",
  "spawning",
  "humming",
  "loading",
  "dictating",
  "sending",
  "receiving",
  "uploading",
  "writing",
  "notifying",
  "alerting",
  "bouncing",
  "dragging",
  "powering-down",
] as const;

type CursorState = (typeof CURSOR_STATES)[number];
export type MausState = CursorState;
const MAUS_STATES = CURSOR_STATES;

export const MAUS_COLOR_NAMES = [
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

export type MausColor = (typeof MAUS_COLOR_NAMES)[number];

// Compile-time guard: client MAUS_COLOR_NAMES and server MausColor must match exactly.
type AssertSubset<T, U extends T> = [T, U];
/** @public - compile-time guard: the declaration itself enforces the color match. */
export type _ServerColorGuard = AssertSubset<ServerMausColor, MausColor>;
/** @public - compile-time guard: the declaration itself enforces the color match. */
export type _ClientColorGuard = AssertSubset<MausColor, ServerMausColor>;

export const MAUS_COLORS = {
  green: "#009957",
  blue: "#377FE6",
  red: "#D94B52",
  orange: "#E78531",
  purple: "#8057C8",
  cyan: "#0EA5C6",
  pink: "#D84F8B",
  yellow: "#D8A729",
  teal: "#01A492",
  coral: "#E5634E",
  // Warm near-white, near-black, calm dark gray so BODY_LIGHT/SHADOW mixes still contrast.
  white: "#EFE6DA",
  black: "#2C2826",
  gray: "#5C5854",
} satisfies Record<MausColor, string>;

/** Missing-color default for new bots. Stored "green" is still a valid color. */
export const DEFAULT_MAUS_COLOR = "white" as const satisfies MausColor;

/** Resolves a stored or unknown name to a palette hex. Junk falls back to white. */
export function mausColorHex(color: string | null | undefined): string {
  if (typeof color === "string" && Object.hasOwn(MAUS_COLORS, color)) {
    return MAUS_COLORS[color as MausColor];
  }
  return MAUS_COLORS[DEFAULT_MAUS_COLOR];
}

const MAUS_MOTIONS = [
  "arrive",
  "switch",
  "customize",
  "alert",
  "thinking",
  "working",
  "launch",
  "success",
  "celebrate",
  "blink",
  "surprise",
  "failure",
] as const;

export type MausMotion = "none" | (typeof MAUS_MOTIONS)[number];

/**
 * The face used to be ten hand-drawn SVGs; it is now the engine's 39 states.
 * Bots saved under the old vocabulary still carry one of these ten names, so
 * they are translated on read rather than migrated in place — a bot's stored
 * face should survive a downgrade too.
 */
interface LegacyStates {
  [state: string]: MausState;
}

const LEGACY_STATES: LegacyStates = {
  deadpan: "idle",
  friendly: "happy",
  focused: "working",
  thinking: "thinking",
  excited: "excited",
  sleepy: "drowsy",
  surprised: "surprised",
  skeptical: "suspicious",
  worried: "scared",
  mischievous: "playful",
};

const KNOWN_STATES = new Set<string>(MAUS_STATES);

/** Resolves any stored value — current, legacy or junk — to a real state. */
export function normalizeState(value: string | null | undefined): MausState | null {
  if (!value) return null;
  if (KNOWN_STATES.has(value)) return value as MausState;
  return LEGACY_STATES[value] ?? null;
}

type MascotMessage = {
  kind: string;
  tool?: { ok?: boolean };
  card?: { dismissed?: boolean; answered?: string; requestId?: string };
};

export type MascotBotProfile = {
  name: string;
  title?: string;
  description?: string;
  mascotExpression?: string | null;
  busy?: boolean;
  unread?: boolean;
  messages?: MascotMessage[];
};

/**
 * Selects a state from live state first, then from what the bot is about.
 * The keyword groups deliberately overlap as little as possible so a bot's
 * visual identity stays stable while its title and description are edited.
 */
export function stateForBot(bot: MascotBotProfile): MausState {
  const pinned = normalizeState(bot.mascotExpression);
  if (pinned) return pinned;

  const last = bot.messages?.[bot.messages.length - 1];

  if (last?.kind === "activity" && last.tool?.ok === false) return "alerting";
  if (bot.busy) return "working";
  if (bot.unread) return "notifying";
  const isOpenAsk =
    last?.kind === "options" && !last.card?.dismissed && !last.card?.answered;
  if (isOpenAsk) return "curious";

  const profile = `${bot.name} ${bot.title ?? ""} ${bot.description ?? ""}`.toLowerCase();
  const matches = (words: RegExp) => words.test(profile);

  if (matches(/\b(code|coding|developer|development|engineer|engineering|build|debug|program|software)\b/)) {
    return "working";
  }
  if (matches(/\b(research|researcher|search|investigate|strategy|strategist|study|learn|knowledge)\b/)) {
    return "searching";
  }
  if (matches(/\b(marketing|growth|launch|campaign|social|sales|outreach|brand)\b/)) {
    return "excited";
  }
  if (matches(/\b(overnight|night|background|async|queue|batch|long-running)\b/)) {
    return "drowsy";
  }
  if (matches(/\b(monitor|monitoring|incident|alert|watch|status|uptime)\b/)) {
    return "radar";
  }
  if (matches(/\b(review|reviewer|audit|critic|critique|quality|qa|test|legal)\b/)) {
    return "suspicious";
  }
  if (matches(/\b(security|secure|compliance|risk|privacy|finance|financial)\b/)) {
    return "scared";
  }
  if (matches(/\b(design|designer|creative|brainstorm|art|illustration|music|story)\b/)) {
    return "playful";
  }
  if (matches(/\b(support|help|success|onboarding|coach|teacher|guide|welcome)\b/)) {
    return "happy";
  }

  return "idle";
}
