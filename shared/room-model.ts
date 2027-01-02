// The only model detail a group sees: which engine runs a bot and its model's name. Never an account,
// usage, effort or a line from the bot's instructions. Checked on the PC that sends it and on every PC that reads it.
import { z } from "zod";

/** Engines with a mark of their own in the People list. */
const ROOM_MODEL_KINDS = new Set(["claudeAgent", "codex", "grokAgent", "grok", "museAgent", "glimmerAgent", "antigravityAgent", "boxAgent", "geminiAgent", "kimiAgent", "qwenAgent"]);

/** Short plain words: letters, digits, single spaces and . ( ) + _ - only, so no address, link or line break can ride along. */
const LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N} .()+_-]{0,38}[\p{L}\p{N}.)])?$/u;

/** Unknown keys drop: only these two fields ever pass. */
export const roomModelSchema = z.object({
  kind: z.string().refine((kind) => ROOM_MODEL_KINDS.has(kind)),
  label: z.string().regex(LABEL).refine((label) => !label.includes("  ")),
});

export type RoomModel = z.infer<typeof roomModelSchema>;

/** The engine kind and model name alone, or undefined when either fails the check. */
export const roomModel = (value: unknown): RoomModel | undefined => roomModelSchema.safeParse(value).data;
