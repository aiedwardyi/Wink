import type { MessageKey, Translate } from "./i18n";

const FOLDER_PROBLEMS: Record<string, MessageKey> = {
  FOLDER_MISSING: "bot.folderMissing",
  NOT_A_FOLDER: "bot.folderNotFolder",
  NOT_ABSOLUTE: "bot.folderNotAbsolute",
};

export function folderProblem(cause: unknown, translate: Translate): string {
  const code = (cause as { code?: unknown } | null)?.code;
  const key = typeof code === "string" ? FOLDER_PROBLEMS[code] : undefined;
  if (key) return translate(key);
  return cause instanceof Error ? cause.message : String(cause);
}
