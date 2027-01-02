import type { SendTurnInput } from "../contracts.ts";
import type { Message } from "../store.ts";
import { bindVoiceTurn, voiceAnswer, voiceTurn } from "../voice-answer.ts";

export function completedVoiceAnswer(botId: string, ask: Message & { threadId: string; text: string }, ...rows: Message[]) {
  const { threadId, text } = ask;
  const input: SendTurnInput = { threadId, text };
  bindVoiceTurn(input, botId, ask, text, () => true);
  const order = input[voiceTurn];
  if (!order) throw new Error("Expected a voice order");
  for (const row of rows) {
    order.items.add(row.id);
    order.finals.set(row.id, row.text!);
  }
  const proof = voiceAnswer({
    bot: () => ({ threadId }), groupByThread: () => undefined, activePath: () => [ask, ...rows],
  }, {
    type: "turn.completed", provider: "codex", ok: true, threadId, turnId: rows[0]?.replyTurnId,
    eventId: "done", createdAt: new Date().toISOString(), [voiceTurn]: order,
  }, rows);
  if (!proof) throw new Error("Expected a completed voice answer");
  return proof;
}
