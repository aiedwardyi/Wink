import type { Message } from "@/state/store";
import { quoteAskId } from "../../shared/thread-facts";

/** Answers whose ask is not the text row right above them, mapped to that ask so the answer can quote it.
 * One pass with an id index: the transcript is the whole active branch, which a big chat holds by the hundred thousand. */
export function quickAskQuotes(transcript: readonly Message[]): Map<string, Message> {
  const quickAsks = new Map<string, Message>();
  let byId: Map<string, Message> | undefined;
  let prev: Message | undefined;
  for (const message of transcript) {
    if (message.kind !== "text") continue;
    const askId = quoteAskId(message);
    if (askId) {
      if (!byId) {
        byId = new Map();
        // the first row with an id wins, as a find from the start would
        for (const candidate of transcript) if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
      }
      const ask = byId.get(askId);
      if (ask && prev?.id !== ask.id) quickAsks.set(message.id, ask);
    }
    prev = message;
  }
  return quickAsks;
}
