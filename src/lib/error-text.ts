import { classifyChatError, type SafetyEngine } from "../../shared/chat-error";
import { t, type Translate } from "./i18n";
import { serverWords } from "./server-error-text";

export function isDriveFull(cause: unknown) {
  const code = cause instanceof Object && "code" in cause ? cause.code : null;
  return code === "ENOSPC" || code === "disk_full" || /\b(ENOSPC|disk_full|no space left on device)\b/i.test(serverWords(cause));
}

export function chatErrorText(line: string, bot: string, translate: Translate, accountRefused = false, safetyRefusal?: SafetyEngine) {
  const error = classifyChatError(line, accountRefused, safetyRefusal);
  if (error.kind === "quiet") return null;
  if (error.kind === "keep") return { text: error.raw };
  if (error.kind === "known") return { text: translate(error.key, { engine: bot, ...error.vars }), raw: error.raw, card: error.card, driverKind: error.driverKind, link: error.link, linkKey: error.linkKey };
  return { text: translate("errors.unfinished", { bot }), raw: error.raw };
}

export class ConnectionError extends TypeError {
  constructor() {
    super(t("errors.connection"));
  }
}

export function fallbackError(cause: unknown, fallback: string): string {
  return cause instanceof ConnectionError ? cause.message : fallback;
}

export function chatBannerError(cause: unknown): string | null {
  const line = cause instanceof Error ? cause.message : String(cause);
  const error = classifyChatError(serverWords(cause));
  if (error.kind === "quiet") return null;
  return error.kind === "known" ? t(error.key, error.vars) : line;
}
