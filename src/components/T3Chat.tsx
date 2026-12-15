import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { ArrowDown, ArrowUp, CornerUpRight, ListPlus, Pencil, Play, Square, X } from "lucide-react";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { composerEnterIntent } from "@/lib/composer-enter";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { shortcutLabel } from "@/lib/shortcuts";
import { useI18n } from "@/lib/i18n";
import { useReplyFocus, useReplyTargetInView } from "@/lib/reply-focus";
import { usePresence } from "@/lib/use-presence";
import { useThreadMessage } from "@/lib/message-pages";
import { findRowSelector } from "@/lib/chat-find";
import { usageAccount } from "@/lib/accounts";
import { isTerminalSkin, isTerminalToolSkin, useSkin } from "@/lib/skins";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { liveActivityLabel } from "@/lib/live-activity";
import { stateForBot } from "@/lib/mascot";
import { turnPhase, turnStageLabel } from "@/lib/turn-stage";
import { workerAnchors, listedSessionId, shownWorkers } from "@/lib/worker-runs";
import { chatWorkers } from "@/lib/t3-workers";
import { useStore, visibleMessages, type Bot, type Message } from "@/state/store";
import { useT3Session, type T3Session } from "@/state/t3-session";
import { SteerMarker, showSteer, useModelDividers } from "../../lab/t3/chat/view";
import { ChatView, PinnedBanner, useLivePanes } from "./ChatView";
import { ChatReturn } from "./ChatReturn";
import { MessageMenu, SelectionMenu, messageMenuProps, endSelectMode, type MessageMenuRequest } from "./MessageMenu";
import { ReplyQuote } from "./ReplyQuote";
import { ReactionChips } from "./Reactions";
import { LinkedText } from "./LinkedText";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatPlanMeters } from "./ChatPlanMeters";
import { UsageWaitCard } from "./UsageWaitCard";
import { ModelPickerControl } from "./ModelPicker";
import { BotAvatar } from "./Avatar";
import { DockedPresence, TurnPresence, replySlot, useReplyDock, type ReplyDock } from "./TurnPresence";
import { WorkerRow } from "./WorkerRows";
import { ShowPaneButton } from "./ShowPaneButton";
import { DeviceTag } from "./DeviceSwitcher";
import { SignInCard } from "./SignInCard";
import { MediaViewerProvider } from "./MediaViewerProvider";
import { useComposerIme } from "./Composer";
import { postedCard } from "../../shared/chat-cards";
import { T3PostedCard } from "./T3PostedCard";
import "./T3Chat.css";

type Props = ComponentProps<typeof ChatView>;

export default function T3Chat(props: Props) {
  const task = props.bot.tasks?.find(row => row.threadId === props.bot.threadId);
  if (task?.notesFrom) return <ChatView key={task.threadId} {...props} />;
  return <Column key={props.bot.threadId} {...props} />;
}

const empty: Message[] = [];
const usageIds = new Map([["claudeAgent", "claude"], ["grokAgent", "grok"], ["gemini", "antigravity"]]);
function Column({ bot, hidden, onOpenTerminalPane, onOpenTerminal, focusComposerBlocked }: Props) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const chat = useT3Session(bot.id, bot.threadId, state.instances, bot.pendingModelSelection ?? bot.modelSelection);
  const thread = chat.bot;
  const rows = thread ? visibleMessages(thread) : empty;
  const engine = chat.picker.state.instances.find(item => item.instanceId === thread?.modelSelection.instanceId);
  const selection = thread?.pendingModelSelection ?? thread?.modelSelection;
  const skin = useSkin();
  const terminal = isTerminalSkin(skin);
  const mascotMotion = state.mascotMotion?.botId === bot.id ? state.mascotMotion : null;
  const account = thread?.trialAccountId;
  const shownEngine = account ? state.instances.find(row => row.instanceId === (usageIds.get(account) ?? account))
    : selection && usageAccount(state.instances, usageIds.get(selection.instanceId) ?? selection.instanceId);
  const instance = chat.picker.state.instances.find(item => item.instanceId === selection?.instanceId);
  const signedOut = instance?.snapshot.authenticated === false;
  const signIn = signedOut && selection && (usageAccount(state.instances, usageIds.get(selection.instanceId) ?? selection.instanceId) ?? instance);
  const missing = selection && chat.picker.state.instances.length > 0 && !signedOut &&
    !instance?.models.options.some(row => row.id === selection.model && (!selection.effort || row.effortLevels?.includes(selection.effort)));
  useLayoutEffect(() => {
    if (selection && instance) dispatch({ type: "t3SidebarModel", threadId: bot.threadId, selection, instance });
  }, [bot.threadId, selection, instance, dispatch]);
  const divider = useModelDividers(rows, engine, chat.picker.state.instances);
  const side = useSidebarSide();
  const scroll = useRef<HTMLDivElement>(null);
  const selectReply = useReplyFocus(chat.selectReply, scroll);
  useReplyTargetInView(scroll, chat.replyTo?.id);
  const [menu, setMenu] = useState<MessageMenuRequest | null>(null);
  const { value: shown, closing } = usePresence(menu);
  const pin = (pinnedMessageId: string) => dispatch({ type: "updateBot", botId: bot.id, patch: { pinnedMessageId } });
  useLayoutEffect(() => {
    if (hidden) setMenu(null);
    return endSelectMode;
  }, [hidden]);
  const byId = useMemo(() => new Map(thread?.messages.map(row => [row.id, row])), [thread?.messages]);
  const follow = useRef(true);
  const jumpTarget = useRef<string | null>(null);
  const jump = (id: string) => {
    const row = scroll.current?.querySelector(findRowSelector(id));
    if (row) {
      follow.current = false;
      row.scrollIntoView({ block: "center" });
    } else if (thread?.hasMore && !chat.disabled) {
      jumpTarget.current = id;
      void chat.older(id);
    }
  };
  const [away, setAway] = useState(false);
  const anchor = useRef<{ height: number; top: number; first: string } | null>(null);
  const runs = useMemo(() => chatWorkers(rows, thread?.workerHistory), [rows, thread?.workerHistory]);
  const live = useLivePanes(bot.id, !!onOpenTerminalPane && !hidden && runs.some(run => run.sessionId),
    state.terminalPanes[bot.id]?.join("\n") ?? "", runs.map(row => row.sessionId).join("\n"), dispatch, runs);
  const panes = runs.length ? live : null;
  const workers = useMemo(() => shownWorkers(runs, panes), [runs, panes]);
  const launches = useMemo(() => workerAnchors(workers, rows.filter(row => row.kind === "launch")), [workers, rows]);
  const question = rows.find(row => row.kind === "options" && row.card?.requestId && !row.card.answered && !row.card.dismissed);
  const request = chat.activity.requests[0] ?? question;
  const activity = chat.activity.tools.filter(row => row.tool?.ok === undefined && row.tool?.name !== "Helper");
  const tail = rows.findLast(row => row.kind !== "launch" && row.kind !== "note");
  const since = thread?.turnStartedAt ?? chat.sendingSince;
  const waiting = Boolean(since && !request && thread?.activity !== "waiting-on-you");
  const tool = chat.activity.tools.findLast(row => row.tool && row.tool.ok === undefined);
  const phase = turnPhase({ signal: thread?.turnStartedAt ? "started" : "preparing", lastMessage: tool,
    streaming: chat.partial || undefined, reasoning: chat.reasoning ? "" : undefined });
  const label = turnStageLabel(phase, liveActivityLabel(tool, showToolCallsEnabled(state.config) || isTerminalToolSkin(skin)));
  const reply: Message | undefined = chat.partial
    ? { id: "stream", parentId: tail?.id, role: "bot", kind: "text", at: since ?? 0 }
    : tail;
  const slot = reply?.role === "bot" && reply.kind === "text" ? replySlot(bot.threadId, reply, rows) : null;
  const docked = useReplyDock(chat.partial && waiting ? slot : null, slot, waiting);
  const avatar = (size: number) => <BotAvatar bot={bot} state={tool ? "working" : "thinking"} size={size}
    forward={false} lookAround={1} trackPointer={false} />;
  const dock: ReplyDock | null = docked && { ...docked, avatar: avatar(24), label, since };
  const last = rows.findLast(row => row.role === "user" && row.kind === "text");
  const latest = () => {
    follow.current = true;
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    setAway(false);
  };
  // A worker patch replaces the message array but adds no conversation content.
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (jumpTarget.current && byId.has(jumpTarget.current)) {
      const id = jumpTarget.current;
      jumpTarget.current = null;
      follow.current = false;
      el.querySelector(findRowSelector(id))?.scrollIntoView({ block: "center" });
      return;
    }
    if (anchor.current && rows[0]?.id !== anchor.current.first) {
      el.scrollTop = anchor.current.top + el.scrollHeight - anchor.current.height;
      anchor.current = null;
    } else if (follow.current) latest();
  }, [rows[0]?.id, tail?.id, tail?.text, chat.partial, chat.queue.length, request?.id, activity.at(-1)?.id, waiting, hidden]);
  const earlier = () => {
    const el = scroll.current;
    if (!el || !rows.length) return;
    follow.current = false;
    anchor.current = { height: el.scrollHeight, top: el.scrollTop, first: rows[0].id };
    void chat.older();
  };
  return <MediaViewerProvider threadId={bot.threadId} messages={rows}>
    <main data-wink-inner="" className="relative flex h-full min-w-0 flex-1 flex-col bg-app text-ink">
      <header className={`@container/chathead flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-5 py-3 max-md:flex-nowrap max-md:py-1.5 ${side === "right" ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT}`}>
        <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden rounded-lg px-1.5 py-1 md:min-w-13 max-md:flex-[0_1000_auto]">
          <button data-orbit-chat-focus-fallback className="flex min-w-0 items-center gap-3 rounded-lg p-1.5 hover:bg-raised"
            onClick={() => dispatch({ type: "toggleSettings", open: true })} title={t("chat.avatarTip")}>
            <BotAvatar bot={bot} state={stateForBot({ ...bot, busy: waiting, messages: rows })} size={28}
              motion={mascotMotion?.kind ?? "none"} motionKey={mascotMotion?.nonce ?? 0} />
            <span className="truncate text-[15px] font-semibold">{bot.name}</span>
          </button>
          <DeviceTag />
        </div>
        <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2 max-md:min-w-0 max-md:shrink max-md:flex-nowrap">
          {thread && <ModelPickerControl bot={thread} dial store={chat.picker} className="max-md:min-w-0" />}
          <ShowPaneButton threadId={bot.threadId} workers={{ name: bot.name, runs: workers, livePanes: panes, onOpenTerminalPane, onOpenTerminal }} />
        </div>
      </header>
      <ChatReturn bot={bot} />
      {thread && <PinnedBanner bot={thread} pinnedId={bot.pinnedMessageId} messages={thread.messages} onJump={jump} onUnpin={() => pin("")} />}
      <div data-orbit-transcript ref={scroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
        onScroll={e => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          setAway(!follow.current);
        }}>
        <div role="log" className={`${CHAT_COLUMN_CLASS} flex w-full flex-col gap-6 px-5 py-6 max-md:px-3`}>
          {thread?.hasMore && <button className="self-center text-sm text-ink-secondary hover:text-ink" disabled={chat.disabled} onClick={earlier}>Show earlier messages</button>}
          {rows.map(row => {
            if (postedCard(row)) return <T3PostedCard key={row.id} bot={bot} message={row} rows={rows} chat={chat} />;
            const worker = launches.get(row.id);
            if (worker) {
              const session = (!worker.run.botId || worker.run.botId === bot.id) && listedSessionId(worker.run, panes);
              return <WorkerRow key={row.id} {...worker} live={!!session && !hidden} onOpenTerminalPane={onOpenTerminalPane} />;
            }
            if (row.kind === "activity" && row.tool?.name.startsWith("error:")) {
              if (row.tool.usageLimit) return <UsageWaitCard key={row.id} botId={bot.id} usageLimit={row.tool.usageLimit}
                message="" retryDisabled={chat.disabled}
                onRetry={row === rows.at(-1) && last && !thread?.busy ? () => void chat.retry(last) : undefined} />;
              return <div role="alert" className="text-sm text-ink-secondary" key={row.id}>{row.tool.name.slice(6)}
                {row === rows.at(-1) && last && !thread?.busy && <button className="ml-3 text-accent" disabled={chat.disabled} onClick={() => void chat.retry(last)}>Retry</button>}
              </div>;
            }
            if (row.kind !== "text" || (!row.text && !row.stopped) || row.quick) return null;
            const user = row.role === "user";
            const menuProps = messageMenuProps(row.text ? { threadId: bot.threadId, message: row, copyText: row.text,
              user: user && !row.from, canPin: !row.placeholder, pinned: row.id === bot.pinnedMessageId } : null, setMenu);
            return <div key={row.id} data-mid={row.id} className="min-w-0">
              {divider(row.id)}
              <div {...menuProps} tabIndex={0} className={`flex flex-col outline-none focus-visible:outline-2 focus-visible:outline-accent ${user ? "items-end" : "items-start"}`}>
                {row.steered && <SteerMarker />}
                {user ? <div data-user-message-bubble data-orbit-message-content className="max-w-[85%] whitespace-pre-wrap break-words">
                  {row.replyToId && <Quote bot={bot} id={row.replyToId} held={byId.get(row.replyToId)} jump={jump} />}
                  <LinkedText text={row.text ?? ""} />
                </div> : row.text && <Answer text={row.text} bot={bot} pictures={row.pictures} />}
                {row.reactions?.length ? <ReactionChips threadId={bot.threadId} message={row} members={[bot]}
                  corner={user ? "right" : "left"} className="static mt-1 mx-3 max-w-full translate-y-0" /> : null}
                {row.stopped && <span className="mt-2 text-sm text-ink-secondary">Run interrupted · Stopped by user</span>}
              </div>
            </div>;
          })}
          {activity.map(row =>
            <div key={row.id} className="text-sm text-ink-secondary">{row.tool?.summary || row.tool?.name}</div>)}
          {chat.partial && <Answer text={chat.partial} bot={bot} streaming />}
          {dock && <DockedPresence {...dock} />}
          <TurnPresence key={bot.threadId} avatar={avatar(36)} visible={waiting && !dock?.live}
            docked={dock?.live} label={label} instant={phase === "responding"} since={since} />
          {chat.queue.map((row, i) => <Queued key={row.queueId} row={row} index={i} chat={chat}>
            {row.replyToId && <Quote bot={bot} id={row.replyToId} held={byId.get(row.replyToId)} jump={jump} />}
          </Queued>)}
        </div>
      </div>
      {shown?.kind === "message" ? (
        <MessageMenu key={`${shown.x},${shown.y}`} {...shown} closing={closing} onClose={() => setMenu(null)}
          onReply={selectReply} onPin={row => pin(row.id === bot.pinnedMessageId ? "" : row.id)}
          onReact={emoji => dispatch({ type: "toggleReaction", threadId: bot.threadId,
            messageId: shown.target.message.id, message: shown.target.message, emoji })} />
      ) : shown ? <SelectionMenu key={`${shown.x},${shown.y}`} {...shown} closing={closing} onClose={() => setMenu(null)} /> : null}
      <div className={`${CHAT_COLUMN_CLASS} relative w-full pb-5 max-md:pb-3`}>
        <div className="px-5 max-md:px-3">
          {away && <button onClick={latest} title="Scroll to bottom" className="absolute bottom-full left-1/2 mb-2 rounded-full bg-control p-2"><ArrowDown size={16} /></button>}
          {chat.error && <div role="alert" className="flex justify-between gap-2 p-2 text-sm text-ink-secondary">{chat.error}<button aria-label="Dismiss" onClick={chat.clearError}><X size={16} /></button></div>}
          {signIn && <SignInCard instance={signIn} help={t("chat.signInHelp", { name: bot.name })} />}
          {missing && <div role="alert" className="p-2 text-sm text-ink-secondary">{t("errors.model")}</div>}
        </div>
        {!terminal && <ChatPlanMeters
          identity={`${bot.id}:${bot.threadId}:${shownEngine?.accountOf ?? shownEngine?.instanceId}`}
          hidden={hidden}
          instanceId={shownEngine?.instanceId}
          windows={shownEngine?.rateLimits?.windows}
          driverKind={shownEngine?.driverKind}
          observedAt={shownEngine?.rateLimits?.observedAt}
          onOpenUsage={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })}
        />}
        <div className="px-5 max-md:px-3">
          {thread && (request?.card ? <Decision key={request.id} card={request.card} chat={chat} /> :
            <Input chat={chat} bot={thread} focus={!hidden && !focusComposerBlocked} latest={latest} />)}
        </div>
      </div>
    </main>
  </MediaViewerProvider>;
}

function Quote({ bot, id, held, jump }: { bot: Bot; id: string; held?: Message; jump: (id: string) => void }) {
  const quoted = useThreadMessage(bot.threadId, id, held);
  return quoted && <div className="mb-2"><ReplyQuote message={quoted} fallbackName={bot.name} compact onJump={() => jump(id)} /></div>;
}

function Answer({ text, bot, pictures, streaming = false }: { text: string; bot: Bot; pictures?: Message["pictures"]; streaming?: boolean }) {
  return <div data-orbit-message="bot" className="w-full min-w-0">
    <div data-orbit-message-content className="w-fit max-w-full rounded-2xl bg-card px-4 py-2.5 text-ink [overflow-wrap:anywhere]">
      <ChatMarkdown text={text} threadId={bot.threadId} baseDir={bot.cwd} savedPictures={pictures} streaming={streaming} reply />
    </div>
  </div>;
}

function Decision({ card, chat }: { card: NonNullable<Message["card"]>; chat: T3Session }) {
  const [text, setText] = useState("");
  const answer = (message: string) => chat.respond(card.requestId!, "answer", message);
  return <div className="max-h-[50dvh] overflow-auto rounded-2xl bg-raised p-4 text-sm">
    <strong>{card.title}</strong>
    <p className="my-3 whitespace-pre-wrap break-words">{card.subtitle}</p>
    <div className="flex flex-wrap items-center justify-end gap-3">
      <button disabled={chat.disabled} onClick={chat.stop}>Stop</button>
      {card.tool ? <>
        <button disabled={chat.disabled} onClick={() => chat.respond(card.requestId!, "deny")}>Deny</button>
        <button className={`${PRIMARY_BUTTON} rounded-full px-4 py-2`} disabled={chat.disabled} onClick={() => chat.respond(card.requestId!, "allow")}>Allow once</button>
      </> : <>
        {card.options.map(option => <button key={option} disabled={chat.disabled} onClick={() => answer(option)}>{option}</button>)}
        <form className="flex w-full gap-2" onSubmit={e => { e.preventDefault(); void answer(text); }}>
          <input aria-label="Answer" className="min-w-0 flex-1 rounded-lg bg-control px-3 py-2" value={text} onChange={e => setText(e.target.value)} />
          <button className={`${PRIMARY_BUTTON} rounded-full px-4 py-2 disabled:opacity-50`} disabled={!text.trim() || chat.disabled}>Submit</button>
        </form>
      </>}
    </div>
  </div>;
}

function Input({ chat, bot, focus, latest }: { chat: T3Session; bot: Bot; focus: boolean; latest: () => void }) {
  const ime = useComposerIme();
  const steer = showSteer(bot);
  const stop = bot.busy && !chat.draft.trim();
  const submit = (after: boolean) => {
    latest();
    if (after && !chat.draft.trim() && chat.queue.length && steer) return chat.changeQueue(chat.queue[0].queueId, "promote");
    return chat.submit(after || (!!bot.busy && !steer));
  };
  const label = stop ? "Stop generation" : !bot.busy ? "Submit message" : steer ? "Steer message" : "Queue message";
  return <div data-chat-composer-main-surface data-orbit-composer-frame className="flex flex-col gap-3 p-3">
    {chat.replyTo && <ReplyQuote message={chat.replyTo} fallbackName={bot.name} onClear={chat.clearReply} />}
    <textarea {...ime.events} data-orbit-composer data-testid="composer-editor" rows={2} autoFocus={focus && !matchMedia("(pointer: coarse)").matches}
      aria-label="Message" placeholder="Ask anything" value={chat.draft} onChange={e => chat.write(e.target.value)}
      className="max-h-48 w-full resize-none bg-transparent px-1 text-sm leading-6 outline-none [field-sizing:content] max-md:text-base"
      onKeyDown={e => {
        if (e.key === "Escape" && chat.replyTo && !ime.read().composing && !e.nativeEvent.isComposing && !e.defaultPrevented) {
          e.preventDefault();
          chat.clearReply();
          return;
        }
        const intent = composerEnterIntent(e, { ...ime.read(), touch: matchMedia("(pointer: coarse)").matches });
        if (intent === "send" || intent === "send-after") { e.preventDefault(); if (!e.repeat) void submit(intent === "send-after"); }
      }} />
    <div className="flex min-w-0 items-center justify-end gap-2">
      {steer && !stop && <button className="p-1 md:hidden" disabled={chat.disabled} onClick={() => submit(true)} aria-label="Queue message"><ListPlus size={18} /></button>}
      <button data-orbit-composer-stop={stop ? "" : undefined} className={`grid size-8 shrink-0 place-items-center rounded-full ${stop ? "bg-danger text-white" : PRIMARY_BUTTON}`}
        disabled={chat.disabled || (!stop && !chat.draft.trim())} aria-label={label} title={steer && !stop ? label + " · " + shortcutLabel("queue") + " to queue" : label}
        onClick={e => stop ? chat.stop() : submit(e.ctrlKey || e.metaKey)}>
        {stop ? <Square className="fill-current" size={12} /> : steer ? <CornerUpRight size={16} /> : bot.busy ? <ListPlus size={16} /> : <Play className="fill-current" size={15} />}
      </button>
    </div>
  </div>;
}

function Queued({ row, index, chat, children }: { row: T3Session["queue"][number]; index: number; chat: T3Session; children: ReactNode }) {
  const [edit, setEdit] = useState(false);
  const [text, setText] = useState(row.text);
  return <div className="flex flex-col items-end gap-1 text-ink-secondary" role="group" aria-label={`Queued message ${index + 1} of ${chat.queue.length}`}>
    {edit ? <textarea className="w-full rounded-xl bg-control p-3 text-ink" value={text} onChange={e => setText(e.target.value)} /> :
      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-[17px] border border-dashed border-ink-secondary/50 px-3 py-2 text-[13px]">{children}{row.text}</div>}
    <div className="flex items-center gap-2 text-xs">
      {edit ? <button disabled={chat.disabled || !text.trim()} onClick={() => chat.changeQueue(row.queueId, "edit", text)}>Update queued message</button> : <>
        {showSteer(chat.bot) && <button className="flex items-center gap-1" disabled={chat.disabled} onClick={() => chat.changeQueue(row.queueId, "promote")}><ArrowUp size={14} /> Send now {index === 0 && <kbd className="rounded bg-control px-1 max-md:hidden">{shortcutLabel("queue")}</kbd>}</button>}
        <button aria-label="Edit queued message" onClick={() => setEdit(true)}><Pencil size={14} /></button>
      </>}
      <button aria-label={edit ? "Cancel" : "Remove queued message"} disabled={chat.disabled} onClick={() => edit ? setEdit(false) : chat.changeQueue(row.queueId, "remove")}><X size={15} /></button>
    </div>
  </div>;
}
