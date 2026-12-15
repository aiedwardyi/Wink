import { answerText } from "../../shared/open-question";
import type { Bot, Message } from "@/state/store";
import type { T3Session } from "@/state/t3-session";
import { ApprovalCard } from "./ApprovalCard";
import { AskUserRecord } from "./AskUserRecord";
import { ShownImage } from "./AttachmentPreview";
import { ConnectorCard } from "./ConnectorCard";
import { RoutineRunCard } from "./RoutineRunCard";
import { SecretRequestCard } from "./SecretRequestCard";

export function T3PostedCard({ bot, message, rows, chat }: {
  bot: Bot; message: Message; rows: Message[]; chat: T3Session;
}) {
  const props = { botId: bot.id, threadId: bot.threadId, message };
  switch (message.kind) {
    case "screen": return message.image ? <ShownImage name={message.image} caption={message.text} /> : null;
    case "connector": return message.connector ? <ConnectorCard {...props} /> : null;
    case "secret": return message.secret ? <SecretRequestCard {...props} /> : null;
    case "routine.run": return <RoutineRunCard message={message} />;
    case "options": return message.card?.askUser
      ? <AskUserRecord message={message} transcript={rows} askerName={bot.name}
          onPick={answer => chat.answerCard(message.id, answer, answerText(rows, message, answer))} />
      : <ApprovalCard bot={bot} message={message} />;
    default: return null;
  }
}
