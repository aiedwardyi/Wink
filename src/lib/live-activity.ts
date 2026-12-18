import type { Message } from "@/state/store";
import { toolStep } from "../../shared/tool-step";
import { t } from "./i18n";

function sentenceCase(value: string): string {
  const trimmed = value.trim().replace(/[.\s]+$/, "");
  if (!trimmed) return t("activity.thinking");
  return `${trimmed[0].toUpperCase()}${trimmed.slice(1)}`;
}

/**
 * The one quiet line shown while an agent is working. This follows t3code's
 * live-activity model: thinking before a tool starts, then the current verb.
 * The server-provided narration is authoritative; fallbacks cover older
 * messages and third-party drivers that only report a tool name.
 *
 * Default matches Settings (Show tool calls off): stay on "Thinking".
 * Named verbs and spoken tool lines are execution chrome, not chat presence.
 * `quiet` is the server's no-signal: the tool has been silent past the stall window.
 */
export function liveActivityLabel(message?: Message, showToolCalls = false, quiet = false): string {
  if (quiet && message?.kind === "activity" && message.tool?.ok === undefined) return t("activity.toolQuiet");
  if (
    !showToolCalls ||
    message?.kind !== "activity" ||
    !message.tool ||
    message.tool.ok !== undefined ||
    message.comm
  ) {
    return t("activity.thinking");
  }

  if (message.tool.spoken?.trim()) return sentenceCase(message.tool.spoken);

  const step = toolStep(message.tool.name);
  return t(step ? `activity.${step}` : "activity.working");
}
