import { useLayoutEffect, useMemo, useRef } from "react";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { askUserStatus } from "@/lib/open-question";
import { useStoreDispatch, visibleMessages, type Bot, type Message } from "@/state/store";
import { isOpenSecret } from "../../shared/credential-request";
import { PendingApprovalActions, PendingApprovalPanel, pendingApprovals } from "./PendingApproval";
import { T3PostedCard } from "./T3PostedCard";
import { TaskRecoveryCard } from "./TaskRecoveryCard";

/** Approvals have their own controls. Only unanswered requests stay pinned. */
export function shownCards(rows: Message[]) {
  return rows.filter(row => {
    if (row.role !== "bot") return false;
    if (row.kind === "options") return row.card?.askUser && !row.card.requestId && askUserStatus(rows, row).state === "waiting";
    if (row.kind === "secret") return row.secret && isOpenSecret(row.secret);
    return row.kind === "connector" && row.connector && !row.connector.dismissed && row.connector.status !== "connected";
  });
}

type Props = { bot: Bot; chatDocument?: Document };

// Keep the card in Wink's theme and reserve its height in the frame's composer
// so even the last message can scroll clear of it.
function Recovery({ bot, chatDocument }: Props) {
  const task = bot.tasks?.find(row => row.threadId === bot.threadId);
  const dock = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const card = dock.current;
    if (!chatDocument || !card) return;
    let lane: HTMLElement | null = null;
    let previous = "";
    const align = () => {
      if (!lane) return;
      const height = card.offsetHeight;
      lane.style.paddingTop = height + "px";
      card.style.marginBottom = lane.offsetHeight - height + "px";
    };
    const resize = new ResizeObserver(align);
    const release = () => {
      if (!lane) return;
      resize.unobserve(lane);
      lane.style.paddingTop = previous;
      card.style.removeProperty("margin-bottom");
      lane = null;
    };
    const attach = () => {
      if (lane?.isConnected) return;
      release();
      lane = chatDocument.querySelector<HTMLElement>(".chat-composer-lane");
      if (!lane) return;
      previous = lane.style.paddingTop;
      resize.observe(lane);
      align();
    };
    const observer = new MutationObserver(attach);
    observer.observe(chatDocument.body, { childList: true, subtree: true });
    resize.observe(card);
    attach();
    return () => {
      observer.disconnect();
      release();
      resize.disconnect();
    };
  }, [chatDocument, task?.taskState]);
  if (!task?.taskState) return null;
  return <div ref={dock} className={`relative z-10 col-start-1 row-start-3 w-full self-end bg-app ${CHAT_COLUMN_CLASS}`}>
    <TaskRecoveryCard bot={bot} packet={task.taskState} turns={task.usage?.turns ?? 0} />
  </div>;
}

export function ChatCards(props: Props) {
  return <>
    <Recovery {...props} />
    <PendingCards bot={props.bot} />
  </>;
}

function PendingCards({ bot }: { bot: Bot }) {
  const dispatch = useStoreDispatch();
  const rows = visibleMessages(bot);
  const approvals = useMemo(() => pendingApprovals(rows), [rows]);
  const pending = approvals[0];
  const cards = useMemo(() => shownCards(rows), [rows]);
  const dock = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (dock.current && pending) dock.current.scrollTop = dock.current.scrollHeight;
  }, [pending?.requestId, cards.length]);
  if (!cards.length && !pending) return null;
  return <div ref={dock} data-chat-cards className="relative z-10 col-start-1 row-start-2 max-h-[45vh] overflow-y-auto pb-3">
    <div className={`${CHAT_COLUMN_CLASS} flex flex-col gap-3 px-5 pt-3 max-md:px-3`}>
      {cards.map(row => <T3PostedCard key={row.id} bot={bot} message={row} rows={rows}
        onAnswer={answer => dispatch({ type: "answerCard", botId: bot.id, messageId: row.id, answer })} />)}
      {pending && <div key={pending.requestId} data-pending-approval className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-accent/40 bg-card">
        <PendingApprovalPanel pending={pending} count={approvals.length} index={0} />
        <PendingApprovalActions pending={pending} threadId={bot.threadId} bot={bot} waitForAnswer
          onCancelTurn={() => dispatch({ type: "interrupt", botId: bot.id })} />
      </div>}
    </div>
  </div>;
}
