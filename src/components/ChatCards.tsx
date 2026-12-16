import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { useI18n } from "@/lib/i18n";
import { importOfferId, importOfferFence } from "@/lib/import-links";
import { askUserStatus } from "@/lib/open-question";
import { useStore, useStoreDispatch, visibleMessages, type Bot, type Message } from "@/state/store";
import { isOpenSecret } from "../../shared/credential-request";
import { agenticLine, postedCard } from "../../shared/chat-cards";
import { PendingApprovalActions, PendingApprovalPanel, pendingApprovals } from "./PendingApproval";
import { UsageWaitCard } from "./UsageWaitCard";
import { T3PostedCard } from "./T3PostedCard";
import { ImportProviderButtons } from "./ImportProviderButtons";
import { TaskRecoveryCard } from "./TaskRecoveryCard";

function waiting(rows: Message[], row: Message) {
  const { card, connector } = row;
  if (row.kind === "options") {
    return card?.askUser ? askUserStatus(rows, row).state === "waiting" : !card?.answered && !card?.dismissed;
  }
  if (row.kind === "secret") return !!row.secret && isOpenSecret(row.secret);
  return row.kind === "connector" && !connector?.dismissed && connector?.status !== "connected";
}

/** What still needs the person, plus what the bot posted since their last message. */
export function shownCards(rows: Message[], reviewed?: { id: string; after?: string }) {
  const last = rows.findLastIndex(row => row.role === "user" && row.kind === "text");
  const said = rows.findLastIndex(row => row.kind === "text");
  const stands = rows.findLast(agenticLine);
  return rows.filter((row, index) => {
    if (row.tool?.usageLimit) return said >= 0 && index > said;
    if (agenticLine(row)) return row === stands && said >= 0 && index > said;
    if (row.kind === "options" && row.card?.requestId && row.card.tool) {
      return row.card.answered && !row.card.dismissed &&
        (index > last || (reviewed?.id === row.id && reviewed.after === rows[last]?.id));
    }
    return postedCard(row) && (index > last || waiting(rows, row));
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
    <PostedCards bot={props.bot} />
  </>;
}

// Only a limit needs the account names, so only its card follows the whole store.
function LimitCard({ botId, at, tool }: { botId: string; at: number; tool: NonNullable<Message["tool"]> }) {
  const { state } = useStore();
  return <UsageWaitCard botId={botId} receivedAt={at} message={tool.name.slice(6).trim()} usageProvider={tool.usageProvider}
    usageLimit={tool.usageLimit!} usageWait={tool.usageWait} identities={state.instances.map(instance => instance.snapshot.account)} />;
}

function PostedCards({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const rows = visibleMessages(bot);
  const [closed, setClosed] = useState<string[]>([]);
  const approvals = useMemo(() => pendingApprovals(rows), [rows]);
  const pending = approvals[0];
  // An approval can outlive the next send. Keep its result until the person writes again.
  const [reviewed, setReviewed] = useState<{ id: string; after?: string }>();
  const after = pending && rows.findLast(row => row.role === "user" && row.kind === "text")?.id;
  if (pending && (reviewed?.id !== pending.message.id || reviewed.after !== after)) {
    setReviewed({ id: pending.message.id, after });
  }
  const cards = useMemo(() => shownCards(rows, reviewed).filter(row => !closed.includes(row.id)), [rows, closed, reviewed]);
  const dock = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (dock.current && pending) dock.current.scrollTop = dock.current.scrollHeight;
  }, [pending?.requestId, cards.length]);
  const prompt = useMemo(() => {
    const reply = rows.at(-1);
    if (!reply?.importOffer || !reply.text || reply.id !== importOfferId(rows)) return;
    // importOfferId already verified the entire localized prompt fence.
    return reply.text.slice(importOfferFence(reply.text) + "```text\n".length).split("\n```", 1)[0];
  }, [rows]);
  if (!cards.length && !pending && !prompt) return null;
  return <div ref={dock} data-chat-cards className="relative z-10 col-start-1 row-start-2 max-h-[45vh] overflow-y-auto pb-3">
    <div className={`${CHAT_COLUMN_CLASS} flex flex-col gap-3 px-5 pt-3 max-md:px-3`}>
      {prompt && <ImportProviderButtons prompt={prompt} />}
      {cards.map(row => <div key={row.id} className="relative">
        {row.tool?.usageLimit ? <LimitCard botId={bot.id} at={row.at} tool={row.tool} />
          : <T3PostedCard bot={bot} message={row} rows={rows}
            onAnswer={answer => dispatch({ type: "answerCard", botId: bot.id, messageId: row.id, answer })} />}
        {!waiting(rows, row) && <button type="button" aria-label={t("show.close")} onClick={() => setClosed(ids => [...ids, row.id])}
          className="absolute right-2 top-2 grid size-7 place-items-center rounded-full bg-app/80 text-ink-secondary hover:text-ink">
          <X size={14} />
        </button>}
      </div>)}
      {pending && <div key={pending.requestId} data-pending-approval className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-accent/40 bg-card">
        <PendingApprovalPanel pending={pending} count={approvals.length} index={0} />
        <PendingApprovalActions pending={pending} threadId={bot.threadId} bot={bot} waitForAnswer
          onCancelTurn={() => dispatch({ type: "interrupt", botId: bot.id })} />
      </div>}
    </div>
  </div>;
}
