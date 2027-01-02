import { Activity, startTransition, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useOptimistic, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Loader2, Menu } from "lucide-react";
import {
  StoreProvider,
  api,
  openNotificationTarget,
  shownProfile,
  terminalAttentionForBot,
  terminalAttentionCount,
  terminalAttentionKey,
  initialState,
  sameFields,
  useStore,
  useStoreDispatch,
  useStoreRead,
  useUncoveredThread,
  useStoreSelect,
  visibleMessages,
  visibleNotificationThread,
  type Bot,
  type Group,
  type TerminalAttention,
} from "@/state/store";
import { collapsedUnreadCount, unreadConversationCount } from "@/lib/unread";
import { anyChatNeedsYou, openQuestions } from "@/lib/open-question";
import { anyRoutineRinging, routineChatOnScreen } from "@/lib/routine-ring";
import { useArrivalGlow } from "@/lib/arrival-glow";
import { listedGroups, preferredStartupSelectionId } from "@/lib/sidebar-order";
import { DRAWER_BADGE, DRAWER_BUTTON_LEFT, DRAWER_BUTTON_RIGHT } from "@/lib/drawer-button";
import { loadSidebarOrder, useSidebarSide } from "@/lib/sidebar-preferences";
import { Sidebar } from "@/components/Sidebar";
import { useSidebarRooms } from "@/components/SidebarRooms";
import { ChatView, warmCallViews } from "@/components/ChatView";
import { useChatNoticeHistory } from "@/components/ChatNotice";
import { PointAsk } from "@/lib/point-ask";
import { GroupView } from "@/components/GroupView";
import { BoardView } from "@/components/BoardView";
import { JoinedRoomView } from "@/components/JoinedRoomView";
import { TeamRoomView } from "@/components/TeamRoomView";
import { canEditRoom, isTeamRoom, joinedRoomIdOf, joinedSelection } from "@/lib/team-rooms";
import { isForumSelection } from "@/lib/board";
import { useJoinedRooms } from "@/lib/joined-rooms";
import { afterFirstList } from "@/lib/first-list";
import { useHostBotPhotos, useProfilePhotos, useRoomPortraits } from "@/lib/room-portraits";
import { useRoomModels } from "@/lib/room-models";
import { StorageHeadsUp } from "@/components/StorageHeadsUp";
import { useRoomSheet } from "@/components/TeamRoomMenu";
import { useAiUpdateChecks } from "@/lib/ai-updates";
import { GlobalTooltip } from "@/components/GlobalTooltip";
import { CallHostSlot, warmCallSlots } from "@/components/CallSlots";
import { LazyView, OverlayCover } from "@/components/LazyView";
import { OrbitMark } from "@/components/OrbitMark";
import { DesktopCapabilitiesProvider } from "@/components/DesktopCapabilities";
import { firstLaunchConnectInstances, hasInstalledEngine, isEmptyEngineLaunch, isFriendsEngine, supportedForSetup } from "@/lib/engine-rail";
import { defaultModelSelection } from "@/lib/default-engine";
import { keepNoAiYet, noAiYet } from "@/lib/no-ai-yet";
import { useInstallSignIns } from "@/lib/use-engine-install";
import { I18nProvider, useI18n } from "@/lib/i18n";
import { canWatch, closePane, followChat, openPaneTool, parkPane, togglePaneTool, unparkPane, useVerifyWatch, verifyCardIn } from "@/lib/verify-watch";
import { useReplaysHere } from "@/lib/verify-replays";
import { chatFolder, projectFolder } from "@/lib/folder-row-drop";
import { useRowsToPage } from "@/lib/thread-stream";
import { hydrationTurnThread } from "@/lib/turn-stage";
import { useRightSlot, type SlotPanel } from "@/lib/right-slot";
import { endPaneHop, hopTab, PANE_KEY, paneHop, paneTabs, type PaneHop, PANE_TOOLS, setFront, takeTurn, useAutoShow, useCheckThread, useMapThread, useMediaThread, useFoldersThread, useShowItem, useTerminalThread, useTimelineThread, useToolsThread, useWorkersThread } from "@/lib/show-pane";
import { landStart, questionsHere, useLanded, useStartFlow } from "@/lib/start-flow";
import { LIVE_VERIFY_V0 } from "../shared/live-verify";
import { buildTerminalNotification, showNotification, type NotificationTarget } from "@/lib/notify";
import { terminalPopupsEnabled } from "@/lib/terminal-popups";
import { ChatPeekParts, ChatPreviewContext } from "@/lib/chat-preview";
import { altDigitSelectsPane, backquoteTogglesTerminal, workerPaneOrder } from "@/lib/terminal-hotkeys";
import { optionTypes, shortcutCode, sidebarBotIds } from "@/lib/shortcuts";
import { workerRuns } from "@/lib/worker-runs";
import { useTerminalPanes } from "@/lib/terminal-panes";
import { rememberTerminalOpened, schedulePrestart } from "@/lib/terminal-prestart";
import { useWebTerminalBridge } from "@/lib/web-terminal-bridge";
import { composerNeedsTap, focusComposerOnActivation } from "@/lib/focus-composer";
import { answerFromStore } from "@/lib/live-call/active";
import { watchWebPush, webPushCall, webPushSupported, webPushTarget } from "@/lib/web-push";
import { closeReadAlerts, joinedReadState } from "@/lib/read-alerts";
import { isPhone, swipeChatIds } from "@/lib/phone-swipe";
import { useDrawerSwipe, useIsPhone, usePhoneSwipe, type PhoneSwipePeek } from "@/lib/use-phone-swipe";
import { BackNavigation, backDepth, followSelection, trailTarget, type BackLayer } from "@/lib/back-navigation";
import { SKINS, applySkin, nextSkin, readSkin, type SkinId } from "@/lib/skins";
import { Presence, usePresence } from "@/lib/use-presence";
import { lazyView, useStaleBuildReload } from "@/lib/stale-build";
import { warmDesktopSettings, warmViews } from "@/lib/warm-views";
import { noteBackStack, watchDeadTaps } from "@/lib/chat-switch-diag";
import { markColdOpen, noteCacheShown, noteChatShown, noteTerminalOpened, startWarmOpenTiming } from "@/lib/cold-open-timing";
import { startIdleMotion } from "@/lib/idle-motion";
import { useMonoHud } from "@/lib/use-mono-hud";
import { useUsageOrderSync } from "@/lib/usage-order";
import { statsOnUnlessChosen, trackFeature, trackScreen } from "@/lib/usage-stats";
import "@/components/VerifyWatch.css";

const Onboarding = lazyView(() => import("@/components/Onboarding").then((m) => ({ default: m.Onboarding })));
const SettingsPanel = lazyView(() => import("@/components/SettingsPanel").then((m) => ({ default: m.SettingsPanel })));
const RoomDetailsPanel = lazyView(() => import("@/components/RoomDetailsPanel").then((m) => ({ default: m.RoomDetailsPanel })));
const PluginsPanel = lazyView(() => import("@/components/PluginsPanel").then((m) => ({ default: m.PluginsPanel })));
const InspectorPanel = lazyView(() => import("@/components/InspectorPanel").then((m) => ({ default: m.InspectorPanel })));
const SettingsModal = lazyView(() => import("@/components/SettingsModal").then((m) => ({ default: m.SettingsModal })));
const NoEngines = lazyView(() => import("@/components/NoEngines").then((m) => ({ default: m.NoEngines })));
const CommandPalette = lazyView(() => import("@/components/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const CreateBotSheet = lazyView(() => import("@/components/CreateBotSheet").then((m) => ({ default: m.CreateBotSheet })));
const ShowPane = lazyView(() => import("@/components/ShowPane").then((m) => ({ default: m.ShowPane })));
const TerminalWorkspace = lazyView(() => import("@/components/TerminalWorkspace").then((m) => ({ default: m.TerminalWorkspace })));
const RemoteTerminalView = lazyView(() => import("@/components/RemoteTerminalView").then((m) => ({ default: m.RemoteTerminalView })));

function BootFallback({
  label,
  mark = false,
}: {
  label?: string;
  mark?: boolean;
}) {
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-app text-ink-secondary">
      <Loader2 size={20} className="animate-spin" />
      {label ? <div className="flex items-center gap-2 text-[14px]">{mark ? <OrbitMark size={20} shadow="tight" /> : null}{label}</div> : null}
    </main>
  );
}

/** index.html's connecting page, so nothing empty shows between it and setup's first card. */
function Connecting() {
  const { t } = useI18n();
  return (
    <div className="orbit-inset-aware fixed inset-0 z-50 flex items-center justify-center gap-2 bg-app text-[15px] text-ink-secondary">
      <OrbitMark size={20} shadow="tight" />{t("chrome.connecting")}
    </div>
  );
}

/** Selecting a bot that no longer exists falls back to the sidebar's own
 * first item, never raw server creation order. */
function fallbackStartupBot(bots: Bot[], groups: Group[]): Bot | undefined {
  const id = preferredStartupSelectionId(bots, groups, loadSidebarOrder());
  return bots.find((b) => b.id === id) ?? bots[0];
}

function PhoneChatPages({ id, enabled, menuVisible, hidden, rider, order, onSelect, children }: {
  id: string;
  enabled: boolean;
  menuVisible: boolean;
  hidden: boolean;
  rider: RefObject<HTMLElement | null>;
  order: () => string[];
  onSelect: (id: string) => void;
  children: (id: string, preview: boolean) => ReactNode;
}) {
  const [peek, setPeek] = useState<PhoneSwipePeek | null>(null);
  const [slot, setSlot] = useState(0);
  const showPeek = useCallback((next: PhoneSwipePeek | null) => {
    // The neighbor mounts off the drag's frames; its release stays inside the landing flush.
    if (next) startTransition(() => setPeek(next));
    else setPeek(null);
  }, []);
  const select = useCallback((target: string) => {
    setSlot((current) => 1 - current);
    onSelect(target);
  }, [onSelect]);
  const stage = usePhoneSwipe(id, enabled, select, rider, order, showPeek);
  const neighbor = menuVisible && peek?.from === id ? peek : null;
  return <div ref={stage} className="relative flex min-h-0 min-w-0 flex-1" inert={hidden} aria-hidden={hidden}>
    {[{ key: slot, id, preview: false }, ...(neighbor ? [{ key: 1 - slot, id: neighbor.id, preview: true }] : [])].map((page) =>
      <div key={page.key} data-phone-chat-page={page.id} className="flex min-h-0 min-w-0 flex-1"
        style={page.preview ? { position: "absolute", top: 0, bottom: 0, left: `${(neighbor?.step ?? 0) * 100}%`, width: "100%" } : undefined}
        inert={page.preview} aria-hidden={page.preview || undefined}>
        <ChatPeekParts id={page.id} preview={page.preview}>{children(page.id, page.preview)}</ChatPeekParts>
      </div>,
    )}
  </div>;
}

const SHELL_FIELDS = [
  "config", "cachedProfile", "instances", "selectedId", "hydrated", "connected", "botsUnreadable", "revealed", "createBotOpen", "terminalAttention",
  "settingsOpen", "inspectorOpen", "appSettingsOpen", "appSettingsSection", "pluginsOpen",
] as const;

/** Follows every chat without drawing: here a line in another chat does not redraw the shell. */
function ChatChores() {
  const { state } = useStore();
  const readStore = useStoreRead();
  const joinedRooms = useJoinedRooms();
  useRoomPortraits(joinedRooms, state.bots);
  useHostBotPhotos(state.bots, state.groups);
  useProfilePhotos(joinedRooms, state.config?.profile?.avatarUrl, state.groups.some((group) => group.hosted));
  useRoomModels(joinedRooms, state.bots, state.groups, state.instances);
  const unreadCount = unreadConversationCount(state.bots, state.groups, joinedRooms) + terminalAttentionCount(state.terminalAttention);
  useEffect(() => {
    window.ogb?.setUnreadCount?.(unreadCount);
  }, [unreadCount]);
  useEffect(() => void answerFromStore(readStore()), [state.bots, state.hydrated, state.config, readStore]);
  const readChats = [...state.bots, ...state.groups, ...joinedReadState(joinedRooms)].map((chat) => (chat.unread ? "" : `${chat.id}:${chat.readAt}`)).join(" ");
  const latestJoined = useRef(joinedRooms);
  latestJoined.current = joinedRooms;
  useEffect(() => {
    if (webPushSupported()) void closeReadAlerts(() => [...readStore().bots, ...readStore().groups, ...joinedReadState(latestJoined.current)]).catch(() => {});
  }, [readChats, readStore]);
  const taskbarBusy = state.bots.some((candidate) => candidate.busy)
    || state.groups.some((group) => group.working || group.busyBotId)
    || joinedRooms.some((room) => room.myBots?.some((bot) => bot.working));
  useEffect(() => {
    window.ogb?.setTaskbarBusy?.(taskbarBusy);
  }, [taskbarBusy]);
  return null;
}

function PointAskHost({ bot, group }: { bot?: Bot; group?: Group }) {
  const { state, dispatch } = useStore(["bots", "groups", "connected"]);
  return <PointAsk bot={bot} group={group} state={state} dispatch={dispatch} />;
}

/** One chat by id, so a page beside the open one stays live too. */
function PageChat({ id, children }: { id: string; children: (group: Group | undefined, bot: Bot | undefined) => ReactNode }) {
  const { group, bot } = useStoreSelect((store) => ({
    group: store.groups.find((each) => each.id === id),
    bot: store.bots.find((each) => each.id === id),
  }), sameFields);
  return children(group, bot);
}

/** The chat under the Forum: it wakes after the way out has been drawn. */
function ChatBelow({ forum, closing, children }: { forum: boolean; closing: boolean; children: ReactNode }) {
  const left = !useDeferredValue(forum);
  return <Activity mode={forum || closing && !left ? "hidden" : "visible"}>{children}</Activity>;
}

function DrawerButton({ open, onOpen, syncBack, terminal, ...props }: ComponentProps<"button"> & {
  open: boolean;
  onOpen: () => void;
  syncBack?: (open: boolean) => void;
  terminal: boolean;
}) {
  const dispatch = useStoreDispatch();
  const [expanded, expand] = useOptimistic(open);
  const preview = !syncBack;
  useLayoutEffect(() => {
    if (preview) return;
    // The store must know the chat is covered before another reply can clear its badge.
    startTransition(() => dispatch({ type: "setWorkspaceOpen", open: terminal || expanded }));
  }, [preview, expanded, terminal, dispatch]);
  useEffect(() => syncBack?.(expanded));
  return <button {...props} aria-expanded={expanded} onClick={() => startTransition(() => { expand(true); onOpen(); })} />;
}

function Shell({ onboardingOpen }: { onboardingOpen: boolean }) {
  const { t, locale } = useI18n();
  const { state, dispatch, refreshInstances, chatChoice } = useStore(SHELL_FIELDS);
  const readStore = useStoreRead();
  useUsageOrderSync();
  const aiChecked = useAiUpdateChecks(state.instances, refreshInstances);
  const handledTerminalAttention = useRef(new Set<string>());
  const pendingTerminalAcknowledgements = useRef(new Map<string, Set<string>>());
  const joinedRooms = useJoinedRooms();
  const latestJoined = useRef(joinedRooms);
  useLayoutEffect(() => {
    latestJoined.current = joinedRooms;
  }, [joinedRooms]);
  const sidebarChats = useSidebarRooms().state;
  // The button is md:hidden: at desktop width its animation never runs, so an
  // ungated glow would sit flagged until a later resize replays it. Gating on
  // visibility consumes the arrival instead.
  const phoneMenuVisible = useIsPhone();
  const { menuUnread, menuQuestion, menuRoutine } = useStoreSelect((store) => {
    if (!phoneMenuVisible) return { menuUnread: false, menuQuestion: false, menuRoutine: false };
    const chats = [...store.bots, ...listedGroups(store.groups)];
    const exceptId = routineChatOnScreen(store) ? store.selectedId : undefined;
    return {
      menuUnread: collapsedUnreadCount(store.bots, store.groups, store.selectedId, joinedRooms) > 0,
      menuQuestion: anyChatNeedsYou(chats, exceptId, store.routines),
      menuRoutine: anyRoutineRinging(store.routineRuns, chats, exceptId),
    };
  }, sameFields);
  const menuAsking = menuQuestion || menuRoutine;
  // Mobile-only drawer state. Above md, none of these properties are emitted
  // at all — Sidebar scopes every mobile class with max-md: rather than
  // cancelling them with md:, which would still emit a translate value and
  // turn the aside into a containing block for its fixed descendants (see
  // Sidebar.tsx's className comment).
  const [drawerWanted, setDrawerOpen] = useState(false);
  // rotating to the wide layout hides the drawer, so it must not keep a Back entry or a scrim there
  const drawerOpen = phoneMenuVisible && drawerWanted;
  const menuArrival = useArrivalGlow(
    phoneMenuVisible ? [...sidebarChats.bots.filter((bot) => !bot.hidden), ...sidebarChats.groups]
      .filter((chat) => chat.id !== state.selectedId && joinedRoomIdOf(chat.id) === null)
      .map((chat) => chat.id) : [],
    { enabled: !drawerOpen && phoneMenuVisible, asking: menuAsking },
  );
  const [themeToast, setThemeToast] = useState<string | null>(null);
  useEffect(() => {
    const copied = () => setThemeToast(t("startCard.copied"));
    window.addEventListener("orbit:guest-link-copied", copied);
    return () => window.removeEventListener("orbit:guest-link-copied", copied);
  }, [t]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [messageMenuOpen, setMessageMenuOpen] = useState(false);
  const [backLayers, setBackLayers] = useState<BackLayer[]>([]);
  const [sidebarOverlay, setSidebarOverlay] = useState<string | null>(null);
  const modelPickerIds = useRef(new Set<string>());
  const [terminalViews, setTerminalViews] = useState<Record<string, boolean>>({});
  const [paneFocus, setPaneFocus] = useState<{ sessionId: string | null; botId?: string; workerOnly?: boolean } | null>(null);
  const paneRequest = useRef(0);
  const terminalHop = useRef<PaneHop | null>(null);
  const shownPaneOrder = useRef<{ botId: string; order: string[]; pane?: string | null } | null>(null);
  const onPaneOrder = useCallback((botId: string, order: string[] | null, pane?: string | null) => {
    if (order) shownPaneOrder.current = { botId, order, pane };
    else if (shownPaneOrder.current?.botId === botId) shownPaneOrder.current = null;
  }, []);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const sidebarOnRight = useSidebarSide() === "right";
  const conversationRef = useRef<HTMLDivElement>(null);
  const { group, picked } = useStoreSelect((store) => {
    const group = store.groups.find((g) => g.id === store.selectedId);
    return { group, picked: group ? undefined : store.bots.find((b) => b.id === store.selectedId) ?? fallbackStartupBot(store.bots, store.groups) };
  }, sameFields);
  const joinedId = joinedRoomIdOf(state.selectedId);
  const forum = isForumSelection(state.selectedId);
  const bot = joinedId || forum ? undefined : picked;
  useChatNoticeHistory(bot ? undefined : state);
  useMonoHud(bot, state.instances);
  const terminalThread = useTerminalThread();
  // a desktop terminal is the side pane's Terminal tab; a phone's covers the chat
  const terminalOpen = Boolean(bot && (phoneMenuVisible ? terminalViews[bot.id] : terminalThread === bot.threadId));
  const terminalCovers = terminalOpen && phoneMenuVisible;
  const terminalMounted = Boolean(bot && (terminalViews[bot.id] !== undefined || terminalOpen));
  // One box holds the terminal view: the Terminal tab hosts it on desktop, the overlay parks it otherwise.
  const [terminalBox] = useState(() => Object.assign(document.createElement("div"), { style: "display: contents" }));
  const terminalPark = useRef<HTMLDivElement | null>(null);
  const parkTerminal = useCallback((park: HTMLDivElement | null) => {
    terminalPark.current = park;
    if (park && !terminalBox.isConnected) park.append(terminalBox);
  }, [terminalBox]);
  const terminalShell = useMemo(() => ({ box: terminalBox, park: () => terminalPark.current?.append(terminalBox) }), [terminalBox]);
  const webTerminal = useWebTerminalBridge(bot?.id, state.config?.features?.terminalLive === true, terminalOpen);
  // stable: a fresh one re-renders the whole transcript on every chat and terminal switch
  const botId = bot?.id;
  const botThreadId = bot?.threadId;
  const openTerminal = useCallback(() => {
    if (!botId || !botThreadId) return;
    if (!phoneMenuVisible) {
      if (terminalThread !== botThreadId) terminalHop.current = paneHop(botThreadId);
      return openPaneTool("terminal", botThreadId, undefined);
    }
    trackScreen("terminal");
    trackFeature("terminal.open");
    setTerminalViews((views) => ({ ...views, [botId]: true }));
  }, [botId, botThreadId, phoneMenuVisible, terminalThread]);
  useEffect(() => {
    if (!terminalOpen) terminalHop.current = null;
  }, [terminalOpen]);
  // The first open mounts the view; it then stays mounted, so the shell never reloads.
  useLayoutEffect(() => {
    if (botId && terminalOpen && terminalViews[botId] === undefined) setTerminalViews((views) => ({ ...views, [botId]: false }));
  }, [botId, terminalOpen, terminalViews]);
  const openTerminalPane = useCallback((sessionId: string, workerOnly = false) => {
    openTerminal();
    if (botId) setPaneFocus({ sessionId, botId, workerOnly });
  }, [botId, openTerminal]);
  const openMainTerminal = useCallback(() => {
    openTerminal();
    if (botId) setPaneFocus({ sessionId: null, botId });
  }, [botId, openTerminal]);
  const botPaneFocus = paneFocus?.botId && paneFocus.botId !== botId ? null : paneFocus;
  // The tap, before the remote view's chunk loads; a focus an earlier open already used names no pane.
  // A layout effect: a reopened view is still mounted, and its passive effect starts the read.
  const seenFocus = useRef(botPaneFocus);
  useLayoutEffect(() => {
    if (terminalOpen && !webTerminal) noteTerminalOpened(botPaneFocus === seenFocus.current ? undefined : botPaneFocus?.sessionId);
  }, [terminalOpen, botId]);
  useEffect(() => {
    seenFocus.current = botPaneFocus;
  }, [botPaneFocus]);
  useEffect(() => {
    setPaneFocus((focus) => focus?.botId && focus.botId !== botId ? null : focus);
  }, [botId]);
  const clearTerminalAttention = (attention: Pick<TerminalAttention, "botId" | "sessionId">) => {
    const key = terminalAttentionKey(attention.botId, attention.sessionId);
    const sessions = pendingTerminalAcknowledgements.current.get(attention.botId);
    sessions?.delete(attention.sessionId);
    if (sessions?.size === 0) pendingTerminalAcknowledgements.current.delete(attention.botId);
    handledTerminalAttention.current.delete(key);
    dispatch({ type: "ackTerminalAttention", botId: attention.botId, sessionId: attention.sessionId });
  };
  const acknowledgeTerminalAttention = (attention: Pick<TerminalAttention, "botId" | "sessionId">) => {
    clearTerminalAttention(attention);
    const acknowledge = window.ogb?.terminal?.acknowledge;
    if (acknowledge) void acknowledge(attention.sessionId).catch(() => {});
  };
  const requestTerminalAcknowledgement = (attention: Pick<TerminalAttention, "botId" | "sessionId">) => {
    const sessions = pendingTerminalAcknowledgements.current.get(attention.botId) ?? new Set<string>();
    sessions.add(attention.sessionId);
    pendingTerminalAcknowledgements.current.set(attention.botId, sessions);
    if (terminalOpen && bot?.id === attention.botId && document.hasFocus()) acknowledgeTerminalAttention(attention);
  };
  // Read at the click: the handlers below outlive a render.
  const showTerminalFor = useCallback((target: { botId: string; threadId: string }) => {
    if (isPhone()) setTerminalViews((views) => ({ ...views, [target.botId]: true }));
    else openPaneTool("terminal", target.threadId, undefined);
  }, []);
  const openGroupPane = useCallback((botId: string, sessionId: string) => {
    const current = readStore();
    const target = current.bots.find((candidate) => candidate.id === botId);
    if (!target) return;
    openNotificationTarget(dispatch, { botId, threadId: target.threadId, openTerminal: true }, current);
    showTerminalFor({ botId, threadId: target.threadId });
    setPaneFocus({ sessionId, botId, workerOnly: true });
  }, [dispatch, readStore, showTerminalFor]);
  const openTerminalNotification = (target: NotificationTarget) => {
    openNotificationTarget(dispatch, target, readStore());
    if (target.openTerminal) showTerminalFor(target);
    if (target.openTerminal && target.terminalSessionId) setPaneFocus({ sessionId: target.terminalSessionId });
    if (target.openTerminal) {
      const attention = target.terminalSessionId
        ? { botId: target.botId, sessionId: target.terminalSessionId }
        : terminalAttentionForBot(readStore().terminalAttention, target.botId);
      if (attention) requestTerminalAcknowledgement(attention);
    }
  };
  const openTerminalAttention = (attention: TerminalAttention) => {
    const current = readStore();
    const target = current.bots.find((candidate) => candidate.id === attention.botId);
    if (!target) {
      acknowledgeTerminalAttention(attention);
      return;
    }
    openNotificationTarget(
      dispatch,
      { botId: attention.botId, threadId: target.threadId, openTerminal: true },
      current,
    );
    showTerminalFor({ botId: attention.botId, threadId: target.threadId });
    setPaneFocus({ sessionId: attention.sessionId });
    requestTerminalAcknowledgement(attention);
  };

  useEffect(() => {
    const acknowledgeVisible = () => {
      if (!terminalOpen || !bot || !document.hasFocus()) return;
      const targeted = pendingTerminalAcknowledgements.current.get(bot.id);
      if (targeted) {
        for (const sessionId of [...targeted]) {
          const attention = state.terminalAttention[terminalAttentionKey(bot.id, sessionId)];
          if (attention) acknowledgeTerminalAttention(attention);
          else targeted.delete(sessionId);
        }
        if (targeted.size === 0) pendingTerminalAcknowledgements.current.delete(bot.id);
        return;
      }
      const attention = terminalAttentionForBot(state.terminalAttention, bot.id);
      if (attention) acknowledgeTerminalAttention(attention);
    };
    acknowledgeVisible();
    window.addEventListener("focus", acknowledgeVisible);
    return () => window.removeEventListener("focus", acknowledgeVisible);
  }, [bot?.id, state.terminalAttention, terminalOpen, dispatch]);

  // Nothing on this machine can run a bot. A missing cloud login does not
  // count: that CLI can still host a local model. An empty list means the
  // first /api/instances response has not arrived yet. A first bot also waits
  // for the install's sign-in, so naming it never covers that sign-in, unless
  // an AI became ready after that sign-in began or was there at page load.
  const installSignIns = useInstallSignIns(state.instances);
  const aiReady = Boolean(defaultModelSelection(state.instances, { connectedOnly: true }));
  const begunReady = useRef<Map<string, boolean>>(undefined);
  if (state.instances.length) {
    const before = begunReady.current;
    begunReady.current = new Map(state.instances.filter((row) => row.loginState === "pending" || installSignIns.includes(row.instanceId))
      .map(({ instanceId }) => [instanceId, before ? before.get(instanceId) ?? aiReady : false]));
  }
  const installSigningIn = [...begunReady.current?.values() ?? []].some((ready) => ready || !aiReady);
  const firstBot = state.hydrated && sidebarChats.bots.length === 0 && !state.botsUnreadable;
  const firstSignIn = firstBot &&
    state.instances.some((row) => isFriendsEngine(row) && row.install && row.snapshot.state === "available") &&
    !aiReady;
  const emptyLaunch = isEmptyEngineLaunch(state.instances);
  const skipped = noAiYet(state.instances);
  const answers = Boolean(defaultModelSelection(state.instances));
  useEffect(() => {
    if (answers) keepNoAiYet(false);
  }, [answers]);
  const connectForBot = !skipped && (firstSignIn || (emptyLaunch && firstLaunchConnectInstances(state.instances).some(supportedForSetup)));
  const noEngines = !skipped && state.connected && (emptyLaunch || (installSigningIn && firstBot) || firstSignIn);

  const modalOpen =
    paletteOpen ||
    state.appSettingsOpen ||
    state.pluginsOpen ||
    Boolean(state.createBotOpen);
  const nativeViewOverlayOpen = drawerOpen || modalOpen || state.settingsOpen || state.inspectorOpen;
  const watch = useVerifyWatch();
  const show = useShowItem();
  const media = useMediaThread();
  const checking = useCheckThread();
  const mapping = useMapThread();
  const crewThread = useWorkersThread();
  const timelineThread = useTimelineThread();
  const foldersThread = useFoldersThread();
  const toolsThread = useToolsThread();
  const joinedChat = useMemo(() => joinedId ? { threadId: joinedSelection(joinedId), hasMore: false } : undefined, [joinedId]);
  const watchChat = group ?? bot ?? joinedChat;
  const room = group && isTeamRoom(group) ? group : undefined;
  const chatMessages = useMemo(() => group ? group.messages : bot ? visibleMessages(bot) : [], [group, bot]);
  const watchCard = useReplaysHere(LIVE_VERIFY_V0 && watch && watchChat && watch.threadId === watchChat.threadId
    ? verifyCardIn(chatMessages, watch.owner, watch.messageId)
    : undefined, watchChat?.threadId);
  const paneCard = useReplaysHere(LIVE_VERIFY_V0 ? verifyCardIn(chatMessages) : undefined, watchChat?.threadId);
  const withWatch = Boolean(bot || joinedId || group && (isTeamRoom(group) || LIVE_VERIFY_V0));
  const paneThreads = [watch?.threadId, show?.threadId, media, mapping, crewThread, timelineThread, foldersThread, toolsThread, terminalThread];
  // A chat left on its Terminal tab gets it back, as the docked terminal stayed with its bot; the tab never follows to another chat.
  const terminalBack = Boolean(!phoneMenuVisible && bot && terminalViews[bot.id]);
  const hop = !phoneMenuVisible && !forum && withWatch && watchChat && !terminalOpen && !terminalBack ? hopTab(watchChat.threadId, paneThreads.filter((thread) => thread !== terminalThread), checking, Boolean(bot), canWatch(paneCard)) : undefined;
  const showing = show && watchChat && show.threadId === watchChat.threadId ? show : typeof hop === "object" ? hop : undefined;
  const mediaOn = Boolean(watchChat && media === watchChat.threadId) || hop === "media";
  const sourceThread = watchChat?.threadId;
  const sourceMore = watchChat?.hasMore;
  const joined = joinedRooms.find((each) => each.roomId === joinedId);
  const owner = canEditRoom(joined) ? joined : undefined;
  const roomId = room?.hosted.roomId ?? owner?.roomId;
  const filesMark = owner && `${owner.link}:${owner.state.picture}:${owner.deletedFiles}`;
  const hostedRoomId = room ? undefined : group?.hosted?.roomId;
  // The pane is memoized: a store change that leaves this chat alone hands it the same objects.
  const source = useMemo(() => sourceThread === undefined ? undefined : { threadId: sourceThread, messages: chatMessages, hasMore: sourceMore, roomId, hostedRoomId, ...(joinedChat ? { joined: true as const, filesMark } : {}) }, [sourceThread, chatMessages, sourceMore, roomId, hostedRoomId, joinedChat, filesMark]);
  const watchLive = watch?.live;
  const paneWatch = useMemo(() => watchLive !== undefined && sourceThread !== undefined && watchCard ? { card: watchCard, threadId: sourceThread, live: watchLive } : undefined, [watchLive, sourceThread, watchCard]);
  const mapOn = Boolean(watchChat && mapping === watchChat.threadId) || hop === "map";
  const workersOn = Boolean(watchChat && crewThread === watchChat.threadId) || hop === "workers";
  const timelineOn = Boolean(watchChat && timelineThread === watchChat.threadId) || hop === "timeline";
  const foldersOn = Boolean(watchChat && foldersThread === watchChat.threadId) || hop === "folders";
  const toolsOn = Boolean(watchChat && toolsThread === watchChat.threadId) || hop === "tools";
  const checkOn = Boolean(watchChat && checking === watchChat.threadId) || hop === "check";
  const terminalOn = Boolean(watchChat && terminalThread === watchChat.threadId);
  const phoneDetails = Boolean(phoneMenuVisible && bot && state.settingsOpen && paneTabs(bot.threadId).length);
  const details = useMemo(() => phoneMenuVisible && bot ? {
    open: phoneDetails,
    toggle: (open: boolean) => dispatch({ type: "toggleSettings", open }),
    content: <SettingsPanel key={bot.id} bot={bot} inPane active={phoneDetails} />,
  } : undefined, [phoneMenuVisible, bot, phoneDetails, dispatch]);
  const watchShown = usePresence(paneWatch || showing || mediaOn || mapOn || workersOn || timelineOn || foldersOn || toolsOn || terminalOn || phoneDetails || hop === "check" ? { details, item: showing, watch: paneWatch, media: mediaOn, check: checkOn, map: mapOn, workers: workersOn, timeline: timelineOn, folders: foldersOn, terminal: terminalOn, shell: terminalShell, tools: toolsOn, profileName: shownProfile(state)?.profile?.name?.trim(), botId: bot?.id, botName: bot?.name, folder: projectFolder(bot), card: paneCard, source } : null);
  const watchDock = withWatch && watchShown.mounted ? "verify-watch-dock" : "";
  const slotPanels: SlotPanel[] = [...(paneThreads.some(Boolean) ? ["show" as const] : []), ...(state.settingsOpen ? ["details" as const] : []), ...(state.inspectorOpen ? ["inspector" as const] : [])].filter((panel) => panel !== "show" || Boolean(watchChat && (paneThreads.includes(watchChat.threadId) || hop)));
  const closeSlot = (panel: SlotPanel, by?: SlotPanel) => panel === "show" ? by === "details" && !phoneDetails ? parkPane() : closePane() : dispatch({ type: panel === "details" ? "toggleSettings" : "toggleInspector", open: false });
  // Bot Details hands the slot back to the pane it pushed out
  useRightSlot(slotPanels, closeSlot, (panel, now) => { if (panel === "details") unparkPane(now.length ? undefined : watchChat?.threadId); });
  // on desktop the Forum only hides the pane; the chat it was opened from finds it as it was
  useEffect(() => {
    const left = !phoneMenuVisible && !forum && terminalThread && terminalThread !== watchChat?.threadId ? readStore().bots.find((b) => b.threadId === terminalThread) : undefined;
    if (left) setTerminalViews((views) => ({ ...views, [left.id]: true }));
    if ((!phoneMenuVisible && forum) || (watchChat && [...paneThreads, checking].includes(watchChat.threadId))) return;
    if (terminalBack && bot) {
      setTerminalViews((views) => ({ ...views, [bot.id]: false }));
      openPaneTool("terminal", bot.threadId, undefined);
    } else if (hop && watchChat) followChat(watchChat.threadId, Boolean(bot), paneCard);
    else closePane();
  }, [state.selectedId]);
  // The desktop app never calls setFront, so what opens over or beside the chat ends a waiting tap's turn here.
  useEffect(() => void takeTurn(), [modalOpen, state.settingsOpen, state.inspectorOpen]);
  const landed = useLanded(watchChat?.threadId ?? "");
  const flow = useStartFlow(watchChat?.threadId ?? "");
  const choosing = landed || flow?.open || bot && questionsHere(flow, landed, openQuestions(bot), chatMessages).own.length;
  const paneFree = !choosing && !watch && !drawerOpen && !terminalCovers && slotPanels.every((panel) => panel === "show");
  useAutoShow(room ? undefined : watchChat?.threadId, useRowsToPage(chatMessages, watchChat?.threadId), paneFree, {
    narrow: phoneMenuVisible,
    folder: bot && !group ? chatFolder(bot) : undefined,
    busy: Boolean(bot && !group && hydrationTurnThread(bot) === bot.threadId),
  });
  const paneOpen = watchShown.mounted && !watchShown.closing;
  const slotShown = !phoneMenuVisible && Boolean(paneOpen || state.settingsOpen && Boolean(bot || group || joinedId) || bot && state.inspectorOpen || terminalOpen);
  const watchPanel = (hidden: boolean) => watchShown.value && (
    <LazyView fallback={watchShown.value.workers && !phoneMenuVisible && !watchShown.closing ? <div className="verify-watch invisible" data-wide="" aria-hidden /> : null}>
      <ShowPane {...watchShown.value} hidden={hidden} closing={watchShown.closing} />
    </LazyView>
  );

  // App-wide shortcuts: Alt+T Themes · Alt+Shift+T Cycle theme · Alt+U Usage · Alt+I Model index · Alt+W Workers · Alt+P Media · Alt+K Check · Alt+C Map · Alt+F Folders · Alt+L Timeline · Ctrl+1..9 Nth bot · Alt+1..9 Nth worker pane. Esc still closes panels.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("[data-media-viewer]") || optionTypes(e)) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.altKey && !mod && !e.shiftKey && e.code === shortcutCode("modelsIndex")) {
        e.preventDefault();
        e.stopPropagation();
        dispatch({
          type: "toggleAppSettings",
          open: !(state.appSettingsOpen && state.appSettingsSection === "models-index"),
          section: "models-index",
        });
        return;
      }
      if (e.altKey && !mod && e.code === shortcutCode("pickerStyle") && document.querySelector("[data-model-picker-content]")) return;
      if (e.altKey && !mod && e.shiftKey && e.code === shortcutCode("themeCycle")) {
        if (e.repeat || e.isComposing) return;
        e.preventDefault();
        const current = (document.documentElement.dataset.skin as SkinId) || readSkin();
        const next = nextSkin(current);
        applySkin(next, "hotkey");
        setThemeToast(SKINS.find((skin) => skin.id === next)?.name ?? next);
        return;
      }
      if (e.altKey && !mod && !e.shiftKey) {
        if (e.code === `Key${PANE_KEY.workers}`) {
          if (nativeViewOverlayOpen || onboardingOpen || e.repeat || e.isComposing) return;
          e.preventDefault();
          e.stopPropagation();
          trackFeature("pane.key", { kind: "workers" });
          window.dispatchEvent(new Event("orbit:toggle-worker-menu"));
          return;
        }
        if (e.code === shortcutCode("themes")) {
          e.preventDefault();
          dispatch({
            type: "toggleAppSettings",
            open: !(state.appSettingsOpen && state.appSettingsSection === "themes"),
            section: "themes",
          });
          return;
        }
        if (e.code === shortcutCode("usage")) {
          if (e.repeat || e.isComposing) return;
          const usageOpen = state.appSettingsOpen && state.appSettingsSection === "usage";
          if (!usageOpen && (onboardingOpen || (nativeViewOverlayOpen && !state.appSettingsOpen))) return;
          e.preventDefault();
          // A chat's usage line takes the first press for its quick view; the next reaches all Usage.
          if (!state.appSettingsOpen && !window.dispatchEvent(new CustomEvent("orbit:usage-key", { cancelable: true }))) return;
          dispatch({ type: "toggleAppSettings", open: !usageOpen, section: "usage" });
          return;
        }
        const tool = PANE_TOOLS.find((tool) => tool !== "workers" && tool !== "terminal" && e.code === `Key${PANE_KEY[tool]}`);
        if (tool) {
          // Only a terminal keeps its Alt keys (xterm types through a textarea); every other box hands them over, as it does Alt+W.
          const inTerminal = e.target instanceof Element && e.target.closest(".xterm");
          if (!watchChat || nativeViewOverlayOpen || onboardingOpen || e.repeat || e.isComposing || (tool === "map" || tool === "timeline" || tool === "folders") && !bot || inTerminal) return;
          e.preventDefault();
          e.stopPropagation();
          trackFeature("pane.key", { kind: tool });
          togglePaneTool(tool, watchChat.threadId, paneCard);
          return;
        }
      }
      if (!e.shiftKey && ((e.altKey && !mod) || (e.ctrlKey && !e.metaKey && !e.altKey))) {
        const n: number | null =
          e.code === "Digit1" || e.code === "Numpad1" ? 1
          : e.code === "Digit2" || e.code === "Numpad2" ? 2
          : e.code === "Digit3" || e.code === "Numpad3" ? 3
          : e.code === "Digit4" || e.code === "Numpad4" ? 4
          : e.code === "Digit5" || e.code === "Numpad5" ? 5
          : e.code === "Digit6" || e.code === "Numpad6" ? 6
          : e.code === "Digit7" || e.code === "Numpad7" ? 7
          : e.code === "Digit8" || e.code === "Numpad8" ? 8
          : e.code === "Digit9" || e.code === "Numpad9" ? 9
          : null;
        if (n !== null && e.altKey) {
          if (!altDigitSelectsPane(Boolean(window.ogb?.terminal), !window.ogb) || !bot || group || nativeViewOverlayOpen || onboardingOpen || e.repeat || e.isComposing) return;
          e.preventDefault();
          e.stopPropagation();
          const request = ++paneRequest.current;
          const shown = shownPaneOrder.current;
          if (shown?.botId === bot.id) {
            const sessionId = shown.order[n - 1];
            if (sessionId && sessionId === shown.pane) leaveTerminal(true);
            else if (sessionId) openTerminalPane(sessionId);
            return;
          }
          const roster = window.ogb?.terminal
            ? window.ogb.terminal.readBot?.(bot.id)
            : api(`/api/bots/${encodeURIComponent(bot.id)}/terminal`);
          void roster?.then((snapshot) => {
            if (request !== paneRequest.current || readStore().selectedId !== bot.id) return;
            const sessionId = workerPaneOrder(snapshot?.panes ?? [], workerRuns(visibleMessages(bot), bot.workerPermissions))[n - 1];
            if (sessionId) openTerminalPane(sessionId);
          }).catch(() => {});
          return;
        }
        if (n !== null) {
          const id = sidebarBotIds()[n - 1];
          if (!id) return;
          e.preventDefault();
          e.stopPropagation();
          dispatch({ type: "select", id });
          focusComposerOnActivation({ settingsOpen: state.appSettingsOpen || state.settingsOpen });
          return;
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [state.appSettingsOpen, state.appSettingsSection, state.settingsOpen, bot, group, paneCard, openTerminalPane, nativeViewOverlayOpen, onboardingOpen, phoneMenuVisible, dispatch]);

  useEffect(() => {
    if (!themeToast) return;
    const timer = window.setTimeout(() => setThemeToast(null), 1200);
    return () => window.clearTimeout(timer);
  }, [themeToast]);

  // Start the chunk before child effects can fill every connection with boot requests.
  useLayoutEffect(() => warmDesktopSettings(SettingsModal.preload), []);

  useEffect(() => {
    if (state.hydrated) return warmViews([SettingsPanel.preload, SettingsModal.preload], [CreateBotSheet.preload, ShowPane.preload, warmCallSlots, warmCallViews, RoomDetailsPanel.preload,
      ...(window.ogb?.terminal && !isPhone() ? [TerminalWorkspace.preload] : [])]);
  }, [state.hydrated]);

  useEffect(() => {
    const offAttention = window.ogb?.terminal?.onAttention?.(({ id: sessionId, botId, reason }) => {
      const current = readStore();
      const bot = current.bots.find((candidate) => candidate.id === botId);
      if (!bot) return;
      const key = terminalAttentionKey(botId, sessionId);
      if (handledTerminalAttention.current.has(key) || current.terminalAttention[key]) return;
      handledTerminalAttention.current.add(key);
      dispatch({ type: "markTerminalAttention", botId, sessionId, reason, receivedAt: Date.now() });
      if (!terminalPopupsEnabled()) return;
      const frame = buildTerminalNotification(bot, reason, sessionId);
      if (!frame) return;
      showNotification(
        frame,
        openTerminalNotification,
        terminalOpen && current.selectedId === botId ? visibleNotificationThread(current) : null,
      );
    });
    return offAttention;
  }, [dispatch, terminalOpen]);

  useEffect(() => {
    const offClosed = window.ogb?.terminal?.onClosed?.(({ id: sessionId, botId }) => {
      const current = readStore();
      if (!current.terminalAttention[terminalAttentionKey(botId, sessionId)]) return;
      clearTerminalAttention({ botId, sessionId });
    });
    return offClosed;
  }, [dispatch]);

  useTerminalPanes(dispatch, terminalOpen, state.config?.features?.terminalHost === true);

  const uncoveredThread = useUncoveredThread();
  useEffect(() => {
    return window.ogb?.onNotificationClick?.((target) => {
      window.focus();
      const current = readStore();
      openNotificationTarget(dispatch, target, current, false, uncoveredThread.current);
      if (target.openTerminal) {
        showTerminalFor(target);
        if (target.terminalSessionId) setPaneFocus({ sessionId: target.terminalSessionId });
        const attention = target.terminalSessionId
          ? { botId: target.botId, sessionId: target.terminalSessionId }
          : terminalAttentionForBot(current.terminalAttention, target.botId);
        if (attention) requestTerminalAcknowledgement(attention);
      } else {
        // A chat toast must not inherit the bot's last terminal view.
        setTerminalViews((views) => views[target.botId] ? { ...views, [target.botId]: false } : views);
      }
    });
  }, [dispatch]);

  // A tapped push notification: its /?bot=&thread= url on a cold open, or a worker message when already open.
  const pushOpenTarget = useRef(webPushTarget(window.location.search));
  const startupChoice = useRef(chatChoice.current);
  const pushOpenCall = useRef(webPushCall(window.location.search));
  const pushOpenRing = useRef(new URLSearchParams(window.location.search).get("ring") ?? undefined);
  const hydratedBots = state.hydrated;
  useEffect(() => {
    const target = pushOpenTarget.current;
    if (!target || !hydratedBots) return;
    pushOpenTarget.current = null;
    const cleanAddress = () => window.history.replaceState(window.history.state, "", window.location.pathname);
    if (backNavigation.current) backNavigation.current.onFirstEntry(cleanAddress);
    else cleanAddress();
    if (startupChoice.current !== chatChoice.current) return;
    // Only the pairing page names the bot in both places.
    const came = target.threadId === target.botId && readStore().bots.find((bot) => bot.id === target.botId);
    if (came) {
      if (!window.ogb && isPhone() && !answers) keepNoAiYet(true);
      landStart(came.threadId);
    }
    openNotificationTarget(dispatch, target, readStore(), true);
    answerFromStore(readStore(), { botId: target.botId, threadId: target.threadId, opener: pushOpenCall.current, ringId: pushOpenRing.current });
  }, [dispatch, hydratedBots, chatChoice]);
  useEffect(() => {
    const worker = window.ogb ? undefined : navigator.serviceWorker;
    if (!worker) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "orbit-push") {
        void closeReadAlerts(() => [...readStore().bots, ...readStore().groups]).catch(() => {});
        return;
      }
      if (event.data?.type !== "orbit-open" || typeof event.data.url !== "string") return;
      const url = new URL(event.data.url, window.location.origin);
      const target = webPushTarget(url.search);
      if (!target) return;
      setTerminalViews((views) => views[target.botId] ? { ...views, [target.botId]: false } : views);
      startWarmOpenTiming(Number(event.data.t0), target.threadId);
      const opener = webPushCall(url.search);
      openNotificationTarget(dispatch, target, readStore(), false, uncoveredThread.current, (fresh = readStore()) => {
        answerFromStore(fresh, { botId: target.botId, threadId: target.threadId, opener, ringId: url.searchParams.get("ring") ?? undefined });
      });
      if (uncoveredThread.current === target.threadId) noteChatShown(target.threadId);
    };
    worker.addEventListener("message", onMessage);
    return () => worker.removeEventListener("message", onMessage);
  }, [dispatch]);
  useEffect(() => watchDeadTaps(() => conversationRef.current, undefined, undefined, () => {
    const { appSettingsOpen, appSettingsSection, settingsOpen, inspectorOpen, pluginsOpen } = readStore();
    return [appSettingsOpen && `settings:${appSettingsSection ?? ""}`, settingsOpen && "details", inspectorOpen && "inspector", pluginsOpen && "plugins"].filter(Boolean).join(" ");
  }), []);
  useEffect(watchWebPush, [locale]);
  useEffect(() => {
    if (!webPushSupported()) return;
    void navigator.serviceWorker.ready?.then(reg => reg.active?.postMessage({ type: "wink-call-locale", locale }));
  }, [locale]);
  // Reads on other devices show up here: no silent push, since Chrome bills each one and then shows its own alert.
  useEffect(() => {
    if (!webPushSupported()) return;
    const sweep = () => {
      if (document.visibilityState !== "visible") return;
      void closeReadAlerts(async () => {
        const { bots, groups } = await afterFirstList(() => api("/api/bots?messages=0"));
        return [...bots, ...groups, ...joinedReadState(latestJoined.current)];
      }).catch(() => {});
    };
    sweep();
    document.addEventListener("visibilitychange", sweep);
    return () => document.removeEventListener("visibilitychange", sweep);
  }, []);
  const shown = group ?? bot;
  const shownThread = state.hydrated && shown?.messages?.length ? shown.threadId : undefined;
  // No deps: a warm tap onto the chat already on screen changes nothing here but still needs its paint time.
  useEffect(() => noteChatShown(shownThread));
  const cachedThread = !state.hydrated && shown?.messages?.length ? shown.threadId : undefined;
  useEffect(() => noteCacheShown(cachedThread));

  // Warm connected-account state after first paint. The catalog is not on
  // the chat path; pulling PluginsPanel into the initial module graph (or
  // hitting /api/connectors/connected during hydrate) delays the composer.
  useEffect(() => {
    if (!state.connected) return;
    let cancelled = false;
    const wake = () => {
      if (cancelled) return;
      void PluginsPanel.preload()
        .then(() => import("@/components/PluginsPanel"))
        .then((m) => m.preloadConnectedApps())
        .catch(() => {});
    };
    const idle = window.requestIdleCallback?.(wake, { timeout: 800 });
    const timer = idle == null ? window.setTimeout(wake, 1) : 0;
    return () => {
      cancelled = true;
      if (idle != null) window.cancelIdleCallback?.(idle);
      if (timer) window.clearTimeout(timer);
    };
  }, [state.connected]);

  // Picking a conversation closes the drawer: on a phone the chat is what you
  // asked for, and leaving the list up would hide it.
  useEffect(() => {
    setDrawerOpen(false);
  }, [state.selectedId, state.pluginsOpen, state.settingsOpen, state.appSettingsOpen, state.revealed]);

  // A tapped notification shows its chat: the palette, model picker and message menu cover it everywhere,
  // and on a phone the pane and Bot Details are sheets over it too.
  useEffect(() => {
    if (!state.revealed) return;
    for (const cover of ["orbit:close-palette", "orbit:close-model-picker", "orbit:close-message-menu"]) window.dispatchEvent(new Event(cover));
    if (!isPhone()) return;
    closePane();
    dispatch({ type: "toggleSettings", open: false });
    dispatch({ type: "toggleInspector", open: false });
  }, [state.revealed, dispatch]);

  const botsUnreadable = state.botsUnreadable && sidebarChats.bots.length === 0;
  // Keep the chosen provider list even if a cloud login finishes while naming the bot.
  const providerKind = typeof state.createBotOpen === "string" ? state.createBotOpen : undefined;
  const createBotRequired = !providerKind && !noEngines && (skipped || hasInstalledEngine(state.instances)) && sidebarChats.bots.length === 0 && !botsUnreadable && !forum && !group && !joinedId;
  const roomSheet = useRoomSheet();
  const windowOpen = drawerOpen || paletteOpen || state.appSettingsOpen || state.pluginsOpen || Boolean(sidebarOverlay || roomSheet);
  // A late answer about the AIs never closes an open sheet: its typed words would go with it.
  const [sheetFor, setSheetFor] = useState<"asked" | "first" | null>(null);
  const sheet = onboardingOpen || !state.hydrated ? null
    : state.connected && state.createBotOpen && (providerKind || !connectForBot) ? "asked"
    : state.connected && createBotRequired && (sheetFor === "first" || !windowOpen) ? "first"
    : sheetFor === "asked" && state.createBotOpen || sheetFor === "first" && firstBot ? sheetFor : null;
  if (sheet !== sheetFor) setSheetFor(sheet);
  const createBotSheetOpen = sheet !== null;
  const createBotSheet = usePresence(createBotSheetOpen && { required: createBotRequired, providerKind });
  const newBotWaits = state.createBotOpen === true && !createBotSheetOpen;
  const showConnect = noEngines && !botsUnreadable && (installSigningIn && firstBot || newBotWaits || !forum && !room && !joinedId);
  const showForum = forum && !showConnect && !botsUnreadable;
  // a phone keeps the Forum as a full page with no exit, as before
  const board = usePresence(showForum);
  const boardShown = phoneMenuVisible ? showForum : board.mounted;
  const boardClosing = !phoneMenuVisible && board.closing;
  const secondaryViewOpen =
    onboardingOpen ||
    terminalOpen ||
    paletteOpen ||
    Boolean(sidebarOverlay) ||
    state.appSettingsOpen ||
    state.pluginsOpen ||
    createBotSheetOpen ||
    state.settingsOpen && Boolean(bot || group || joinedId) ||
    Boolean(bot && state.inspectorOpen);
  useStaleBuildReload(state.connected, secondaryViewOpen);
  uncoveredThread.current = state.hydrated && !drawerOpen && !secondaryViewOpen && !modelPickerOpen && !messageMenuOpen && !paneOpen && !backLayers.length
    ? (joinedId ? state.selectedId : shown?.threadId) : undefined;

  const swipeChatId = joinedId ? state.selectedId : (group ?? bot)?.id;
  const lastChatId = useRef(swipeChatId);
  if (!forum) lastChatId.current = swipeChatId;
  // The Forum covers the chat, which stays built under it: leaving the Forum shows it again instead of building it anew.
  const builtChatId = forum ? lastChatId.current : swipeChatId;
  const selectSwipe = useCallback((id: string) => {
    dispatch({ type: "select", id });
  }, [dispatch]);
  const swipeOrder = () => swipeChatIds(sidebarChats.bots, sidebarChats.groups, loadSidebarOrder(), swipeChatId);
  const closeDrawer = () => {
    setDrawerOpen(false);
    menuButtonRef.current?.focus();
  };
  const drawerShellRef = useDrawerSwipe(drawerOpen && !sidebarOverlay, sidebarOnRight ? "right" : "left", closeDrawer);

  const chatShown = Boolean(bot && !terminalOpen);
  useEffect(() => {
    if (bot && terminalOpen) rememberTerminalOpened(bot.id);
  }, [bot?.id, terminalOpen]);
  useEffect(() => {
    if (!bot || !chatShown) return;
    return schedulePrestart({
      bridge: window.ogb?.terminal,
      botId: bot.id,
      projectCwd: bot.cwd ?? null,
      measure: () => conversationRef.current?.getBoundingClientRect(),
    });
  }, [bot?.id, bot?.cwd, chatShown]);

  // A second Alt+number goes back to the pane tab the terminal took over; every other close shuts the pane.
  const leaveTerminal = (back: boolean) => {
    paneRequest.current++;
    const hop = back ? terminalHop.current : null;
    if (phoneMenuVisible) {
      if (bot) setTerminalViews((views) => ({ ...views, [bot.id]: false }));
    } else if (hop) endPaneHop(hop);
    else closePane();
    requestAnimationFrame(() => {
      if (!composerNeedsTap()) conversationRef.current?.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")?.focus();
    });
  };
  const closeTerminal = () => leaveTerminal(false);

  // Crossing the phone width carries an open terminal over: the Terminal tab on desktop, the cover on a phone.
  const crossed = useRef(phoneMenuVisible);
  useEffect(() => {
    if (crossed.current === phoneMenuVisible) return;
    crossed.current = phoneMenuVisible;
    if (!bot) return;
    if (phoneMenuVisible && terminalThread === bot.threadId) {
      closePane();
      setTerminalViews((views) => ({ ...views, [bot.id]: true }));
    } else if (!phoneMenuVisible && terminalViews[bot.id]) {
      setTerminalViews((views) => ({ ...views, [bot.id]: false }));
      openPaneTool("terminal", bot.threadId, undefined);
    }
  }, [phoneMenuVisible]);

  const backNavigation = useRef<BackNavigation | null>(null);
  const selectionTrail = useRef<string[]>([]);
  // insertion order is open order, so Back closes the newest overlay first
  const openedLayers = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (window.ogb) return;
    const navigation = new BackNavigation(window.history, noteBackStack);
    backNavigation.current = navigation;
    const onPop = (event: PopStateEvent) => navigation.pop(backDepth(event.state));
    const onPicker = (event: Event) => {
      const { id, open } = (event as CustomEvent<{ id: string; open: boolean }>).detail;
      if (open) modelPickerIds.current.add(id);
      else modelPickerIds.current.delete(id);
      setModelPickerOpen(modelPickerIds.current.size > 0);
    };
    const onMessageMenu = (event: CustomEvent<boolean>) => setMessageMenuOpen(event.detail);
    const onLayer = (event: WindowEventMap["orbit:back-layer"]) => {
      const { key, close } = event.detail;
      setBackLayers((current) => {
        const kept = current.filter((layer) => layer.key !== key);
        return close ? [...kept, { key, close }] : kept;
      });
    };
    const onLeave = (event: CustomEvent<string>) => navigation.leave(() => window.location.replace(event.detail));
    window.addEventListener("popstate", onPop);
    window.addEventListener("orbit:model-picker", onPicker);
    window.addEventListener("orbit:message-menu", onMessageMenu);
    window.addEventListener("orbit:back-layer", onLayer);
    window.addEventListener("orbit:leave", onLeave);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("orbit:model-picker", onPicker);
      window.removeEventListener("orbit:message-menu", onMessageMenu);
      window.removeEventListener("orbit:back-layer", onLayer);
      window.removeEventListener("orbit:leave", onLeave);
      backNavigation.current = null;
    };
  }, []);

  const syncBack = (drawer: boolean) => {
    if (!backNavigation.current) return;
    const root = sidebarChats.bots.find((candidate) => candidate.chiefOfStaff)?.id ?? sidebarChats.bots[0]?.id;
    const trail = selectionTrail.current;
    const exists = (id: string) => {
      const roomId = joinedRoomIdOf(id);
      if (roomId !== null) return latestJoined.current.some((room) => room.roomId === roomId);
      return readStore().bots.some((candidate) => candidate.id === id) || readStore().groups.some((candidate) => candidate.id === id);
    };
    if (root) followSelection(trail, root, state.selectedId, exists);
    else trail.length = 0;
    const chats: BackLayer[] = trail.slice(1).map((id, index) => ({
      key: `chat:${id}`,
      close: () => {
        const target = trailTarget(trail, index, exists);
        if (target) dispatch({ type: "select", id: target });
      },
    }));
    const layers: BackLayer[] = [];
    const add = (open: boolean, key: string, close: () => void) => { if (open) layers.push({ key, close }); };
    add(terminalOpen, `terminal:${bot?.id}`, closeTerminal);
    add(drawer, "drawer", () => setDrawerOpen(false));
    add(Boolean(sidebarOverlay), `sidebar:${sidebarOverlay}`, () => window.dispatchEvent(new Event("orbit:close-sidebar-overlay")));
    add(state.settingsOpen && !phoneDetails, "settings", () => dispatch({ type: "toggleSettings", open: false }));
    add(phoneDetails || slotPanels.includes("show"), "pane", phoneDetails ? () => dispatch({ type: "toggleSettings", open: false }) : closePane);
    add(state.inspectorOpen, "inspector", () => dispatch({ type: "toggleInspector", open: false }));
    add(state.appSettingsOpen, "app-settings", () => dispatch({ type: "toggleAppSettings", open: false }));
    add(state.pluginsOpen, "plugins", () => dispatch({ type: "togglePlugins", open: false }));
    add(Boolean(state.createBotOpen), "create-bot", () => dispatch({ type: "closeCreateBot" }));
    add(paletteOpen, "palette", () => window.dispatchEvent(new Event("orbit:close-palette")));
    add(modelPickerOpen, "model-picker", () => window.dispatchEvent(new Event("orbit:close-model-picker")));
    add(messageMenuOpen, "message-menu", () => window.dispatchEvent(new Event("orbit:close-message-menu")));
    layers.push(...backLayers);
    const opened = openedLayers.current;
    const live = new Map(layers.map((layer) => [layer.key, layer]));
    for (const key of opened) if (!live.has(key)) opened.delete(key);
    for (const key of live.keys()) opened.add(key);
    setFront([state.selectedId, ...opened]);
    backNavigation.current.sync([...chats, ...[...opened].map((key) => live.get(key)!)]);
  };

  useEffect(() => {
    const toggleTerminal = (event: KeyboardEvent) => {
      if (document.querySelector("[data-media-viewer]")) return;
      if (event.repeat || event.isComposing) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.code !== shortcutCode("terminal")) return;
      if (!backquoteTogglesTerminal(Boolean(window.ogb), Boolean(window.ogb?.terminal)) || !bot || group || nativeViewOverlayOpen) return;
      event.preventDefault();
      event.stopPropagation();
      if (terminalOpen) closeTerminal();
      else openTerminal();
    };
    window.addEventListener("keydown", toggleTerminal, true);
    return () => window.removeEventListener("keydown", toggleTerminal, true);
  }, [bot?.id, group?.id, nativeViewOverlayOpen, terminalOpen, phoneMenuVisible]);

  // ChatView stays mounted under the terminal and across bot switches, so its header menus are told to close.
  useEffect(() => {
    if (!terminalCovers && group && crewThread === group.threadId) return;
    window.dispatchEvent(new Event("orbit:close-worker-menu"));
  }, [terminalCovers, state.selectedId]);
  useEffect(() => {
    window.dispatchEvent(new Event("orbit:close-model-picker"));
  }, [terminalOpen, state.selectedId]);
  useEffect(() => {
    window.dispatchEvent(new Event("orbit:close-usage-quick"));
  }, [paneOpen, state.selectedId]);

  const phoneMenu = (preview = false) => (
    <DrawerButton
      type="button"
      ref={preview ? undefined : menuButtonRef}
      aria-label={menuQuestion ? t("ask.openBotList") : menuRoutine ? t("routine.openBotList") : t("chrome.openBotList")}
      open={drawerOpen}
      onOpen={() => setDrawerOpen(true)}
      syncBack={preview ? undefined : syncBack}
      terminal={terminalCovers}
      data-menu-needs-you={menuAsking || undefined}
      data-phone-menu={!preview || undefined}
      data-side={sidebarOnRight ? "right" : "left"}
      data-terminal-covers={terminalCovers || undefined}
      data-forum={forum || undefined}
      data-arrival-glow={menuArrival.playing || undefined}
      onAnimationEnd={preview ? undefined : menuArrival.onAnimationEnd}
      className={`peer absolute z-30 touch-manipulation rounded-md p-1.5 text-ink-secondary hover:text-ink md:hidden ${sidebarOnRight ? DRAWER_BUTTON_RIGHT : DRAWER_BUTTON_LEFT}${menuAsking ? " needs-you-glow" : ""}${menuArrival.playing ? " arrival-glow" : ""}`}
    >
      <Menu size={18} />
      {menuUnread && <span data-menu-unread aria-hidden="true" className={`absolute ${DRAWER_BADGE} h-2 w-2 rounded-full bg-accent`} />}
    </DrawerButton>
  );

  const latestSidebar = useRef({ closeDrawer, openTerminalAttention, unfold: () => {} });
  latestSidebar.current = {
    closeDrawer,
    openTerminalAttention,
    // closePane first, so a pane Bot Details pushed out stays shut too
    unfold: () => { closePane(); slotPanels.forEach((panel) => closeSlot(panel)); },
  };
  // The list is memo'd: fresh handlers here would redraw it with every line of the open chat.
  const sidebarHandlers = useMemo(() => ({
    onClose: () => latestSidebar.current.closeDrawer(),
    onTerminalAttention: (attention: TerminalAttention) => latestSidebar.current.openTerminalAttention(attention),
    onUnfold: () => latestSidebar.current.unfold(),
  }), []);

  return (
    <div className="flex h-full flex-col">
      {(window.ogb?.platform === "win32" || window.pointDevice) && <PointAskHost bot={bot} group={group} />}
      {/* Windows titleBarOverlay drag strip; height reserved via body padding. */}
      {typeof window !== "undefined" && window.ogb?.platform === "win32" ? (
        <div className="orbit-windows-caption" aria-hidden />
      ) : null}
      {/* the one tip layer for every title in the app */}
      <GlobalTooltip />
      <CallHostSlot />
      <ChatChores />
      {/* fixed-position popup, bottom-left — outside the layout flow */}
      <StorageHeadsUp aiChecked={state.instances !== initialState.instances && aiChecked} />
      {themeToast && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none fixed bottom-4 left-1/2 z-[110] -translate-x-1/2 rounded-full border border-hairline/50 bg-card px-3.5 py-1.5 text-[13px] text-ink shadow-xl"
        >
          {themeToast}
        </div>
      )}
      <div ref={drawerShellRef} className="relative flex min-h-0 flex-1" data-menu-shell="">
      {phoneMenu()}
      <div
        aria-hidden
        data-phone-drawer-scrim
        onMouseDown={(e) => e.target === e.currentTarget && setDrawerOpen(false)}
        className="pointer-events-none absolute inset-0 z-30 bg-black/50 opacity-0 transition-opacity duration-(--motion-large) ease-entrance peer-aria-expanded:pointer-events-auto peer-aria-expanded:opacity-100 motion-reduce:transition-none md:hidden"
      />
      <Sidebar
        open={drawerOpen}
        onOverlayChange={setSidebarOverlay}
        {...sidebarHandlers}
        folded={slotShown}
      />
      {/* its own slot: a page put in beside the list and the chat restyles both whole, by the "* + *" rules */}
      <div className="contents">{boardShown && <BoardView hidden={nativeViewOverlayOpen} closing={boardClosing} />}</div>
      {showConnect ? (
        <LazyView fallback={<BootFallback />}>
          <NoEngines allowProviders={connectForBot && (newBotWaits || state.createBotOpen !== true)} />
        </LazyView>
      ) : botsUnreadable ? (
        <main role="alert" className="flex h-full min-w-0 flex-1 flex-col items-center justify-center gap-3 bg-app px-6 text-center text-ink-secondary">
          <div className="text-[14px] text-ink">{t("chrome.botsUnreadable")}</div>
          <div className="text-[12px]">{t("chrome.botsUnreadableHint")}</div>
        </main>
      ) : builtChatId ? (
        <ChatBelow forum={forum} closing={boardClosing}>
        <div ref={conversationRef} className={`relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip md:flex-row ${watchDock}`}>
          <PhoneChatPages id={builtChatId} enabled={!terminalCovers && !nativeViewOverlayOpen} menuVisible={phoneMenuVisible} hidden={terminalCovers} rider={menuButtonRef} order={swipeOrder} onSelect={selectSwipe}>
            {(id, preview) => {
              const roomId = joinedRoomIdOf(id);
              return <div className="flex min-h-0 min-w-0 flex-1">
                {preview && phoneMenu(true)}
                <ChatPreviewContext.Provider value={preview}>
                  <PageChat id={id}>{(pageGroup, pageBot) => roomId ? <JoinedRoomView key={roomId} roomId={roomId} hidden={nativeViewOverlayOpen} onOpenTerminalPane={openGroupPane} />
                    : pageGroup && isTeamRoom(pageGroup) ? <TeamRoomView key={pageGroup.id} group={pageGroup} hidden={nativeViewOverlayOpen} />
                    : pageGroup ? <GroupView key={pageGroup.id} group={pageGroup} hidden={nativeViewOverlayOpen} onOpenTerminalPane={openGroupPane} />
                    : pageBot && <ChatView
                      bot={pageBot}
                      hidden={terminalCovers || nativeViewOverlayOpen}
                      chatCovered={terminalCovers || (phoneMenuVisible ? nativeViewOverlayOpen : modalOpen)}
                      focusComposerBlocked={preview || paletteOpen || terminalOpen}
                      findBlocked={preview || paletteOpen || terminalCovers}
                      onOpenTerminal={openMainTerminal}
                      onOpenTerminalPane={openTerminalPane}
                    />}</PageChat>
                </ChatPreviewContext.Provider>
              </div>;
            }}
          </PhoneChatPages>
          {bot && terminalMounted && (
            <div className="orbit-terminal-overlay absolute inset-0 z-20 flex" ref={parkTerminal} data-open={terminalCovers} inert={!terminalCovers} aria-hidden={!terminalCovers}>
              {createPortal(<LazyView fallback={<BootFallback label={t("terminal.connecting")} />}>
                {window.ogb?.terminal ? (
                  <TerminalWorkspace key={bot.id} bot={bot} visible={terminalOpen} focusBlocked={nativeViewOverlayOpen} paneFocus={botPaneFocus} onClose={closeTerminal} onMissing={() => leaveTerminal(true)} onPaneOrder={onPaneOrder} />
                ) : webTerminal ? (
                  <TerminalWorkspace key={bot.id} bot={bot} visible={terminalOpen} focusBlocked={nativeViewOverlayOpen} paneFocus={botPaneFocus} onClose={closeTerminal} onMissing={() => leaveTerminal(true)} onPaneOrder={onPaneOrder} webBridge={webTerminal} />
                ) : (
                  <RemoteTerminalView key={bot.id} bot={bot} visible={terminalOpen} paneFocus={botPaneFocus} onClose={closeTerminal} onPaneOrder={onPaneOrder} />
                )}
              </LazyView>, terminalBox)}
            </div>
          )}
          {withWatch && watchPanel(terminalCovers || drawerOpen || modalOpen || state.inspectorOpen || (state.settingsOpen && !phoneDetails))}
        </div>
        </ChatBelow>
      ) : forum ? null : (
        <BootFallback
          label={state.connected && state.hydrated ? t("chrome.noBots") : t("chrome.connecting")}
          mark={!state.connected || !state.hydrated}
        />
      )}
      <Presence open={Boolean(state.settingsOpen && bot && !phoneDetails)}>
        {(closing) => bot && (
          <LazyView overlay fallback={<OverlayCover closing={closing} className="z-30 bg-panel md:hidden" onClose={() => dispatch({ type: "toggleSettings", open: false })} />}>
            <SettingsPanel key={bot.id} bot={bot} closing={closing} />
          </LazyView>
        )}
      </Presence>
      <Presence open={Boolean(state.settingsOpen && !bot && (group || joinedId))}>
        {(closing) => (
          <LazyView overlay fallback={<OverlayCover closing={closing} className="z-30 bg-panel md:hidden" onClose={() => dispatch({ type: "toggleSettings", open: false })} />}>
            <RoomDetailsPanel key={group?.id ?? joinedId} group={group} joinedId={joinedId ?? undefined} closing={closing} />
          </LazyView>
        )}
      </Presence>
      <Presence open={Boolean(state.inspectorOpen && bot)}>
        {(closing) => bot && (
          <LazyView overlay fallback={<OverlayCover closing={closing} className="z-30 bg-panel md:hidden" onClose={() => dispatch({ type: "toggleInspector", open: false })} />}>
            <InspectorPanel bot={bot} closing={closing} />
          </LazyView>
        )}
      </Presence>
      <Presence open={state.appSettingsOpen}>
        {(closing) => (
          // open Settings hides the chat, so a phone still fetching the view shows its backdrop, not a chat that ignores taps
          <LazyView overlay fallback={<OverlayCover closing={closing} className="z-50 bg-black/50" onClose={() => dispatch({ type: "toggleAppSettings", open: false })} />}>
            <SettingsModal closing={closing} />
          </LazyView>
        )}
      </Presence>
      <Presence open={state.pluginsOpen}>
        {(closing) => (
          <LazyView overlay fallback={<OverlayCover closing={closing} className="z-50 bg-black/55 backdrop-blur-[2px]" onClose={() => dispatch({ type: "togglePlugins", open: false })} />}>
            <PluginsPanel closing={closing} />
          </LazyView>
        )}
      </Presence>
      {createBotSheet.mounted && createBotSheet.value && (
        <LazyView overlay fallback={<OverlayCover closing={createBotSheet.closing} className="z-40 bg-black/55 backdrop-blur-[2px]" onClose={createBotRequired ? undefined : () => dispatch({ type: "closeCreateBot" })} />}>
          <CreateBotSheet {...createBotSheet.value} closing={createBotSheet.closing} onClose={() => setSheetFor(null)} />
        </LazyView>
      )}
      {/* mounted after the modals: same z-50 tier, so DOM order keeps the
          palette on top when one of them is open underneath */}
      <LazyView overlay>
        <CommandPalette onOpenChange={setPaletteOpen} />
      </LazyView>
      </div>
    </div>
  );
}

const ONBOARDING_DONE_KEY = "omb-onboarding-done";

function onboardingDone(): boolean {
  try {
    return Boolean(localStorage.getItem(ONBOARDING_DONE_KEY) || localStorage.getItem("omb-email-gate"));
  } catch {
    return false;
  }
}

function setOnboardingDone() {
  try {
    localStorage.setItem(ONBOARDING_DONE_KEY, "true");
  } catch {
    /* ignore */
  }
}

// On by default; the PC still keeps a choice saved since this screen read it.
const turnOnStats = () => api("/api/analytics", { method: "PUT", body: JSON.stringify({ enabled: true, ifUnchosen: true }) });

/** Setup's sign-in screen again, for a browser that finished setup but holds no sign-in any more. */
function SignInAgain() {
  const { state, reconnectLive } = useStore(["signedOut"]);
  return state.signedOut && (
    <LazyView overlay fallback={null}>
      <Onboarding refused onDone={reconnectLive} />
    </LazyView>
  );
}

export default function App() {
  const [onboardingOpen, setOnboardingOpen] = useState(() => !onboardingDone());
  const [setupShown] = useState(onboardingOpen);
  useEffect(() => markColdOpen("mount"), []);
  useEffect(() => startIdleMotion(), []);
  // Every way out of setup, and a start with setup already done, so a Skip for now still counts.
  useEffect(() => {
    if (!onboardingOpen) statsOnUnlessChosen(turnOnStats, setupShown);
  }, [onboardingOpen, setupShown]);
  return (
    <I18nProvider>
      <DesktopCapabilitiesProvider>
      <StoreProvider>
        <Shell onboardingOpen={onboardingOpen} />
        {onboardingOpen ? (
          <LazyView overlay fallback={window.ogb ? <Connecting /> : null}>
            <Onboarding
              onDone={() => {
                setOnboardingDone();
                setOnboardingOpen(false);
              }}
            />
          </LazyView>
        ) : <SignInAgain />}
      </StoreProvider>
      </DesktopCapabilitiesProvider>
    </I18nProvider>
  );
}
