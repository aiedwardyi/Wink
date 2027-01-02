import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Crown, Loader2, Pin, Trash2, Users, X } from "lucide-react";
import { roomConversationPreview } from "@/lib/conversation-preview";
import { forgetBotDrafts } from "@/lib/drafts";
import { api, sameFaces, sameFields, terminalAttentionForBot, terminalPanesForBot, useStoreDispatch, useStoreRead, useStoreSelect, formatTime, previewMessages, type Bot, type Group, type TerminalAttention } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { ConfirmDialog } from "./ConfirmDialog";
import { useNow } from "./PlanUsageBar";
import { RoomPicture } from "./RoomPicture";
import { serverWords } from "@/lib/server-error-text";
import { groupPictureBase, isTeamRoom, roomPictureUrl } from "@/lib/team-rooms";
import { stateForBot } from "@/lib/mascot";
import { cn } from "@/lib/cn";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { botEngine, botModel } from "./BotModelLine";
import { focusComposerOnActivation } from "@/lib/focus-composer";
import { useReturnFocus } from "@/lib/return-focus";
import { isShownMessage } from "@/lib/shown-message";
import { RenameTitle } from "./RenameTitle";
import { KeepGoingMark, keepGoingMarkState } from "./KeepGoingMark";
import { type SidebarDensity } from "@/lib/sidebar-preferences";
import { sidebarPriorityFor } from "@/lib/sidebar-order";
import { sidebarConversationRowTone } from "@/lib/sidebar-row";
import { BOT_DRAG_TYPE } from "@/lib/use-sidebar-drag-scroll";
import { useSidebarChoices } from "@/lib/use-sidebar-layout";
import { chatNeedsYou } from "@/lib/open-question";
import { routineRinging, unseenWakeChat } from "@/lib/routine-ring";
import { formatCollapsedUnreadBadge, groupUnreadCount, unreadReplyCount } from "@/lib/unread";
import { localeTag, useI18n } from "@/lib/i18n";
import { useLoadedJoinedRooms } from "@/lib/joined-rooms";
import { sidebarWorkers } from "@/lib/worker-status";
import { dayNumbers } from "@/lib/turn-rail";
import { turnElsewhere } from "@/lib/turn-stage";
import { noAiYet } from "@/lib/no-ai-yet";
import { terminalAttentionCopy } from "@/lib/notify";
import { shortcutLabel } from "@/lib/shortcuts";

export { compactSidebarModelLabel } from "./BotModelLine";

export const COUNT_BADGE = "pointer-events-none absolute -right-1 -top-1 z-10 flex h-3.5 min-w-3.5 items-center justify-center rounded-[min(4px,var(--radius-lg))] px-[3px] text-[9px] font-semibold leading-none tabular-nums ring-[1.5px]";

const Today = createContext("");

/** Redraws the rows' times when the day turns, and nothing else. */
export function TodayProvider({ children }: { children: ReactNode }) {
  return <Today.Provider value={new Date(useNow()).toDateString()}>{children}</Today.Provider>;
}

function RowTime({ at }: { at: number }) {
  const { t, locale } = useI18n();
  useContext(Today);
  const [day, today] = dayNumbers([at, Date.now()]);
  const ago = today! - day!;
  if (ago === 1) return t("chat.yesterday");
  return formatTime(at, localeTag(locale), ago < 1 ? "time" : ago < 7 ? "weekday" : "date");
}

function UnreadCountBadge({ count, selected }: { count: number; selected: boolean }) {
  const { t } = useI18n();
  const shown = formatCollapsedUnreadBadge(count);
  if (!shown) return null;
  return (
    <span
      data-sidebar-unread-count={count}
      role="img"
      aria-label={t("chrome.unreadReplies", { count })}
      className={cn(COUNT_BADGE, "bg-accent", selected ? "ring-raised" : "ring-panel")}
    >
      {shown}
    </span>
  );
}

interface MenuState {
  botId: string;
  x: number;
  y: number;
}

type BotModel = ReturnType<typeof botModel>;
// A usage report hands every engine out anew at each turn end; the row shows only the model's words and color.
const sameModel = (a: BotModel, b: BotModel) => a === b || Boolean(a && b && sameFields(a, b));

type MemberFace = Pick<Bot, "id" | "name" | "color" | "mascotStyle" | "mascotExpression" | "avatarUrl" | "avatarCrop">;

/** Room avatar: 2–3 overlapping mauses in the same 48px slot a bot gets. */
function StackedMauses({ members, density }: { members: MemberFace[]; density: SidebarDensity }) {
  const iconOnly = density === "icons";
  const slotSize = iconOnly ? "size-12" : density === "compact" ? "size-8" : "size-12";
  const singleSize = iconOnly ? 44 : density === "compact" ? 32 : 48;
  if (members.length <= 1) {
    const b = members[0];
    return (
      <div className={cn("flex shrink-0 items-center justify-center", slotSize)}>
        {b ? <BotAvatar bot={b} state="happy" size={singleSize} animated={false} /> : <Users size={24} className="text-ink-secondary" />}
      </div>
    );
  }
  const crowded = iconOnly && members.length > 3;
  const shown = members.slice(0, crowded ? 2 : 3);
  const extra = members.length - shown.length;
  // Three faces at 30 px with this overlap are 66 px wide, past the 48 px slot.
  const face = crowded || members.length === 3 ? 24 : 30;
  return (
    <div
      data-sidebar-group-avatar-slot
      className={cn("flex shrink-0 items-center justify-center", slotSize, extra > 0 && !iconOnly && "min-w-[84px]")}
    >
      <div className="flex items-center -space-x-3">
        {shown.map((b) => (
          <BotAvatar key={b.id} bot={b} state="happy" size={face} animated={false} />
        ))}
        {extra > 0 && (
          <span
            data-sidebar-group-overflow
            className="z-10 flex size-[22px] items-center justify-center rounded-full border border-hairline/40 bg-raised text-[10px] font-medium text-ink-secondary"
          >
            +{extra}
          </span>
        )}
      </div>
    </div>
  );
}

const GroupListItem = memo(function GroupListItem({
  group,
  density,
  onMenu,
  drag,
  onReselect,
  joined = false,
  picture,
  preview,
  unread,
  at,
}: {
  group: Group;
  density: SidebarDensity;
  onMenu: (menu: { groupId: string; x: number; y: number }) => void;
  drag?: SidebarRowDrag;
  onReselect?: () => void;
  joined?: boolean;
  picture?: string;
  preview?: string;
  unread?: number;
  at?: number;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const readStore = useStoreRead();
  const { selected, working, showToolCalls, ringing } = useStoreSelect((store) => ({
    selected: store.selectedId === group.id,
    working: preview == null && (group.busyBotId || group.working) ? roomConversationPreview(group, store.bots) : undefined,
    showToolCalls: showToolCallsEnabled(store.config),
    ringing: routineRinging(store.routineRuns, group.threadId, group.tasks),
  }), sameFields);
  const text = useMemo(() => preview ?? working ?? roomConversationPreview(group, [], showToolCalls, t), [preview, working, group, showToolCalls, t]);
  const members: MemberFace[] = useStoreSelect((store) => group.memberIds
    .map((id) => store.bots.find((b) => b.id === id))
    .filter((b): b is Bot => Boolean(b)), sameFaces);
  const last = group.messages.findLast(isShownMessage);
  const question = useStoreSelect(store => chatNeedsYou(group, store.routines));
  const asking = question || ringing;
  const unreadCount = useMemo(() => unread ?? groupUnreadCount(group), [unread, group.unread, group.readAt, group.messages, group.hasMore, group.earlierReplies]);
  const lastAt = at ?? last?.at;
  const iconLabel = [asking ? t(question ? "ask.rowHasQuestion" : "routine.rowRang", { name: group.name }) : group.name, unreadCount ? t("chrome.unreadReplies", { count: unreadCount }) : null].filter(Boolean).join(" · ");
  const select = () => {
    if (selected) onReselect?.();
    dispatch({ type: "select", id: group.id });
  };
  const dragProps = drag
    ? {
        draggable: true,
        onDragStart: (event: React.DragEvent) => {
          event.dataTransfer.effectAllowed = "move";
          // a custom type: text fields ignore it, so the row never drops in as text
          event.dataTransfer.setData("application/x-orbit-group", group.id);
          drag.onStart();
        },
        onDragOver: (event: React.DragEvent) => {
          if (!drag.onOver()) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        },
        onDragEnter: (event: React.DragEvent) => {
          if (!drag.onOver()) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        },
        onDragLeave: (event: React.DragEvent) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) drag.onLeave();
        },
        onDrop: (event: React.DragEvent) => {
          event.preventDefault();
          drag.onDrop();
        },
        onDragEnd: drag.onEnd,
      }
    : {};
  // Native drag lives on a plain wrapper div, exactly like BotListItem: the
  // draggable element is never the button itself, so press-then-move from
  // anywhere on the row (avatar, name, preview) initiates the row drag.
  return (
    <div
      className="group relative min-h-12 py-0.5"
      data-sidebar-row
      data-sidebar-row-kind="group"
      data-sidebar-row-id={group.id}
      data-joined-room-row={joined || undefined}
      data-sidebar-needs-you={asking || undefined}
      data-sidebar-chat-unread={unreadCount > 0 || undefined}
      title={density === "icons" ? group.name : undefined}
      {...dragProps}
    >
      {drag?.edge && (
        <span
          data-sidebar-row-drop-marker
          className={cn(
            "pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-accent",
            drag.edge === "top" ? "-top-0.5" : "-bottom-0.5",
          )}
        />
      )}
      <button
        type="button"
        data-list-press={`${group.id}:${group.threadId}`}
        onClick={(e) => {
          select();
          focusComposerOnActivation({
            activatedElement: e.currentTarget,
            settingsOpen: readStore().settingsOpen || readStore().appSettingsOpen,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onMenu({ groupId: group.id, x: e.clientX, y: e.clientY });
        }}
        // the menu must be reachable without a pointer: Shift+F10, and the
        // dedicated ContextMenu key (whose native event carries no useful
        // coordinates) both open it centered on the row
        onKeyDown={(e) => {
          if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            drag?.onMove?.(e.key === "ArrowUp" ? -1 : 1);
            return;
          }
          if (e.key === "Enter") {
            e.preventDefault();
            select();
            focusComposerOnActivation({
              activatedElement: e.currentTarget,
              settingsOpen: readStore().settingsOpen || readStore().appSettingsOpen,
            });
            return;
          }
          if (e.key === " ") {
            e.preventDefault();
            select();
            return;
          }
          if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          onMenu({ groupId: group.id, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        }}
        className={cn(
          "flex w-full items-center rounded-xl text-left",
          density === "icons" ? "justify-center px-1 py-1.5" : density === "compact" ? "gap-2 px-2 py-1.5" : "gap-2 px-3 py-1.5",
          selected ? "bg-raised" : "hover:bg-raised/50",
          asking && "relative needs-you-glow",
        )}
        aria-label={density === "icons" ? iconLabel : undefined}
        aria-keyshortcuts={drag?.onMove ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
      >
        <span className="relative shrink-0">
          {joined ? <RoomPicture src={picture} size={density === "compact" ? 32 : 48} /> : isTeamRoom(group) || group.picture ? <RoomPicture src={roomPictureUrl(groupPictureBase(group), group.picture)} size={density === "compact" ? 32 : 48} /> : <StackedMauses members={members} density={density} />}
          <UnreadCountBadge count={unreadCount} selected={selected} />
        </span>
        <div className={cn("@container/rowtext min-w-0 flex-1", density === "icons" && "hidden")}>
          <div className="flex min-w-0 items-baseline gap-2 overflow-hidden">
            {group.pinned && <Pin size={12} className="-mr-0.5 shrink-0 self-center text-ink-secondary" />}
            <span className={cn("min-w-0 flex-1 truncate text-ink", density === "compact" ? "text-[13px] font-medium" : "text-[14px] font-semibold")}>
              {group.name}
              <span className="sr-only" aria-live="polite">{asking ? t(question ? "ask.hasQuestionSuffix" : "routine.rangSuffix") : ""}</span>
            </span>
            {lastAt !== undefined && (
              <span
                className={cn(
                  "shrink-0 text-xs text-ink-secondary",
                  !group.hosted && !joined && "@max-[10rem]/rowtext:hidden!",
                  !selected && !group.hosted && !joined && "hidden group-hover:inline group-focus-within:inline",
                )}
              >
                <RowTime at={lastAt} />
              </span>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span
              className={cn(
                "truncate text-ink-secondary",
                density === "compact" ? "text-xs leading-tight" : "text-[13px]",
              )}
            >
              {text}
            </span>
          </div>
        </div>
      </button>
    </div>
  );
});

type SidebarRowDrag = {
  edge: "top" | "bottom" | null;
  onStart: () => void;
  onOver: () => boolean;
  onLeave: () => void;
  onDrop: () => void;
  onEnd: () => void;
  onMove?: (direction: -1 | 1) => void;
};

const BotListItem = memo(function BotListItem({
  bot,
  density: listDensity,
  onMenu,
  drag,
  onTerminalAttention,
  onReselect,
  hotkey,
}: {
  bot: Bot;
  density: SidebarDensity;
  onMenu: (menu: MenuState) => void;
  drag?: SidebarRowDrag;
  onTerminalAttention?: (attention: TerminalAttention) => void;
  /** Tapping the row whose chat is already open changes no state, so the phone drawer closes here. */
  onReselect?: () => void;
  /** Its Ctrl+number, shown on hover. */
  hotkey?: number;
}) {
  const { t, locale } = useI18n();
  const dispatch = useStoreDispatch();
  const readStore = useStoreRead();
  // Only what this row shows: a change anywhere else in the store leaves the row as it is.
  const joinedRooms = useLoadedJoinedRooms();
  const state = useStoreSelect((store) => {
    const selected = store.selectedId === bot.id;
    const where = turnElsewhere(bot, store.groups, store.routineRuns, joinedRooms);
    return {
      selected,
      mascotMotion: selected && store.mascotMotion?.botId === bot.id ? store.mascotMotion : null,
      terminalAttention: terminalAttentionForBot(store.terminalAttention, bot.id),
      panes: terminalPanesForBot(store.terminalThreads, bot),
      whereKind: where?.kind,
      whereName: where?.name,
      ringing: routineRinging(store.routineRuns, bot.threadId, bot.tasks),
      unseenWake: unseenWakeChat(store.routineRuns, bot),
    };
  }, sameFields);
  const [renaming, setRenaming] = useState(false);
  const density: SidebarDensity = listDensity === "comfortable" && !sidebarPriorityFor(bot) ? "compact" : listDensity;
  const { selected, mascotMotion } = state;
  const iconOnly = density === "icons";
  useEffect(() => {
    if (iconOnly) setRenaming(false);
  }, [iconOnly]);
  const avatarSize = iconOnly ? 44 : density === "compact" ? 32 : 40;
  // the visible branch, so a version switch changes the row with the chat
  const visible = previewMessages(bot);
  const last = visible.findLast(isShownMessage);
  const model = useStoreSelect((store) => noAiYet(store.instances) ? null : botModel(bot, botEngine(bot, store.instances), t), sameModel);
  const modelLabel = model?.label ?? null;
  const expandedModelLabel = model?.text ?? null;
  const { terminalAttention, unseenWake, whereKind, whereName = "" } = state;
  const terminalCopy = terminalAttention ? terminalAttentionCopy(terminalAttention.reason, locale) : null;
  const { panes } = state;
  const workers = useMemo(() => sidebarWorkers(visible, panes, t, bot.workerPermissions), [visible, panes, t, bot.workerPermissions]);
  const workerStatus = workers?.label;
  const elsewhere = useMemo(() => whereKind ? { kind: whereKind, name: whereName } : null, [whereKind, whereName]);
  const question = useStoreSelect(store => chatNeedsYou(bot, store.routines));
  const asking = question || state.ringing;
  const replies = unreadReplyCount(bot.unread, bot.readAt, visible, bot.unreadFromId, {
    readThrough: bot.readThrough, earlierReplies: bot.hasMore ? bot.earlierReplies : undefined,
  });
  const unreadCount = Math.max(unseenWake?.status === "completed" ? 1 : 0, replies);
  const keepGoing = keepGoingMarkState(bot);
  const keepGoingLabel = keepGoing ? t(keepGoing === "on" ? "bot.keepGoingOnMark" : "bot.keepGoingPausedMark") : undefined;
  const rowClass = cn(
    "flex w-full items-center rounded-xl border text-left",
    iconOnly
      ? "justify-center px-1 py-1.5"
      : density === "compact"
        ? "gap-2 px-2 py-1 pr-10"
        : "gap-2 px-3 py-1.5 pr-12",
    sidebarConversationRowTone(selected),
    asking && "relative needs-you-glow",
  );
  const iconLabel = [bot.name, workerStatus || modelLabel, keepGoingLabel].filter(Boolean).join(" · ");
  const accessibleIconLabel = [asking ? t(question ? "ask.rowHasQuestion" : "routine.rowRang", { name: iconLabel }) : iconLabel, unreadCount ? t("chrome.unreadReplies", { count: unreadCount }) : null].filter(Boolean).join(" · ");
  const body = (
    <>
      <span className={cn("relative shrink-0", iconOnly && "inline-flex")}>
        <BotAvatar
          bot={bot}
          state={stateForBot({ ...bot, messages: visible })}
          size={avatarSize}
          motion={mascotMotion?.kind ?? "none"}
          motionKey={mascotMotion?.nonce ?? 0}
          // Motion means something is happening. A resting bot holds a resting
          // pose - N idle rows bobbing at display rate was most of the app's
          // visible-idle CPU (states are keyword-derived, so "working" can be
          // decorative; busy/unread/motion are the real signals).
          animated={Boolean(bot.busy || elsewhere) || Boolean(bot.unread) || (mascotMotion?.kind ?? "none") !== "none"}
        />
        {model && (
          <span
            data-sidebar-model-dot
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute size-1.5 rounded-full",
              "bottom-0.5 left-0.5",
              selected ? "ring-2 ring-raised" : "ring-2 ring-panel",
            )}
            style={{ backgroundColor: model.accent }}
          />
        )}
        {keepGoing && (
          <span
            data-sidebar-keep-going={keepGoing}
            role="img"
            aria-label={keepGoingLabel}
            className={cn(
              "pointer-events-none absolute bottom-0 right-0 rounded-full",
              selected ? "bg-raised ring-2 ring-raised" : "bg-panel ring-2 ring-panel",
            )}
          >
            <KeepGoingMark state={keepGoing} size={avatarSize >= 44 ? 12 : 10} accent={model?.accent} surface="sidebar" />
          </span>
        )}
        {iconOnly && workers && (
          <span data-sidebar-worker-count={workers.count} role="img" aria-label={workerStatus}
            className={cn(COUNT_BADGE, "bg-accent text-accent-ink", selected ? "ring-raised" : "ring-panel",
              (unreadCount || terminalAttention) && "right-auto -left-1")}>
            {workers.count}
          </span>
        )}
        {terminalAttention && terminalCopy ? (
          <span className="absolute -right-1 -top-1 z-10 flex">
            <button
              type="button"
              data-sidebar-terminal-attention
              data-list-press={terminalAttention.sessionId}
              data-terminal-session-id={terminalAttention.sessionId}
              data-terminal-reason={terminalAttention.reason}
              aria-label={`${bot.name}: ${terminalCopy.tooltip}`}
              title={terminalCopy.tooltip}
              onKeyDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (onTerminalAttention) onTerminalAttention(terminalAttention);
                else dispatch({ type: "ackTerminalAttention", botId: terminalAttention.botId, sessionId: terminalAttention.sessionId });
              }}
              className="flex h-5 min-w-5 items-center justify-center gap-0.5 rounded-sm border border-accent/60 bg-panel px-1 font-mono text-[9px] font-bold leading-none shadow-sm hover:bg-accent/10"
            >
              <span aria-hidden="true" className="text-accent">&gt;_</span>
            </button>
          </span>
        ) : (
          <UnreadCountBadge count={unreadCount} selected={selected} />
        )}
      </span>
      <div
        className={cn(
          "@container/rowtext min-w-0 flex-1",
          iconOnly && "hidden",
          density === "compact" && "group-hover:pr-2 group-focus-within:pr-2 max-md:pr-2",
        )}
      >
        <div className="flex min-w-0 items-baseline gap-2 overflow-hidden">
          <span
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 text-ink",
              density === "compact" ? "text-[13px] font-medium" : "text-[14px] font-semibold",
            )}
          >
            {bot.pinned && <Pin size={12} className="shrink-0 text-ink-secondary" />}
            <RenameTitle
              botId={bot.id}
              key={iconOnly ? "icons" : "expanded"}
              value={bot.name}
              onCommit={(name) => dispatch({ type: "updateBot", botId: bot.id, patch: { name } })}
              editing={renaming}
              onEditingChange={setRenaming}
              className={cn("min-w-0 truncate", !bot.chiefOfStaff && "flex-1")}
              inputClassName={cn(
                "w-full rounded bg-inset px-1 py-0.5",
                density === "compact" ? "text-[13px] font-medium" : "text-[14px] font-semibold",
              )}
            />
            {bot.chiefOfStaff && (
              <span data-sidebar-chief-title role="img" aria-label={t("chrome.chiefOfStaff")} title={t("chrome.chiefOfStaff")} className="shrink-0 text-accent">
                <Crown size={11} aria-hidden="true" />
              </span>
            )}
            <span className="sr-only" aria-live="polite">{asking ? t(question ? "ask.hasQuestionSuffix" : "routine.rangSuffix") : ""}</span>
          </span>
          {last && !renaming && (
            <span
              className={cn(
                "shrink-0 text-xs text-ink-secondary @max-[10rem]/rowtext:hidden!",
                !selected && "hidden group-hover:inline group-focus-within:inline",
              )}
            >
              <RowTime at={last.at} />
            </span>
          )}
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            {workerStatus ? (
              <div data-sidebar-worker-status className={cn("truncate text-ink-secondary", density === "compact" ? "text-xs leading-tight" : "text-[13px]")}>{workerStatus}</div>
            ) : (expandedModelLabel || bot.busy || elsewhere) && (
              <div
                data-sidebar-model-row
                className={cn(
                  "flex min-w-0 items-center gap-1.5 truncate text-ink-secondary",
                  density === "compact" ? "text-xs leading-tight" : "text-[13px]",
                )}
              >
                {expandedModelLabel && <span data-sidebar-model-label className="min-w-0 flex-1 truncate">{expandedModelLabel}</span>}
                {(bot.busy || elsewhere) && (elsewhere
                  ? <span data-sidebar-working-where className={cn("min-w-0 truncate", expandedModelLabel && "max-w-[70%]")}>{t(elsewhere.kind === "routine" ? "chrome.workingOn" : "chrome.workingIn", { name: elsewhere.name })}</span>
                  : <span className="shrink-0 truncate">{t("chrome.working")}</span>)}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    onMenu({ botId: bot.id, x: event.clientX, y: event.clientY });
  };
  const select = () => {
    if (selected) onReselect?.();
    dispatch({ type: "select", id: bot.id, openWake: true });
  };

  // Keep the rename <input> out of role="button" - a button's descendants
  // are presentational, which hides the field from assistive tech.
  if (renaming) {
    return (
      <div
        className={rowClass}
        onContextMenu={onContextMenu}
      >
        {body}
      </div>
    );
  }

  const dragProps = drag
    ? {
        draggable: true,
        onDragStart: (event: React.DragEvent) => {
          if (event.target !== event.currentTarget || event.dataTransfer.types?.length) return;
          event.dataTransfer.effectAllowed = "move";
          // a custom type: text fields ignore it, so the row never drops in as text
          event.dataTransfer.setData(BOT_DRAG_TYPE, bot.id);
          drag.onStart();
        },
        onDragOver: (event: React.DragEvent) => {
          if (!drag.onOver()) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        },
        onDragEnter: (event: React.DragEvent) => {
          if (!drag.onOver()) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        },
        onDragLeave: (event: React.DragEvent) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) drag.onLeave();
        },
        onDrop: (event: React.DragEvent) => {
          event.preventDefault();
          drag.onDrop();
        },
        onDragEnd: drag.onEnd,
      }
    : {};

  return (
    <div
      className="group relative min-h-12 py-0.5"
      data-sidebar-row
      data-sidebar-row-kind="bot"
      data-sidebar-row-id={bot.id}
      data-sidebar-needs-you={asking || undefined}
      data-sidebar-chat-unread={bot.unread || unseenWake?.status === "completed" || undefined}
      data-tooltip={iconOnly ? iconLabel : hotkey ? bot.name : undefined}
      data-tip-key={hotkey ? shortcutLabel("jump", hotkey) : undefined}
      {...dragProps}
    >
      {drag?.edge && (
        <span
          data-sidebar-row-drop-marker
          className={cn(
            "pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-accent",
            drag.edge === "top" ? "-top-0.5" : "-bottom-0.5",
          )}
        />
      )}
      <div
        role="button"
        tabIndex={0}
        data-list-press={`${bot.id}:${unseenWake?.sourceThreadId ?? bot.threadId}`}
        aria-label={iconOnly ? accessibleIconLabel : undefined}
        aria-keyshortcuts={drag?.onMove ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        onClick={(event) => {
          select();
          focusComposerOnActivation({
            activatedElement: event.currentTarget,
            settingsOpen: readStore().settingsOpen || readStore().appSettingsOpen,
          });
        }}
        onKeyDown={(event) => {
          if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
            event.preventDefault();
            drag?.onMove?.(event.key === "ArrowUp" ? -1 : 1);
            return;
          }
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            select();
            focusComposerOnActivation({
              activatedElement: event.currentTarget,
              settingsOpen: readStore().settingsOpen || readStore().appSettingsOpen,
            });
          }
        }}
        onContextMenu={onContextMenu}
        className={rowClass}
      >
        {body}
      </div>
    </div>
  );
});

function ArchivedBotsPanel({
  closing,
  onClose,
  onRestored,
}: {
  closing: boolean;
  onClose: () => void;
  onRestored: (message: string) => void;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const bots = useStoreSelect((state) => state.bots.filter((bot) => bot.hidden), sameFaces);
  const choices = useSidebarChoices(bots, (bot) => bot.id);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [restoringAll, setRestoringAll] = useState(false);
  const [error, setError] = useState("");

  useReturnFocus(dialogRef, !closing);
  useEffect(() => {
    if (closing) return;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busyId && !restoringAll) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busyId, closing, onClose, restoringAll]);

  const restore = async (bot: Bot) => {
    setBusyId(bot.id);
    setError("");
    try {
      const response = await api(`/api/bots/${bot.id}`, {
        method: "PATCH",
        body: JSON.stringify({ hidden: false }),
      });
      dispatch({ type: "botPatched", bot: response.bot });
      dispatch({ type: "select", id: bot.id });
      onRestored(t("chrome.botRestored", { name: bot.name }));
      if (bots.length === 1) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const restoreAll = async () => {
    setRestoringAll(true);
    setError("");
    try {
      const responses = await Promise.all(
        bots.map((bot) =>
          api(`/api/bots/${bot.id}`, {
            method: "PATCH",
            body: JSON.stringify({ hidden: false }),
          }),
        ),
      );
      for (const response of responses) dispatch({ type: "botPatched", bot: response.bot });
      const first = bots[0];
      if (first) dispatch({ type: "select", id: first.id });
      onRestored(t(bots.length === 1 ? "chrome.botsRestoredOne" : "chrome.botsRestoredMany", { count: bots.length }));
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRestoringAll(false);
    }
  };

  return createPortal(
    <div
      data-closing={closing || undefined}
      inert={closing}
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (!busyId && !restoringAll) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role={closing ? undefined : "dialog"}
        aria-modal={!closing || undefined}
        aria-labelledby="archived-bots-title"
        tabIndex={-1}
        className="animate-pop-in flex max-h-[min(680px,calc(100dvh-2rem))] w-full max-w-[760px] flex-col overflow-hidden rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none"
      >
        <header className="flex items-start justify-between gap-4 px-6 pb-4 pt-6 sm:px-8 sm:pt-7">
          <div>
            <h2 id="archived-bots-title" className="text-[22px] font-semibold tracking-[-0.01em] text-ink">{t("chrome.archivedBots")}</h2>
            <p className="mt-1 text-[13px] text-ink-secondary">{t("chrome.archiveKept")}</p>
          </div>
          <div className="flex items-center gap-1">
            {bots.length > 1 && (
              <button
                onClick={() => void restoreAll()}
                disabled={restoringAll || Boolean(busyId)}
                className="flex items-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
              >
                {restoringAll && <Loader2 size={13} className="animate-spin" />}
                {t("chrome.restoreAll")}
              </button>
            )}
            <button
              onClick={onClose}
              disabled={restoringAll || Boolean(busyId)}
              className="flex size-10 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
              aria-label={t("chrome.closeArchived")}
            >
              <X size={21} />
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-7 pt-3 sm:px-8">
          <div className="mb-3 text-[12px] font-medium text-ink-secondary">
            {t("chrome.archivedCount", { count: bots.length })}
          </div>
          <div {...choices.events} className={cn("grid grid-cols-1 gap-x-8", choices.items.length >= 2 && "md:grid-cols-2")}>
            {choices.items.map((bot) => (
              <div key={bot.id} className={cn("flex min-h-[82px] items-center gap-3 border-b border-hairline/35 px-1 py-3", choices.missing(bot) && "invisible")}>
                <BotAvatar bot={bot} state="happy" size={42} animated={false} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px] font-medium text-ink">{bot.name}</div>
                  <div className="mt-0.5 truncate text-[12.5px] text-ink-secondary">{bot.title || t("chrome.botFallback")}</div>
                </div>
                <button
                  data-list-press={bot.id}
                  onClick={() => void restore(bot)}
                  disabled={restoringAll || Boolean(busyId)}
                  className="flex min-w-[78px] items-center justify-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
                >
                  {busyId === bot.id && <Loader2 size={13} className="animate-spin" />}
                  {t("chrome.restore")}
                </button>
              </div>
            ))}
          </div>
          {error && <div role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-[12.5px] text-danger">{error}</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

type TrashedBot = Pick<Bot, "id" | "name" | "color" | "mascotStyle" | "avatarUrl" | "avatarCrop"> & { daysLeft: number };

function RecentlyDeletedPanel({
  bots,
  closing,
  onClose,
  onChanged,
  onRestored,
}: {
  bots: TrashedBot[];
  closing: boolean;
  onClose: () => void;
  onChanged: () => void;
  onRestored: (message: string) => void;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [emptying, setEmptying] = useState(false);
  const [everyPc, setEveryPc] = useState(false);
  const [error, setError] = useState("");
  const busy = Boolean(busyId) || emptying;
  const choices = useSidebarChoices(bots, (bot) => bot.id);

  useEffect(() => {
    let live = true;
    // a connected folder with chat sync off does not copy Empty now to other PCs
    void api("/api/profile-sync")
      .then((body) => {
        if (live) setEveryPc(body?.configured === true && body?.syncChats === true);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  useReturnFocus(dialogRef, !closing);
  useEffect(() => {
    if (closing || confirming) return;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, closing, confirming, onClose]);

  const restore = async (bot: TrashedBot) => {
    setBusyId(bot.id);
    setError("");
    try {
      const response = await api(`/api/bot-trash/${bot.id}/restore`, { method: "POST" });
      dispatch({ type: "botPatched", bot: response.bot });
      dispatch({ type: "select", id: bot.id });
      onRestored(t("chrome.botRestored", { name: bot.name }));
      onChanged();
      if (bots.length === 1) onClose();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(serverWords(cause).includes("open in another app") ? t("chrome.restoreFolderBusy", { name: bot.name }) : message);
    } finally {
      setBusyId(null);
    }
  };

  const emptyNow = async () => {
    setConfirming(false);
    setEmptying(true);
    setError("");
    try {
      const { removed } = await api("/api/bot-trash/empty", { method: "POST" });
      for (const bot of removed ?? []) forgetBotDrafts(bot);
      onChanged();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setEmptying(false);
    }
  };

  const one = bots.length === 1;
  const emptyBody = everyPc
    ? (one ? "chrome.emptyTrashBodyAllPcsOne" : "chrome.emptyTrashBodyAllPcsMany")
    : (one ? "chrome.emptyTrashBodyOne" : "chrome.emptyTrashBodyMany");

  return createPortal(
    <div
      data-closing={closing || undefined}
      inert={closing}
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (!busy && !confirming) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role={closing ? undefined : "dialog"}
        aria-modal={!closing || undefined}
        aria-labelledby="recently-deleted-title"
        tabIndex={-1}
        className="animate-pop-in flex max-h-[min(680px,calc(100dvh-2rem))] w-full max-w-[760px] flex-col overflow-hidden rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50 outline-none"
      >
        <header className="flex items-start justify-between gap-4 px-6 pb-4 pt-6 sm:px-8 sm:pt-7">
          <div className="min-w-0">
            <h2 id="recently-deleted-title" className="flex items-center gap-2 text-[22px] font-semibold tracking-[-0.01em] text-ink">
              <Trash2 size={20} className="shrink-0 text-ink-secondary" aria-hidden="true" />
              {t("chrome.recentlyDeleted")}
            </h2>
            <p className="mt-1 text-[13px] text-ink-secondary">{t("chrome.recentlyDeletedKept")}</p>
          </div>
          <button
            onClick={onClose}
            disabled={busy}
            className="flex size-10 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"
            aria-label={t("chrome.closeRecentlyDeleted")}
          >
            <X size={21} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-7 pt-3 sm:px-8">
          <div className="mb-3 flex items-center justify-between gap-3">
            <span className="text-[12px] font-medium text-ink-secondary">{t("chrome.recentlyDeletedCount", { count: bots.length })}</span>
            {bots.length > 0 && (
              <button
                onClick={() => setConfirming(true)}
                disabled={busy}
                className="flex shrink-0 items-center gap-1.5 rounded-full bg-danger/10 px-3.5 py-2 text-[12.5px] font-medium text-danger hover:bg-danger/15 disabled:opacity-40"
              >
                {emptying && <Loader2 size={13} className="animate-spin" />}
                {t("chrome.emptyNow")}
              </button>
            )}
          </div>
          <div {...choices.events} className={cn("grid grid-cols-1 gap-x-8", choices.items.length >= 2 && "md:grid-cols-2")}>
            {choices.items.map((bot) => (
              <div key={bot.id} className={cn("flex min-h-[82px] items-center gap-3 border-b border-hairline/35 px-1 py-3", choices.missing(bot) && "invisible")}>
                <BotAvatar bot={bot} state="happy" size={42} animated={false} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14px] font-medium text-ink">{bot.name}</div>
                  <div className="mt-0.5 whitespace-nowrap text-[12.5px] text-ink-secondary">
                    {t(bot.daysLeft === 1 ? "chrome.trashDaysLeftOne" : "chrome.trashDaysLeftMany", { count: bot.daysLeft })}
                  </div>
                </div>
                <button
                  data-list-press={bot.id}
                  onClick={() => void restore(bot)}
                  disabled={busy}
                  className="flex min-w-[78px] shrink-0 items-center justify-center gap-1.5 rounded-full bg-raised px-3.5 py-2 text-[12.5px] text-ink hover:bg-raised-hover disabled:opacity-40"
                >
                  {busyId === bot.id && <Loader2 size={13} className="animate-spin" />}
                  {t("chrome.restore")}
                </button>
              </div>
            ))}
          </div>
          {error && <div role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-[12.5px] text-danger">{error}</div>}
        </div>
      </div>
      {confirming && (
        <ConfirmDialog
          title={t("chrome.emptyTrashTitle")}
          body={t(emptyBody, { count: bots.length })}
          confirmLabel={t("chrome.deleteForGood")}
          onConfirm={() => void emptyNow()}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>,
    document.body,
  );
}

export { ArchivedBotsPanel, BotListItem, GroupListItem, RecentlyDeletedPanel };
export type { MenuState, SidebarRowDrag, TrashedBot };
