import { useStore, type Bot, type Message } from "@/state/store";
import { ApprovalCard } from "./ApprovalCard";
import { AskUserRecord } from "./AskUserRecord";
import { ShownImage } from "./AttachmentPreview";
import { ErrorRow, RoutineRow } from "./ChatNoticeRows";
import { ConnectorCard } from "./ConnectorCard";
import { SecretRequestCard } from "./SecretRequestCard";

export function T3PostedCard({ bot, message, rows, onAnswer }: {
  bot: Bot; message: Message; rows: Message[]; onAnswer?: (answer: string) => void;
}) {
  const props = { botId: bot.id, threadId: bot.threadId, message };
  switch (message.kind) {
    case "screen": return message.image ? <ShownImage name={message.image} caption={message.text} /> : null;
    case "connector": return message.connector ? <ConnectorCard {...props} /> : null;
    case "secret": return message.secret ? <SecretRequestCard {...props} /> : null;
    case "routine.run": return <RoutineRow bot={bot} message={message} />;
    case "activity": return <Notice bot={bot} message={message} rows={rows} />;
    case "options": return message.card?.askUser
      ? <AskUserRecord message={message} transcript={rows} askerName={bot.name} onPick={onAnswer} />
      : <ApprovalCard bot={bot} message={message} />;
    default: return null;
  }
}

function Notice({ bot, message, rows }: { bot: Bot; message: Message; rows: Message[] }) {
  const { state, dispatch } = useStore();
  const tool = message.tool;
  if (!tool) return null;
  const prompt = !bot.busy && rows.at(-1)?.id === message.id
    ? rows.findLast(row => row.role === "user" && row.kind === "text") : undefined;
  return <ErrorRow botId={bot.id} botName={bot.name} message={tool.name.slice(6).trim()}
    receivedAt={message.at} usageProvider={tool.usageProvider} usageLimit={tool.usageLimit} usageWait={tool.usageWait}
    identities={state.instances.map(instance => instance.snapshot.account)}
    onRetry={prompt?.text ? () => dispatch({ type: "editMessage", botId: bot.id, messageId: prompt.id, text: prompt.text! }) : undefined} />;
}
