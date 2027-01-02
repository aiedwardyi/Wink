import { askedPull, type AskedPull } from "../../shared/github-prompt.ts";

/** What starts an alarm on GitHub, in the words of its form. */
export const triggers = { opened: "bot.prOpened", checks: "bot.prChecks", comment: "bot.prComment" } as const;

export interface WebhookMessageView {
  task: string;
  started?: (typeof triggers)[keyof typeof triggers];
  payload?: string;
  pull?: AskedPull;
}

/** Convert the model-safe webhook prompt into the smaller view shown in chat.
 * The stored message stays untouched, preserving the trust boundary for model
 * context and follow-up turns. */
export function webhookMessageView(text: string): WebhookMessageView | null {
  const asked = askedPull(text);
  if (asked) return { task: asked.words, pull: asked.pull };
  const markers = [
    "AUTHENTICATED WEBHOOK TASK",
    "USER-CONFIGURED WEBHOOK INSTRUCTIONS",
    "DEFAULT WEBHOOK INSTRUCTIONS",
  ];
  let task = "";
  for (const marker of markers) {
    const match = text.match(new RegExp(`\\[${marker}\\]\\n([\\s\\S]*?)\\n\\[\\/${marker}\\]`));
    if (match?.[1]) {
      task = match[1].trim();
      break;
    }
  }

  const eventData = text.match(/\[UNTRUSTED WEBHOOK EVENT DATA\]\n([\s\S]*?)\n\[\/UNTRUSTED WEBHOOK EVENT DATA\]/)?.[1];
  if (!task || !eventData) return null;

  const splitAt = eventData.indexOf("\n\n");
  const payload = (splitAt >= 0 ? eventData.slice(splitAt + 2) : "").trim();
  const started = Object.entries(triggers).find(([event]) => eventData.startsWith(`Event: ${event}\n`))?.[1];
  return { task, started, payload: payload || undefined };
}
