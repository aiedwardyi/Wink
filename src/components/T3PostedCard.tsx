import type { Bot, Message } from "@/state/store";
import { ApprovalCard } from "./ApprovalCard";
import { AskUserRecord } from "./AskUserRecord";
import { ShownImage } from "./AttachmentPreview";
import { ErrorRow } from "./ChatView";
import { ConnectorCard } from "./ConnectorCard";
import { RoutineRunCard } from "./RoutineRunCard";
import { SecretRequestCard } from "./SecretRequestCard";

export function T3PostedCard({ bot, message, rows, onAnswer }: {
  bot: Bot; message: Message; rows: Message[]; onAnswer: (answer: string) => void;
}) {
  const props = { botId: bot.id, threadId: bot.threadId, message };
  switch (message.kind) {
    case "screen": return message.image ? <ShownImage name={message.image} caption={message.text} /> : null;
    case "connector": return message.connector ? <ConnectorCard {...props} /> : null;
    case "secret": return message.secret ? <SecretRequestCard {...props} /> : null;
    case "routine.run": return <RoutineRunCard message={message} />;
    case "activity": return message.tool ? <ErrorRow botId={bot.id} botName={bot.name} message={message.tool.name} /> : null;
    case "options": return message.card?.askUser
      ? <AskUserRecord message={message} transcript={rows} askerName={bot.name} onPick={onAnswer} />
      : <ApprovalCard bot={bot} message={message} />;
    default: return null;
  }
}
