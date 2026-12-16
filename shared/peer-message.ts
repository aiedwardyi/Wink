import { visibleText } from "./chat-text.ts";

/** One saved exchange can address two different messages, even when displayed together. */
type Peer = {
  comm?: { peer?: "message" | "reply" | "from"; taskId?: string };
  text?: string;
  kind?: string;
  role?: string;
};

/** A question this bot sent to another one, or the answer it got. The asked bot's own chat has the question as a message. */
export function peerRow(row: Peer) {
  return row.kind === "activity" && (row.comm?.peer === "message" || row.comm?.peer === "reply") && !!visibleText(row.text ?? "").trim();
}

export function peerReply<T extends Peer>(exchanges: T[], question: T, answer?: string): T | undefined {
  const taskId = question.comm?.taskId;
  if (taskId) {
    const replies = exchanges.filter(row => row.comm?.peer === "reply" && row.comm.taskId === taskId &&
      (answer === undefined || row.text?.trim() === answer.trim()));
    return replies.length === 1 ? replies[0] : undefined;
  }
  // A conversation without task ids can only pair an isolated question and reply.
  const index = exchanges.indexOf(question);
  const reply = exchanges[index + 1];
  if (index >= 0 && exchanges[index - 1]?.comm?.peer !== "message" && reply?.comm?.peer === "reply" &&
      !reply.comm.taskId && exchanges[index + 2]?.comm?.peer !== "reply") return reply;
}

/** Pair only the rows given, so an answer whose question is further up is never lost. */
export function savedExchanges<T extends Peer & { comm?: { withBotId?: string; withName?: string } }>(rows: readonly T[]) {
  const byBot = new Map<string, T[]>();
  const replies = new Map<T, T>();
  const joined = new Set<T>();
  for (const row of rows) {
    if (!peerRow(row)) continue;
    const key = row.comm!.withBotId || row.comm!.withName || "";
    const list = byBot.get(key) ?? [];
    list.push(row);
    byBot.set(key, list);
  }
  for (const list of byBot.values()) {
    for (const row of list) {
      if (row.comm?.peer !== "message") continue;
      const reply = peerReply(list, row);
      if (reply && !joined.has(reply)) {
        replies.set(row, reply);
        joined.add(reply);
      }
    }
  }
  return { replies, joined };
}

export function peerName(name: string) {
  return String(name ?? "").replace(/[\r\n*]/g, "").trim().slice(0, 80) || "Bot";
}

// Longer messages are dropped by the page. The other chat still has the full conversation.
export function sentText(text: string) {
  const value = visibleText(String(text ?? "")).trim();
  return value.length <= 4000 ? value : value.slice(0, 3999) + "…";
}

export function peerMessage(name: string, message: string, answer?: string) {
  const question = ("**@" + peerName(name) + "** " + visibleText(message).trim()).trim();
  const reply = visibleText(answer ?? "").trim().replaceAll("\r\n", "\n");
  const markdown = sentText(reply ? question + "\n\n" + reply.split("\n").map(line => "> " + line).join("\n") : question);
  const quote = markdown.slice(question.length + 2);
  return { markdown, question: markdown.slice(0, question.length), reply: quote.replace(/^> /gm, "") };
}
