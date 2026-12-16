import { useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { localizeServerLine } from "@/lib/activity-runs";
import { useI18n, type Translate } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { peerMessage, peerReply } from "../../shared/peer-message";
import { ChatMarkdown } from "./ChatMarkdown";
import { messageMenuProps, type MessageMenuRequest } from "./MessageMenu";
import { ReactionChips } from "./Reactions";
import { FOLD_FADE, FoldClip } from "./FoldClip";
import "./PeerMessage.css";

// the fold a long user message gets in ChatView
const FOLD_CHARS = 600;
const FOLD_LINES = 8;

/** A comm chip's label. Chips without a `peer` mark show the server's line. */
export function commLabel(message: Message, t: Translate): string {
  const comm = message.comm;
  if (comm?.peer === "message") return t("chat.messageToBot", { name: comm.withName });
  if (comm?.peer === "reply") return t("chat.replyFromBot", { name: comm.withName });
  if (comm?.peer === "from") return t("chat.messageFromBot", { name: comm.withName });
  return localizeServerLine(message.tool?.name ?? "", t);
}

/** The sent message or reply under its comm chip. `short` clips it at 3 lines. */
export function PeerMessageBody({ text, short = false }: { text: string; short?: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const long = text.length > FOLD_CHARS || text.split("\n").length > FOLD_LINES;
  return (
    <div data-peer-body className="mt-1.5 ml-3 max-w-[min(42rem,78%)] border-l-2 border-hairline/50 pl-3 text-[14px] leading-relaxed whitespace-pre-wrap break-words text-ink">
      {short ? <FoldClip data-peer-text="">{text}</FoldClip> : <div data-peer-text className={cn(long && !expanded && `max-h-40 overflow-hidden ${FOLD_FADE}`)}>
        {text}
      </div>}
      {!short && long && (
        <button type="button" onClick={() => setExpanded(!expanded)} className="mt-1 text-[12.5px] text-ink-secondary hover:text-ink">
          {t(expanded ? "chat.showLess" : "chat.showFullMessage")}
        </button>
      )}
    </div>
  );
}

/** Pair only rows in the mounted window so a reply on its own is never lost. */
export function savedExchanges(messages: Message[]) {
  const byBot = new Map<string, Message[]>();
  const replies = new Map<Message, Message>();
  const joined = new Set<Message>();
  for (const row of messages) {
    if (!row.comm?.peer || row.kind !== "activity") continue;
    const key = row.comm.withBotId || row.comm.withName;
    const list = byBot.get(key) ?? [];
    list.push(row);
    byBot.set(key, list);
  }
  for (const list of byBot.values()) {
    for (const row of list) {
      if (row.comm?.peer !== "message" || !row.text?.trim()) continue;
      const reply = peerReply(list, row);
      if (reply?.text?.trim() && !joined.has(reply)) {
        replies.set(row, reply);
        joined.add(reply);
      }
    }
  }
  return { replies, joined };
}

export function SentItem({ message, children }: { message: Message; children: ReactNode }) {
  return <div data-timeline-row-kind="sent-message" data-wink-peer={message.comm?.peer ? "" : undefined}>
    <div>
      <div data-assistant-citation-source={message.id} data-orbit-message-content>
        <div className="chat-markdown">{children}</div>
      </div>
    </div>
  </div>;
}

export function SentMessage({ message, reply, threadId, onMessageMenu }: {
  message: Message; reply?: Message; threadId: string; onMessageMenu: (menu: MessageMenuRequest) => void;
}) {
  const body = peerMessage(message.comm!.withName, message.text!, reply?.text);
  const menu = (row: Message) => messageMenuProps({
    threadId, message: row, copyText: row.text!, user: false, pinned: false, canPin: false,
  }, onMessageMenu);
  const reactions = (row: Message) => row.reactions?.length ? <div data-wink-reactions="">
    <ReactionChips threadId={threadId} message={row} corner="left" />
  </div> : null;
  return <SentItem message={message}>
    <div tabIndex={-1} {...menu(message)}>
      <ChatMarkdown text={body.question} threadId={threadId} />
      {reactions(message)}
    </div>
    {reply && body.reply && <blockquote data-mid={reply.id} data-wink-peer="" tabIndex={-1} {...menu(reply)}>
      <ChatMarkdown text={body.reply} threadId={threadId} />
      {reactions(reply)}
    </blockquote>}
  </SentItem>;
}
