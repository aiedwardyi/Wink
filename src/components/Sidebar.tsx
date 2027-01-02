import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  ArrowDownToLine,
  BellDot,
  Bot as BotIcon,
  Check,
  Copy,
  Crown,
  FolderMinus,
  FolderPlus,
  Loader2,
  Pencil,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { isImeKey } from "@/lib/composer-enter";
import { conversationPreview } from "@/lib/conversation-preview";
import { EASE_STANDARD, MOTION_FAST_MS, MOTION_LARGE_MS } from "@/lib/motion";
import {
  moveSection,
  placeSection,
  sameSectionOrder,
  userSectionId,
  userSectionName,
  type SectionDropPlace,
} from "@/lib/sidebar-layout";
import {
  api,
  shownProfile,
  useStore,
  type Bot,
  type TerminalAttention,
  sameFields,
  useStoreSelect,
} from "@/state/store";

import { InitialsAvatar, profileInitials } from "./Avatar";
import { CallWidgetSlot } from "./CallSlots";
import { updaterActions, useUpdaterState } from "@/lib/updater";
import { aiUpdateKey, showUpdates, useAiUpdates, winkUpdateKey } from "@/lib/ai-updates";
import { ProviderBrandMark } from "./ProviderIcons";
import { useSidebarViewportWidth } from "@/lib/sidebar-viewport";
import { watchRowMotion } from "@/lib/chat-switch-diag";
import { cn } from "@/lib/cn";
import { MENU_ITEM_HOVER } from "@/lib/menu-style";
import { showToolCallsEnabled } from "@/lib/feature-flags";
import { showBotMenuCopy, showNewMenuExport, showPhoneDrawerCollapse, showSidebarPhone } from "@/lib/friends-chrome";
import { useSavedField } from "@/lib/saved-field";
import { nextRename } from "@/lib/rename";
import { downloadAllBots } from "@/lib/team-files";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { MIN_QUERY, SearchResults } from "./SearchResults";
import { TeamLibraryPanel, type TeamImportResult } from "./TeamLibraryPanel";
import { GroupWizard } from "./GroupWizard";
import { SidebarBotListItem, SidebarGroupListItem, useSidebarOrder, useSidebarRooms, type ListedBot, type ListedGroup } from "./SidebarRooms";
import { confirmRoomDelete, TeamRoomDialogs, TeamRoomMenuItems, TeamRoomSidebarActions } from "./TeamRoomMenu";
import { canEditRoom, joinedRoomIdOf, ownerAction, ownerProblem } from "@/lib/team-rooms";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  displaySidebarWidth,
  dockedDetailsWidth,
  fitSidebarWidth,
  loadCollapsedSections,
  loadExtraSections,
  loadSidebarCollapsed,
  loadSidebarWidth,
  saveCollapsedSections,
  saveExtraSections,
  saveSidebarCollapsed,
  saveSidebarWidth,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_INLINE_BREAKPOINT,
  SIDEBAR_MAX_WIDTH,
  restoreSidebarDragWidth,
  snapSidebarDrag,
  stepSidebarLayout,
  useSidebarSide,
  type SidebarDensity,
  type SidebarLayout,
} from "@/lib/sidebar-preferences";
import {
  canMoveToSection,
  listedGroups,
  joinedLast,
  moveSidebarItem,
  moveSidebarItemWithinTier,
  normalizeSidebarOrder,
  orderedSidebarItems,
  partitionSidebarItemKeys,
  sectionIdFor,
  sidebarPriorityFor,
  sameSidebarOrder,
  sidebarItemKey,
  sidebarRowDrop,
  UNASSIGNED_SECTION_ID,
  type SidebarPriority,
  type SidebarItemKind,
  type SidebarItemOrder,
  type SidebarOrder,
} from "@/lib/sidebar-order";
import { useSidebarDragScroll } from "@/lib/use-sidebar-drag-scroll";
import { useSidebarChoices, useSidebarLayout, type HeldSidebarLayout } from "@/lib/use-sidebar-layout";
import { useTouchDrag, type TouchDropMark } from "@/lib/use-touch-drag";
import { useListMenuDismiss } from "@/lib/use-hold-menu";
import { CREATED_SECTION_LIMIT } from "../../shared/section-names";
import { Presence, usePresence } from "@/lib/use-presence";
import { phoneSettingsAction, SidebarPhoneButton } from "./SidebarPhoneButton";
import { SidebarPinnedHeader, SidebarSectionHeader } from "./SidebarSectionHeader";
import { ArchivedBotsPanel, RecentlyDeletedPanel, TodayProvider, type MenuState, type SidebarRowDrag, type TrashedBot } from "./SidebarConversations";
import { anyChatNeedsYou } from "@/lib/open-question";
import { anyRoutineRinging, routineChatOnScreen } from "@/lib/routine-ring";
import { useArrivalGlow } from "@/lib/arrival-glow";
import { BoardButton } from "./BoardButton";
import { DeviceSwitcher } from "./DeviceSwitcher";
import { BrandMark } from "./BrandMark";
import { phoneSettingsAvailable } from "@/lib/phone-availability";
import { isPhone } from "@/lib/phone-swipe";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { t, useI18n } from "@/lib/i18n";
import { collapsedUnreadCount, formatCollapsedUnreadBadge, unreadConversationCount } from "@/lib/unread";
import { useJoinedRooms } from "@/lib/joined-rooms";
import { trackFeature, trackScreen } from "@/lib/usage-stats";
import { KEY_CHIP, shortcutKeys, shortcutLabel } from "@/lib/shortcuts";

// Effect-level easing: getComputedTiming().progress is then the eased edge position.
const SIDEBAR_MOTION = { duration: MOTION_LARGE_MS, easing: EASE_STANDARD };

// The view and the open docked panels; a closing panel keeps its own exit. Picked
// without reading style, which React's commit has just made dirty.
function besideViews(aside: HTMLElement): HTMLElement[] {
  const views: HTMLElement[] = [];
  const view = aside.nextElementSibling;
  for (let el = view; el; el = el.nextElementSibling) {
    if (el instanceof HTMLElement && (el === view || el.matches("[data-side-panel]:not([data-closing])"))) views.push(el);
  }
  return views;
}

function slideBeside(aside: HTMLElement, shift: number): Animation[] {
  const motions = besideViews(aside).map((el) => el.animate([{ transform: `translateX(${shift}px)` }, { transform: "none" }], SIDEBAR_MOTION));
  const view = aside.nextElementSibling;
  // A closing panel docked inside the view would ride its slide; translate leaves its own exit's transform alone.
  for (const el of view?.querySelectorAll<HTMLElement>("[data-side-panel][data-closing]") ?? []) {
    motions.push(el.animate([{ translate: `${-shift}px 0` }, { translate: "0 0" }], SIDEBAR_MOTION));
  }
  return motions;
}

export { compactSidebarModelLabel } from "./SidebarConversations";

export function UpdateButton({ iconOnly = false }: { iconOnly?: boolean }) {
  if (!window.ogb) return null;
  return <DesktopUpdateButton iconOnly={iconOnly} />;
}

function DesktopUpdateButton({ iconOnly }: { iconOnly: boolean }) {
  const { t } = useI18n();
  const s = useUpdaterState(true);
  const { updates, hidden, round } = useAiUpdates();
  const status = s?.status ?? "idle";
  // Main reports download and install status asynchronously.
  const [pending, setPending] = useState(false);
  useEffect(() => setPending(false), [status]);
  const ready = s?.status === "downloaded" ? s : null;
  const ai = updates.filter((each) => each.phase === "available" ||
    (each.phase === "failed" && !round?.kinds.includes(each.kind) && !(ready && hidden.has(aiUpdateKey(each)))));
  const running = updates.filter((each) => each.phase === "updating");
  const winkBusy = s?.status === "installing" || (s?.status === "downloading" && !s.background);
  const busy = winkBusy || running.length > 0;
  const spin = busy ? "motion-safe:animate-spin" : undefined;
  if (ready || ai.length || busy) {
    const only = !ready && !winkBusy && ai.length + running.length === 1 ? ai[0] ?? running[0] : null;
    const title = busy ? t("engines.update") : only ? t("engines.updateVersion", { name: only.name, version: only.to })
      : ready && !ai.length ? t("engines.updateVersion", { name: "Wink", version: ready.version ?? "" })
        : t("update.many", { count: ai.length + (ready ? 1 : 0) });
    return (
      <button
        type="button"
        data-update-pill={only?.kind ?? "wink"}
        onClick={() => showUpdates([...(s && (ready || winkBusy) ? [winkUpdateKey(s)] : []), ...ai.map(aiUpdateKey)])}
        title={title}
        aria-label={title}
        className={cn("inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-accent/15 text-[12px] font-medium text-accent hover:bg-accent/25", iconOnly ? "px-2" : "mr-1 px-2.5")}
      >
        {only ? <ProviderBrandMark driverKind={only.kind} size={13} className={spin} /> : <RefreshCw className={spin} size={13} aria-hidden="true" />}
        {!iconOnly && t("engines.update")}
      </button>
    );
  }
  // Wink finding and downloading a release by itself stays quiet until it is ready.
  if (s?.background && (status === "available" || status === "downloading")) return null;
  if (!s || (status !== "available" && status !== "error")) return null;
  const updater = updaterActions();
  const label = status === "available" ? t("update.versionAvailable", { version: s.version ?? "" }) : t("settings.updates.check");

  return (
    <button
      onClick={() => {
        if (status === "available") {
          setPending(true);
          return void updater.download();
        }
        void updater.check();
      }}
      disabled={pending}
      title={label}
      aria-label={label}
      className="relative flex size-10 items-center justify-center rounded-md text-accent hover:bg-raised disabled:opacity-60"
    >
      {pending ? (
        <Loader2 size={18} className="motion-safe:animate-spin" />
      ) : status === "available" ? (
        <ArrowDownToLine size={18} />
      ) : (
        <RefreshCw size={18} />
      )}
    </button>
  );
}

const NO_IDS: string[] = [];
const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

function preview(bot: Bot, showToolCalls = false): string {
  return conversationPreview(bot, t, showToolCalls);
}

/** What a folded section hides is read here, so its news redraws this header and not the list. */
function FoldedSectionHeader({ arrivalIds, joined, ...props }: Omit<ComponentProps<typeof SidebarSectionHeader>, "unreadBadge" | "needsYou" | "arrivalIds"> & {
  arrivalIds: readonly string[];
  joined: ReturnType<typeof useJoinedRooms>;
}) {
  const { unread, asking } = useStoreSelect((store) => {
    const bots = store.bots.filter((bot) => arrivalIds.includes(bot.id));
    const groups = store.groups.filter((group) => arrivalIds.includes(group.id));
    return {
      unread: unreadConversationCount(bots, groups, joined),
      asking: anyChatNeedsYou([...bots, ...groups], undefined, store.routines) || anyRoutineRinging(store.routineRuns, [...bots, ...groups]),
    };
  }, sameFields);
  return <SidebarSectionHeader {...props} arrivalIds={arrivalIds} unreadBadge={formatCollapsedUnreadBadge(unread)} needsYou={asking} />;
}

function RoomContextMenu({
  menu,
  closing,
  onClose,
  onReplace,
  onMoveToSection,
}: {
  menu: { groupId: string; x: number; y: number };
  closing: boolean;
  onClose: () => void;
  onReplace: () => void;
  onMoveToSection: (groupId: string) => void;
}) {
  const { t } = useI18n();
  const { rooms, dispatch } = useSidebarRooms();
  const group = useStoreSelect((store) => store.groups.find((g) => g.id === menu.groupId)) ?? rooms.find((g) => g.id === menu.groupId);
  const joinedId = joinedRoomIdOf(menu.groupId);
  const room = useJoinedRooms().find((each) => each.roomId === joinedId);
  const editable = !joinedId || canEditRoom(room);
  const [renaming, setRenaming] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuHeight, setMenuHeight] = useState(240);
  const renameRef = useRef<HTMLInputElement>(null);
  const rename = useSavedField(`group:${menu.groupId}:name`);
  const draft = rename.draft ?? group?.name ?? "";

  useLayoutEffect(() => {
    if (menuRef.current) setMenuHeight(Math.max(240, menuRef.current.offsetHeight + 12));
  }, [group?.name, renaming, t]);

  useEffect(() => {
    if (!closing) renameRef.current?.focus();
  }, [closing]);

  useListMenuDismiss("[data-room-menu]", "[data-sidebar-list]", closing, onClose);

  if (!group) return null;
  const cancelRename = () => {
    rename.change(null);
    onClose();
  };
  const saveRename = () => {
    if (rename.saving) return;
    const name = nextRename(group.name, draft);
    rename.change(name);
    if (name && joinedId) {
      return rename.save(() => ownerAction(joinedId, { name }), onClose).catch((cause) => rename.setError(t(ownerProblem(cause))));
    }
    if (name) dispatch({ type: "patchGroup", groupId: group.id, patch: { name } });
    onClose();
  };
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - menuHeight));
  const left = Math.min(menu.x, window.innerWidth - 240);
  return createPortal(
    <div
      ref={menuRef}
      data-room-menu
      data-closing={closing || undefined}
      inert={closing}
      style={{ top, left, maxHeight: window.innerHeight - 16 }}
      className="animate-pop-in fixed z-40 w-[228px] overflow-y-auto rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60"
    >
      <button
        onClick={() => {
          onReplace();
          dispatch({ type: "patchGroup", groupId: group.id, patch: { pinned: !group.pinned } });
          onClose();
        }}
        className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
      >
        {group.pinned ? <PinOff size={16} className="text-ink-secondary" /> : <Pin size={16} className="text-ink-secondary" />}
        {group.pinned ? t("chrome.unpin") : t("chrome.pin")}
      </button>
      {editable && (renaming ? (
        <div className="flex items-center gap-1 px-2 py-1">
          <input
            ref={renameRef}
            autoFocus
            value={draft}
            maxLength={100}
            aria-label={t("chrome.renameChannel", { name: group.name })}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => rename.change(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isImeKey(event.nativeEvent)) {
                event.preventDefault();
                void saveRename();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                cancelRename();
              }
            }}
            className="min-w-0 flex-1 rounded-lg bg-raised px-2 py-1.5 text-[14px] text-ink focus:outline-none focus-visible:ring-1 focus-visible:ring-accent"
          />
          <button
            type="button"
            onClick={() => void saveRename()}
            aria-label={t("chrome.saveChannelName")}
            title={t("room.save")}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <Check size={15} />
          </button>
          <button
            type="button"
            onClick={cancelRename}
            aria-label={t("chrome.cancelChannelRename")}
            title={t("settings.browserProfiles.cancel")}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={15} />
          </button>
        </div>
      ) : (
        <button
          onClick={() => setRenaming(true)}
          className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
        >
          <Pencil size={16} className="text-ink-secondary" />
          {t("chrome.renameChannel", { name: group.name })}
        </button>
      ))}
      {rename.error && <div role="alert" className="px-3.5 py-2 text-[12.5px] text-danger">{rename.error}</div>}
      <button
        onClick={() => {
          onClose();
          onMoveToSection(group.id);
        }}
        className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
      >
        <FolderPlus size={16} className="text-ink-secondary" />
        {t("chrome.moveToContext")}
      </button>

      <TeamRoomSidebarActions group={group} onClose={onClose} />
      {editable && <button
        onClick={() => {
          confirmRoomDelete(group);
          onClose();
        }}
        className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-danger hover:bg-raised/40"
      >
        <Trash2 size={16} />
        {t("chrome.deleteChannel")}
      </button>}
    </div>,
    document.body,
  );
}

/** Move-to-section popover: existing sections as chips (checkmark on the
 * target's current one), a create field, and a remove action. Serves bots
 * and channels alike — the caller supplies the assignment. Mirrors the
 * context menu's fixed positioning + dismiss-on-outside-click contract. */
function SectionPicker({
  current,
  extraSections,
  anchor,
  closing,
  onClose,
  onAssign,
}: {
  /** the target's current section; undefined = none */
  current: string | undefined;
  extraSections: string[];
  anchor: { x: number; y: number };
  closing: boolean;
  onClose: () => void;
  /** "" clears the assignment. */
  onAssign: (section: string) => void;
}) {
  const { t } = useI18n();
  const { state } = useSidebarRooms();
  const [name, setName] = useState("");
  const trimmed = name.trim();
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!closing) nameRef.current?.focus();
  }, [closing]);

  useListMenuDismiss("[data-section-picker]", "[data-sidebar-list]", closing, onClose);

  // Hidden bots can carry a stale assignment; don't offer it as a context.
  // Channels and bots share one namespace, so Work or Personal can hold both.
  const sections = [
    ...new Set([
      ...state.bots.filter((b) => !b.hidden && b.section).map((b) => b.section!),
      ...state.groups.filter((g) => g.section).map((g) => g.section!),
      ...extraSections,
    ]),
  ].filter((section) => sectionIdFor(section) !== UNASSIGNED_SECTION_ID);
  const choices = useSidebarChoices(sections, (section) => section);

  const assign = (section: string) => {
    onAssign(userSectionName(sectionIdFor(section)) ?? "");
    onClose();
  };

  const top = Math.max(8, Math.min(anchor.y, window.innerHeight - 300));
  const left = Math.min(anchor.x, window.innerWidth - 260);

  return createPortal(
    <div
      data-section-picker
      data-closing={closing || undefined}
      inert={closing}
      style={{ top, left, maxHeight: window.innerHeight - top - 8 }}
      className="animate-pop-in fixed z-40 flex w-[236px] flex-col overflow-hidden rounded-xl border border-hairline/50 bg-card py-2 shadow-2xl shadow-black/60"
    >
      <div className="px-3.5 pb-1 text-[10px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
        {t("chrome.moveToContext")}
      </div>
      {choices.items.length > 0 && (
        <div {...choices.events} className="flex min-h-0 flex-col gap-0.5 overflow-y-auto px-1.5 py-1">
          {choices.items.map((section) => (
            <button
              key={section}
              data-list-press={section}
              onClick={() => assign(section)}
              className={cn(
                "flex w-full shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px]",
                section === current ? "bg-raised text-ink" : cn("text-ink", MENU_ITEM_HOVER),
                choices.missing(section) && "invisible",
              )}
            >
              <span className="truncate">{section}</span>
              {section === current && <Check size={14} className="shrink-0 text-accent" />}
            </button>
          ))}
        </div>
      )}
      <form
        className="flex items-center gap-1.5 px-2.5 py-1"
        onSubmit={(e) => {
          e.preventDefault();
          if (!trimmed || trimmed.length > 60) return;
          assign(trimmed);
        }}
      >
        <input
          ref={nameRef}
          autoFocus
          maxLength={60}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("chrome.newContextName")}
          aria-label={t("chrome.newContextName")}
          className="w-full rounded-lg bg-raised/70 px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
        />
        <button
          type="submit"
          disabled={!trimmed || trimmed.length > 60}
          className={cn(
            "shrink-0 rounded-lg px-2.5 py-1.5 text-[12px] font-medium",
            trimmed ? "bg-accent text-panel" : "bg-raised/70 text-ink-secondary",
          )}
        >
          {t("chrome.add")}
        </button>
      </form>
      {current && (
        <>
          <div className="mx-2 my-1 border-t border-hairline/40" />
          <button
            onClick={() => assign("")}
            className="flex w-full items-center gap-3 px-3.5 py-2 text-left text-[13px] text-danger hover:bg-raised/40"
          >
            <FolderMinus size={15} />
            {t("chrome.removeFromContext")}
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}

function BotContextMenu({
  menu,
  closing,
  onClose,
  onReplace,
  onMoveToSection,
  onDeleteRequest,
}: {
  menu: MenuState;
  closing: boolean;
  onClose: () => void;
  /** The choice gives the row another place: end the hold that keeps rows still under the mouse. */
  onReplace: () => void;
  onMoveToSection: (botId: string) => void;
  onDeleteRequest: (bot: Bot) => void;
}) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const bot = state.bots.find((b) => b.id === menu.botId);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuHeight, setMenuHeight] = useState(380);

  useLayoutEffect(() => {
    if (menuRef.current) setMenuHeight(Math.max(380, menuRef.current.offsetHeight + 8));
  }, [bot, t]);

  useListMenuDismiss("[data-bot-menu]", "[data-sidebar-list]", closing, onClose);

  if (!bot) return null;
  const engine = state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId);
  const canCoordinate = engine?.capabilities?.agentsMcp === true;
  const activeBots = state.bots.filter((candidate) => !candidate.hidden);
  const archiveBlocked = Boolean(bot.chiefOfStaff) || activeBots.length <= 1;
  const archiveHint = bot.chiefOfStaff
    ? t("chrome.chooseAnotherChief")
    : activeBots.length <= 1
      ? t("chrome.keepOneBot")
      : t("chrome.archiveHint");
  // keep the menu on-screen near the click
  const top = Math.max(8, Math.min(menu.y, window.innerHeight - menuHeight));
  const left = Math.min(menu.x, window.innerWidth - 300);

  const item = (
    icon: React.ReactNode,
    label: string,
    onClick?: () => void,
    opts?: { danger?: boolean; disabled?: boolean; hint?: string },
  ) => (
    <button
      key={label}
      disabled={opts?.disabled}
      onClick={() => {
        onClick?.();
        onClose();
      }}
      title={opts?.hint}
      className={cn(
        "flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px]",
        opts?.danger ? "text-danger" : "text-ink",
        opts?.disabled
          ? "cursor-default opacity-40"
          : opts?.danger
            ? "hover:bg-raised/40"
            : MENU_ITEM_HOVER,
      )}
    >
      {icon}
      {label}
    </button>
  );
  const divider = (key: string) => <div key={key} className="mx-2 my-1 border-t border-hairline/40" />;

  return createPortal(
    <div
      ref={menuRef}
      data-bot-menu
      data-closing={closing || undefined}
      inert={closing}
      style={{ top, left, maxHeight: window.innerHeight - 16 }}
      className="animate-pop-in fixed z-40 w-[280px] overflow-y-auto rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60"
    >
      {[
        item(
          bot.pinned ? <PinOff size={16} className="text-ink-secondary" /> : <Pin size={16} className="text-ink-secondary" />,
          bot.pinned ? t("chrome.unpin") : t("chrome.pin"),
          () => {
            onReplace();
            dispatch({ type: "updateBot", botId: bot.id, patch: { pinned: !bot.pinned } });
          },
        ),
        item(
          <Crown size={16} className={bot.chiefOfStaff ? "text-accent" : "text-ink-secondary"} />,
          bot.chiefOfStaff ? t("chrome.removeChief") : t("chrome.makeChief"),
          () => {
            onReplace();
            dispatch({ type: "updateBot", botId: bot.id, patch: { chiefOfStaff: !bot.chiefOfStaff } });
          },
          { hint: !bot.chiefOfStaff && !canCoordinate ? t("chrome.cannotContactTeammates") : undefined },
        ),
        item(<FolderPlus size={16} className="text-ink-secondary" />, t("chrome.moveToSection"), () => {
          onClose();
          onMoveToSection(bot.id);
        }),
        item(<BellDot size={16} className="text-ink-secondary" />, t("chrome.markUnread"), () =>
          dispatch({ type: "markUnread", botId: bot.id }),
        ),
        divider("d1"),
        item(<Pencil size={16} className="text-ink-secondary" />, t("chrome.editProfile"), () => {
          dispatch({ type: "select", id: bot.id });
          dispatch({ type: "toggleSettings", open: true });
        }),
        showBotMenuCopy() && item(<Copy size={16} className="text-ink-secondary" />, t("chrome.duplicate"), () =>
          dispatch({ type: "duplicateBot", botId: bot.id }),
        ),
        divider("d3"),
        item(
          <Archive size={16} className="text-ink-secondary" />,
          t("chrome.archive"),
          () => {
            onReplace();
            dispatch({ type: "updateBot", botId: bot.id, patch: { hidden: true } });
            const next = activeBots.find((candidate) => candidate.id !== bot.id);
            if (state.selectedId === bot.id && next) dispatch({ type: "select", id: next.id });
          },
          { disabled: archiveBlocked, hint: archiveHint },
        ),
        item(<Trash2 size={16} />, t("chrome.delete"), () => onDeleteRequest(bot), {
          danger: true,
        }),
      ]}
    </div>,
    document.body,
  );
}

export const Sidebar = memo(function Sidebar({
  open,
  onClose,
  onOverlayChange,
  onTerminalAttention,
  folded: paneFolded = false,
  onUnfold,
}: {
  open: boolean;
  onClose: () => void;
  onOverlayChange?: (key: string | null) => void;
  onTerminalAttention?: (attention: TerminalAttention) => void;
  /** A right slot panel is open: show faces only, leaving the saved layout as it is. */
  folded?: boolean;
  onUnfold?: () => void;
}) {
  const { t } = useI18n();
  const { state, rooms, dispatch, moveToSection, flushBotPatches } = useSidebarRooms();
  const profile = shownProfile(state);
  const { capabilities } = useDesktopCapabilities();
  const showPhone = showSidebarPhone() && phoneSettingsAvailable(capabilities.host);
  const importReturnRef = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Bot | null>(null);
  const [drag, setDrag] = useState<{ kind: SidebarItemKind; from: string; over: string | null; away?: boolean } | null>(null);
  const [itemSectionDropTarget, setItemSectionDropTarget] = useState<string | null>(null);
  const { sidebarOrder, sidebarOrderRef, saveOrder } = useSidebarOrder();
  const [draggingSectionId, setDraggingSectionId] = useState<string | null>(null);
  const [sectionDropTarget, setSectionDropTarget] = useState<{ id: string; place: SectionDropPlace } | null>(null);
  const [reorderAnnouncement, setReorderAnnouncement] = useState("");
  const sectionDragRef = useRef<{
    from: string | null;
    over: { id: string; place: SectionDropPlace } | null;
  }>({ from: null, over: null });
  const [sectionPicker, setSectionPicker] = useState<MenuState | null>(null);
  const [roomMenu, setRoomMenu] = useState<{ groupId: string; x: number; y: number } | null>(null);
  const [roomSectionPicker, setRoomSectionPicker] = useState<{ groupId: string; x: number; y: number } | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  useEffect(() => { if (plusOpen) trackScreen("new-menu"); }, [plusOpen]);
  const [pendingSections, setPendingSections] = useState(loadExtraSections);
  const { createdSections, hydrated, snapshots } = state;
  const extraSections = [...new Set([...pendingSections, ...createdSections])].slice(0, CREATED_SECTION_LIMIT);
  useEffect(() => {
    if (!hydrated || !pendingSections.length) return;
    const pending = pendingSections.filter((name) => !createdSections.includes(name));
    if (pending.length !== pendingSections.length) {
      saveExtraSections(pending);
      setPendingSections(pending);
      return;
    }
    void api("/api/bots/sections", { method: "POST", body: JSON.stringify({ names: pending }) }).catch(() => {});
  }, [createdSections, hydrated, pendingSections, snapshots]);
  const [newSectionOpen, setNewSectionOpen] = useState(false);
  const [newSectionName, setNewSectionName] = useState("");
  const newSectionRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (plusOpen) return;
    setNewSectionOpen(false);
    setNewSectionName("");
  }, [plusOpen]);
  useEffect(() => {
    if (newSectionOpen) newSectionRef.current?.focus();
  }, [newSectionOpen]);
  const [wizard, setWizard] = useState(false);
  useEffect(() => { if (wizard) trackScreen("new-room"); }, [wizard]);
  const [teamLibraryOpen, setTeamLibraryOpen] = useState(false);
  useEffect(() => { if (teamLibraryOpen) trackScreen("teams-library"); }, [teamLibraryOpen]);
  const [teamInstallUrl, setTeamInstallUrl] = useState<string | null>(null);
  const [archivedBotsOpen, setArchivedBotsOpen] = useState(false);
  useEffect(() => { if (archivedBotsOpen) trackScreen("archived"); }, [archivedBotsOpen]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashBots, setTrashBots] = useState<TrashedBot[]>([]);
  const [exportingTeam, setExportingTeam] = useState(false);
  const [teamFeedback, setTeamFeedback] = useState<{
    error: boolean;
    text: string;
    undo?: TeamImportResult;
    restoreBotId?: string;
  } | null>(null);
  const [deleteReach, setDeleteReach] = useState<"local" | "every-pc" | null>(null);
  const deletePresence = usePresence(deleteTarget);
  const menuPresence = usePresence(menu);
  const sectionPickerPresence = usePresence(sectionPicker);
  const roomMenuPresence = usePresence(roomMenu);
  const roomSectionPickerPresence = usePresence(roomSectionPicker);
  const wizardPresence = usePresence(wizard);
  const toast = usePresence(teamFeedback);
  const [query, setQuery] = useState("");
  const [savedCollapsed, setSidebarCollapsed] = useState(() => loadSidebarCollapsed());
  const held = useRef<HeldSidebarLayout<SidebarRows> | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const composingSearch = useRef(false);
  const [beside, setBeside] = useState({ paneFolded, folded: paneFolded });
  // A pane opened from the search field leaves the list wide: folding would take the field away from the typing hand.
  if (beside.paneFolded !== paneFolded) setBeside({ paneFolded, folded: paneFolded && document.activeElement !== searchInputRef.current });
  const { folded } = beside;
  // the phone drawer has no unfold button, so a fold saved in landscape waits for the wide layout
  const phone = useIsPhone();
  const sidebarCollapsed = (savedCollapsed && (!phone || showPhoneDrawerCollapse())) || folded;
  const [collapsedSections, setCollapsedSections] = useState(() => new Set(loadCollapsedSections()));
  const sidebarSide = useSidebarSide();
  const sidebarOnRight = sidebarSide === "right";
  const joinedRooms = useJoinedRooms();
  const { unread: collapsedUnread, question: collapsedQuestion, routine: collapsedRoutine } = useStoreSelect((store) => {
    if (!sidebarCollapsed) return { unread: 0, question: false, routine: false };
    const chats = [...store.bots, ...listedGroups(store.groups)];
    const exceptId = routineChatOnScreen(store) ? store.selectedId : undefined;
    return {
      unread: collapsedUnreadCount(store.bots, store.groups, store.selectedId, joinedRooms),
      question: anyChatNeedsYou(chats, exceptId, store.routines),
      routine: anyRoutineRinging(store.routineRuns, chats, exceptId),
    };
  }, sameFields);
  const collapsedUnreadBadge = formatCollapsedUnreadBadge(collapsedUnread);
  const collapsedAsking = collapsedQuestion || collapsedRoutine;
  const collapsedBadgeRef = useRef<HTMLSpanElement>(null);
  // null while expanded, so a fold shows its count without popping it
  const lastCollapsedUnread = useRef<number | null>(sidebarCollapsed ? collapsedUnread : null);
  useEffect(() => {
    const last = lastCollapsedUnread.current;
    if (
      last !== null && collapsedUnread > last &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      collapsedBadgeRef.current?.animate(
        [{ transform: "scale(1)" }, { transform: "scale(1.3)" }, { transform: "scale(1)" }],
        { duration: MOTION_FAST_MS, easing: EASE_STANDARD },
      );
    }
    lastCollapsedUnread.current = sidebarCollapsed ? collapsedUnread : null;
  }, [collapsedUnread, sidebarCollapsed]);
  const density: SidebarDensity = sidebarCollapsed ? "icons" : "comfortable";
  const backOverlay = deleteTarget ? "delete" : sectionPicker ? "section" : roomSectionPicker ? "room-section"
    : menu ? "menu" : roomMenu ? "room-menu" : wizard ? "wizard" : archivedBotsOpen ? "archived"
    : trashOpen ? "trash" : teamLibraryOpen ? "team-library" : plusOpen ? "plus" : null;
  useEffect(() => {
    onOverlayChange?.(backOverlay);
  }, [backOverlay, onOverlayChange]);
  useEffect(() => {
    const close = () => {
      if (deleteTarget) setDeleteTarget(null);
      else if (sectionPicker) setSectionPicker(null);
      else if (roomSectionPicker) setRoomSectionPicker(null);
      else if (menu) setMenu(null);
      else if (roomMenu) setRoomMenu(null);
      else if (wizard) setWizard(false);
      else if (archivedBotsOpen) setArchivedBotsOpen(false);
      else if (trashOpen) setTrashOpen(false);
      else if (teamLibraryOpen) { setTeamLibraryOpen(false); setTeamInstallUrl(null); }
      else if (plusOpen) setPlusOpen(false);
    };
    window.addEventListener("orbit:close-sidebar-overlay", close);
    return () => window.removeEventListener("orbit:close-sidebar-overlay", close);
  }, [backOverlay]);
  useEffect(() => {
    if (!state.revealed) return;
    setDeleteTarget(null);
    setSectionPicker(null);
    setRoomSectionPicker(null);
    setMenu(null);
    setRoomMenu(null);
    setWizard(false);
    setArchivedBotsOpen(false);
    setTrashOpen(false);
    setTeamLibraryOpen(false);
    setTeamInstallUrl(null);
    setPlusOpen(false);
  }, [state.revealed]);
  // Desktop never opens the drawer, so only a phone drawer closing reaches this.
  useEffect(() => {
    if (!open) setPlusOpen(false);
  }, [open]);
  const [sidebarWidth, setSidebarWidth] = useState(() => loadSidebarWidth());
  const sidebarWidthRef = useRef(sidebarWidth);
  const sidebarCollapsedRef = useRef(savedCollapsed);
  const focusSearchAfterExpand = useRef(false);
  const resizeFrom = useRef<{ x: number; width: number; collapsed: boolean; query: string } | null>(null);
  const [resizing, setResizing] = useState(false);
  const asideRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => watchRowMotion(asideRef.current), []);
  const sidebarGhostRef = useRef<HTMLDivElement>(null);
  const shownSidebarWidth = useRef(0);
  const shownSidebarSide = useRef(sidebarSide);
  const swapCarry = useRef(0);
  // Bot details docks beside the chat above the breakpoint and takes width from it.
  const dockedAsideWidth = useStoreSelect((store) => dockedDetailsWidth(
    store.settingsOpen,
    joinedRoomIdOf(store.selectedId) !== null || store.groups.some((g) => g.id === store.selectedId),
    store.bots.length,
  ));
  const viewportWidth = useSidebarViewportWidth(dockedAsideWidth);
  const sidebarDisplayWidth = displaySidebarWidth({
    collapsed: sidebarCollapsed,
    width: fitSidebarWidth(sidebarWidth, viewportWidth, dockedAsideWidth),
  });

  const applySidebarLayout = (next: SidebarLayout) => {
    if (next.collapsed) setQuery("");
    sidebarWidthRef.current = next.width;
    sidebarCollapsedRef.current = next.collapsed;
    setSidebarWidth(next.width);
    setSidebarCollapsed(next.collapsed);
  };

  const persistSidebarLayout = (next: SidebarLayout) => {
    saveSidebarWidth(next.width);
    saveSidebarCollapsed(next.collapsed);
  };

  const onSidebarResizeStart = (event: PointerEvent<HTMLDivElement>) => {
    resizeFrom.current = {
      x: event.clientX,
      width: sidebarCollapsedRef.current ? sidebarWidthRef.current : fitSidebarWidth(sidebarWidthRef.current, viewportWidth, dockedAsideWidth),
      collapsed: sidebarCollapsedRef.current,
      query,
    };
    setResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onSidebarResizeMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!resizeFrom.current) return;
    // On the right edge the handle sits on the sidebar's left, so dragging
    // toward the screen edge (negative screen delta) is what widens it.
    const dragDelta = event.clientX - resizeFrom.current.x;
    const next = snapSidebarDrag(
      { width: resizeFrom.current.width, collapsed: resizeFrom.current.collapsed },
      sidebarOnRight ? -dragDelta : dragDelta,
    );
    if (next.collapsed !== resizeFrom.current.collapsed) {
      resizeFrom.current = {
        x: event.clientX,
        width: next.width,
        collapsed: next.collapsed,
        query: resizeFrom.current.query,
      };
    }
    applySidebarLayout(next);
  };
  const onSidebarResizeEnd = (event?: PointerEvent<HTMLDivElement>) => {
    if (!resizeFrom.current) return;
    resizeFrom.current = null;
    setResizing(false);
    event?.currentTarget.releasePointerCapture(event.pointerId);
    saveSidebarWidth(sidebarWidthRef.current);
    saveSidebarCollapsed(sidebarCollapsedRef.current);
  };
  const onSidebarResizeCancel = () => {
    const start = restoreSidebarDragWidth(resizeFrom.current);
    if (start == null || !resizeFrom.current) return;
    const queryToRestore = resizeFrom.current.query;
    resizeFrom.current = null;
    applySidebarLayout({ width: start.width, collapsed: start.collapsed });
    setQuery(queryToRestore);
    setResizing(false);
  };
  const onSidebarResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // Same mirroring as the pointer drag: on the right, "toward the edge" is Left.
    const key = sidebarOnRight
      ? event.key === "ArrowRight" ? "ArrowLeft" : event.key === "ArrowLeft" ? "ArrowRight" : event.key
      : event.key;
    const next = stepSidebarLayout(
      {
        width: fitSidebarWidth(sidebarWidthRef.current, viewportWidth, dockedAsideWidth),
        collapsed: sidebarCollapsedRef.current,
      },
      key,
    );
    if (next == null) return;
    event.preventDefault();
    applySidebarLayout(next);
    saveSidebarWidth(next.width);
    saveSidebarCollapsed(next.collapsed);
  };

  useEffect(() => {
    if (!resizing) return;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    // A release over a window-drag region or another window never reaches the handle.
    const end = () => onSidebarResizeEnd();
    const cancel = (event: KeyboardEvent) => event.key === "Escape" && onSidebarResizeCancel();
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", onSidebarResizeCancel);
    window.addEventListener("blur", end);
    window.addEventListener("keydown", cancel);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", onSidebarResizeCancel);
      window.removeEventListener("blur", end);
      window.removeEventListener("keydown", cancel);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
    };
  }, [resizing]);

  // Never transition the aside's width or the view's margin: their content would
  // reflow every frame. Both snap; the ghost draws the edge and the view follows by transform.
  useLayoutEffect(() => {
    const from = shownSidebarWidth.current;
    shownSidebarWidth.current = sidebarDisplayWidth;
    const aside = asideRef.current;
    const ghost = sidebarGhostRef.current;
    if (!from || resizing || from === sidebarDisplayWidth || !aside || !ghost) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const shift = from - sidebarDisplayWidth;
    if (!window.matchMedia?.(`(min-width: ${SIDEBAR_INLINE_BREAKPOINT}px)`).matches) {
      if (!open) return;
      if (shift > 0) {
        ghost.style.width = `${shift}px`;
        // The drawer is anchored to its own edge, so the strip it uncovers is on
        // the other one: past the aside's right edge on the right, where the
        // ghost already sits, but across from it on the left.
        if (!sidebarOnRight) ghost.style.left = `${-shift}px`;
      }
      const slide = aside.animate(
        [{ transform: `translateX(${sidebarOnRight ? -shift : shift}px)` }, { transform: "translateX(0)" }],
        SIDEBAR_MOTION,
      );
      slide.onfinish = () => {
        ghost.style.width = "";
        ghost.style.left = "";
      };
      return () => {
        const progress = slide.effect?.getComputedTiming().progress;
        if (progress != null) shownSidebarWidth.current = from + (sidebarDisplayWidth - from) * progress;
        slide.cancel();
        ghost.style.width = "";
        ghost.style.left = "";
      };
    }
    const motions: Animation[] = [];
    // On the right the sidebar's growing/shrinking edge is its left, not its right.
    const railShift = sidebarOnRight ? -shift : shift;
    // An expanding list is uncovered by the view sliding off it, so only a shrink needs the ghost edge.
    if (shift > 0) {
      ghost.style.width = `${shift}px`;
      const shrink = ghost.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], { ...SIDEBAR_MOTION, fill: "forwards" });
      shrink.onfinish = () => {
        shrink.cancel();
        ghost.style.width = "";
      };
      motions.push(shrink);
    }
    motions.push(...slideBeside(aside, railShift));
    const view = aside.nextElementSibling;
    // the list's raised badges would show through the view sliding off it
    const raised = shift < 0 && view instanceof HTMLElement ? view : null;
    if (raised) {
      raised.style.zIndex = "11";
      motions[0]!.onfinish = () => { raised.style.zIndex = ""; };
    }
    return () => {
      const progress = motions[0]?.effect?.getComputedTiming().progress;
      if (progress != null) shownSidebarWidth.current = from + (sidebarDisplayWidth - from) * progress;
      for (const motion of motions) {
        motion.finished.catch(() => undefined);
        motion.cancel();
      }
      ghost.style.width = "";
      if (raised) raised.style.zIndex = "";
    };
  }, [sidebarDisplayWidth]);

  // A side swap snaps the layout once, like a fold: the views glide the list's width
  // off its new place while the ghost holds its old one, so nothing crosses the screen.
  useLayoutEffect(() => {
    const from = shownSidebarSide.current;
    shownSidebarSide.current = sidebarSide;
    const aside = asideRef.current;
    const ghost = sidebarGhostRef.current;
    if (from === sidebarSide || !aside || !ghost) return;
    // the closed drawer's translate flips edge to edge; it must not slide across the chat
    for (const motion of aside.getAnimations()) motion.finish();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (!window.matchMedia(`(min-width: ${SIDEBAR_INLINE_BREAKPOINT}px)`).matches) return;
    // an interrupted swap reverses from where the views are
    const shift = (sidebarOnRight ? sidebarDisplayWidth : -sidebarDisplayWidth) + swapCarry.current;
    swapCarry.current = 0;
    if (!shift) return;
    const across = (aside.parentElement?.clientWidth ?? 0) - sidebarDisplayWidth;
    ghost.style.width = `${Math.abs(shift)}px`;
    ghost.style.left = `${sidebarOnRight ? -across : across + sidebarDisplayWidth - Math.abs(shift)}px`;
    ghost.style.transformOrigin = sidebarOnRight ? "left" : "right";
    const shrink = ghost.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], { ...SIDEBAR_MOTION, fill: "forwards" });
    const motions = [shrink, ...slideBeside(aside, shift)];
    // md:order-last paints the list over the views sliding across it; its raised badges stay under them too
    const raised = besideViews(aside).filter((el) => !el.style.zIndex);
    aside.style.isolation = "isolate";
    for (const el of raised) el.style.zIndex = "11";
    const settle = () => {
      ghost.style.width = "";
      ghost.style.left = "";
      ghost.style.transformOrigin = "";
      aside.style.isolation = "";
      for (const el of raised) el.style.zIndex = "";
    };
    shrink.onfinish = () => {
      shrink.cancel();
      settle();
    };
    return () => {
      const progress = shrink.effect?.getComputedTiming().progress;
      if (progress != null) swapCarry.current = shift * (1 - progress);
      for (const motion of motions) {
        motion.finished.catch(() => undefined);
        motion.cancel();
      }
      settle();
    };
  }, [sidebarSide]);

  useEffect(() => {
    if (sidebarCollapsed || !focusSearchAfterExpand.current) return;
    focusSearchAfterExpand.current = false;
    // A touch device pops its virtual keyboard on focus, fighting the
    // expand animation. Only autofocus where a keyboard is already up.
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    searchInputRef.current?.focus();
  }, [sidebarCollapsed]);

  const toggleCollapsed = () => {
    if (folded) return onUnfold?.();
    if (sidebarCollapsed) focusSearchAfterExpand.current = true;
    const next = { width: sidebarWidthRef.current, collapsed: !sidebarCollapsed };
    applySidebarLayout(next);
    persistSidebarLayout(next);
  };

  // Escape cancels a drag before it closes the drawer.
  useEffect(() => {
    if (!open && !drag && !plusOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (drag) resetRowDrag();
      else if (plusOpen) {
        event.preventDefault();
        setPlusOpen(false);
        importReturnRef.current?.focus({ preventScroll: true });
      } else onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open, onClose, drag, plusOpen]);

  useEffect(() => {
    return window.ogb?.onPackageInstall?.((url) => {
      setTeamInstallUrl(url);
      setTeamLibraryOpen(true);
    });
  }, []);

  const refreshTrash = useCallback(() => {
    void api("/api/bot-trash")
      .then((body: { bots?: TrashedBot[] }) => setTrashBots(body?.bots ?? []))
      .catch(() => {});
  }, []);
  // a delete here or on another PC changes the bot list, and the menu shows the newest count
  useEffect(() => {
    if (state.hydrated) refreshTrash();
  }, [refreshTrash, state.hydrated, state.bots.length, plusOpen]);

  const undoTrash = (botId: string) => {
    setTeamFeedback(null);
    dispatch({
      type: "restoreBot", botId, onRestored: () => { list.clear(); list.redraw(); refreshTrash(); },
      onError: (cause) => setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) }),
    });
  };

  useEffect(() => {
    if (!teamFeedback) return;
    const timer = window.setTimeout(() => setTeamFeedback(null), 5000);
    return () => window.clearTimeout(timer);
  }, [teamFeedback]);

  useEffect(() => {
    if (!deleteTarget) {
      setDeleteReach(null);
      return;
    }
    let live = true;
    setDeleteReach(null);
    void api("/api/profile-sync")
      .then((body) => {
        if (!live) return;
        // A connected folder with chat sync off does not copy a delete to other PCs.
        const everyPc = body?.configured === true && body?.syncChats === true;
        setDeleteReach(everyPc ? "every-pc" : "local");
      })
      .catch(() => {
        if (live) setDeleteReach("local");
      });
    return () => {
      live = false;
    };
  }, [deleteTarget]);

  const exportAllBots = async () => {
    trackFeature("export");
    setExportingTeam(true);
    setTeamFeedback(null);
    try {
      const exported = await downloadAllBots();
      setTeamFeedback({ error: false, text: t(exported.members === 1 ? "chrome.botsExportedOne" : "chrome.botsExported", { count: exported.members }) });
    } catch (cause) {
      setTeamFeedback({
        error: true,
        text: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setExportingTeam(false);
    }
  };

  const undoTeamLoad = async (result: TeamImportResult) => {
    setTeamFeedback(null);
    try {
      await Promise.all([
        ...result.importedRoutineIds.map((routineId) =>
          api(`/api/routines/${routineId}`, { method: "DELETE" }).then(() =>
            dispatch({ type: "routineDeleted", routineId }),
          ),
        ),
        ...result.importedGroupIds.map((groupId) =>
          api(`/api/groups/${groupId}`, { method: "DELETE" }).then(() =>
            dispatch({ type: "groupDeleted", groupId }),
          ),
        ),
      ]);
      const archiveNew = await Promise.all(
        result.importedBotIds.map((botId) =>
          api(`/api/bots/${botId}`, {
            method: "PATCH",
            body: JSON.stringify({ hidden: true, chiefOfStaff: false }),
          }),
        ),
      );
      for (const response of archiveNew) dispatch({ type: "botPatched", bot: response.bot });

      const previousChiefs = result.archived.filter((bot) => bot.chiefOfStaff);
      const restoreOthers = await Promise.all(
        result.archived
          .filter((bot) => !bot.chiefOfStaff)
          .map((bot) =>
            api(`/api/bots/${bot.id}`, {
              method: "PATCH",
              body: JSON.stringify({ hidden: false }),
            }),
          ),
      );
      for (const response of restoreOthers) dispatch({ type: "botPatched", bot: response.bot });
      const restoredChiefs = await Promise.all(
        previousChiefs.map((previousChief) =>
          api(`/api/bots/${previousChief.id}`, {
            method: "PATCH",
            body: JSON.stringify({ hidden: false, chiefOfStaff: true }),
          }),
        ),
      );
      for (const response of restoredChiefs) dispatch({ type: "botPatched", bot: response.bot });
      const first = result.archived[0];
      if (first) dispatch({ type: "select", id: first.id });
      setTeamFeedback({ error: false, text: t("chrome.teamRestored") });
    } catch (cause) {
      setTeamFeedback({ error: true, text: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const macInset = capabilities.windowChrome === "mac-inset";
  // SAFETY: Electron's documented -webkit-app-region CSS property is not in
  // React's CSSProperties type, but the renderer accepts it as an inline style.
  const windowDragStyle = macInset
    ? ({ WebkitAppRegion: "drag" } as React.CSSProperties)
    : undefined;
  // SAFETY: Same Electron-only CSS property as windowDragStyle; interactive
  // buttons must explicitly opt out of the draggable title-bar region.
  const windowNoDragStyle = macInset
    ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
    : undefined;

  const q = query.trim().toLowerCase();
  const archivedBots = state.bots.filter((bot) => bot.hidden);
  // A preview match reads each chat's newest line, so only an open search listens for them.
  const previewMatches = useStoreSelect((store) => q ? store.bots.filter((bot) => preview(bot, showToolCallsEnabled(store.config)).toLowerCase().includes(q)).map((bot) => bot.id) : NO_IDS, sameIds);

  // Message search rides the same box as the name filter: names match
  // instantly from local state; transcript hits are the SearchResults
  // section below the list (debounced, lands on the message).

  type SidebarItem = {
    key: string;
    kind: SidebarItemKind;
    id: string;
    name: string;
    sectionId: string;
    sectionName: string;
    bot?: ListedBot;
    group?: ListedGroup;
  };
  type SidebarRows = {
    tiers: Record<SidebarPriority, SidebarItem[]>;
    bySection: Map<string, SidebarItem[]>;
    sections: string[];
    empty: boolean;
  };
  const activeBots = state.bots.filter((bot) => !bot.hidden);
  const listed = state.groups;
  const items: SidebarItem[] = joinedLast([
    ...listed.map((group) => ({
      key: sidebarItemKey("group", group.id),
      kind: "group" as const,
      id: group.id,
      name: group.name,
      sectionId: sectionIdFor(group.section),
      sectionName: group.section?.trim() ?? "",
      group,
    })),
    ...activeBots.map((bot) => ({
      key: sidebarItemKey("bot", bot.id),
      kind: "bot" as const,
      id: bot.id,
      name: bot.name,
      sectionId: sectionIdFor(bot.section),
      sectionName: bot.section?.trim() ?? "",
      bot,
    })),
  ]);
  const itemByKey = new Map(items.map((item) => [item.key, item]));
  const naturalItemsBySection: Record<string, string[]> = {};
  for (const item of items) (naturalItemsBySection[item.sectionId] ??= []).push(item.key);
  const naturalSectionIds = Object.keys(naturalItemsBySection);
  const extraSectionIds = extraSections
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && sectionIdFor(name) !== UNASSIGNED_SECTION_ID)
    .map((name) => userSectionId(name));
  const allSectionIds = [
    UNASSIGNED_SECTION_ID,
    ...extraSectionIds.filter((id) => !naturalSectionIds.includes(id)),
    ...naturalSectionIds.filter((id) => id !== UNASSIGNED_SECTION_ID),
  ];
  const currentSidebarOrder = normalizeSidebarOrder(sidebarOrder, allSectionIds, naturalItemsBySection);
  const sectionOrder = currentSidebarOrder.sectionOrder;
  const matchingBots = activeBots.filter(
    (bot) =>
      !q ||
      bot.name.toLowerCase().includes(q) ||
      (bot.title ?? "").toLowerCase().includes(q) ||
      previewMatches.includes(bot.id),
  );
  const visibleGroups = listed.filter((group) => !q || group.name.toLowerCase().includes(q));
  const matchingKeys = new Set([
    ...matchingBots.map((bot) => sidebarItemKey("bot", bot.id)),
    ...visibleGroups.map((group) => sidebarItemKey("group", group.id)),
  ]);
  const orderedKeysBySection: Record<string, string[]> = {};
  for (const id of allSectionIds) {
    const keys = orderedSidebarItems(naturalItemsBySection[id] ?? [], currentSidebarOrder.itemOrder[id] ?? []);
    orderedKeysBySection[id] = keys.filter((key) => matchingKeys.has(key));
  }
  const priorityByKey: Record<string, SidebarPriority | null> = {};
  for (const item of items) {
    priorityByKey[item.key] = sidebarPriorityFor(item.bot ?? item.group!);
  }
  const priorityPartition = partitionSidebarItemKeys(sectionOrder, orderedKeysBySection, priorityByKey, currentSidebarOrder.pinnedOrder);
  const tiers: Record<SidebarPriority, SidebarItem[]> = {
    chief: priorityPartition.chief.map((key) => itemByKey.get(key)).filter((item): item is SidebarItem => Boolean(item)),
    pinned: priorityPartition.pinned.map((key) => itemByKey.get(key)).filter((item): item is SidebarItem => Boolean(item)),
  };
  const bySection = new Map<string, SidebarItem[]>();
  for (const id of allSectionIds) {
    bySection.set(
      id,
      (priorityPartition.regular[id] ?? [])
        .map((key) => itemByKey.get(key))
        .filter((item): item is SidebarItem => Boolean(item)),
    );
  }
  const draggingItem = drag ? itemByKey.get(drag.from) : undefined;
  const draggingPriority = draggingItem && priorityByKey[draggingItem.key];
  const showEmptyDropTarget = q.length === 0 && draggingItem && draggingPriority !== "chief";
  const sections = sectionOrder.filter((id) =>
    (bySection.get(id)?.length ?? 0) > 0 ||
    (showEmptyDropTarget && (id === UNASSIGNED_SECTION_ID || id === draggingItem.sectionId)) ||
    (q.length === 0 && extraSectionIds.includes(id)),
  );
  // Only a folded section changes which rows it shows when the selection changes.
  const foldedPick = useStoreSelect((store) => !q && collapsedSections.size ? store.selectedId : "");
  const layout = { tiers, bySection, sections, empty: !matchingKeys.size };
  const dragPhase = drag?.away || drag?.over || itemSectionDropTarget || sectionDropTarget ? "over" : drag || draggingSectionId ? "start" : null;
  const list = useSidebarLayout(asideRef, held, layout, q, density, collapsedSections, sidebarOrder, dragPhase);
  const { tiers: priorityItemsByTier, bySection: orderedItemsBySection, sections: sectionIds, empty } = list.layout;
  const sectionsReorderable = density !== "icons" && q.length === 0 && sectionIds.length > 1;
  const rowsReorderable = q.length === 0;
  const loneUnassigned = sectionIds.length === 1
    && priorityItemsByTier.chief.length === 0 && priorityItemsByTier.pinned.length === 0;
  // Search must show every match. The icon rail has no headers but honors the same collapse.
  const sectionsCollapsible = q.length === 0;
  const sectionCollapsed = (id: string) => !(id === UNASSIGNED_SECTION_ID && loneUnassigned)
    && sectionsCollapsible && collapsedSections.has(id);
  // The rail shows every chat except those inside a collapsed section, and a
  // visible icon glows for itself: the expand button stands in only for those
  // section-hidden chats, so one arrival glows exactly one place.
  const collapsedArrival = useArrivalGlow(
    !sidebarCollapsed
      ? []
      : sectionIds.flatMap((id) =>
          sectionCollapsed(id)
            ? (orderedItemsBySection.get(id) ?? [])
                .filter((item) => item.id !== foldedPick)
                .map((item) => item.id)
            : [],
        ),
    { enabled: sidebarCollapsed, asking: Boolean(collapsedAsking) },
  );
  const toggleSection = (id: string) => {
    const next = collapsedSections.has(id)
      ? [...collapsedSections].filter((candidate) => candidate !== id)
      : [...collapsedSections, id];
    const known = next.filter((candidate) => allSectionIds.includes(candidate));
    list.keepHeight();
    setCollapsedSections(new Set(known));
    saveCollapsedSections(known);
  };
  const currentItemOrder = () =>
    normalizeSidebarOrder(sidebarOrderRef.current, allSectionIds, naturalItemsBySection).itemOrder;
  const commitSidebarOrder = (
    candidate: SidebarOrder,
    presentItems: Readonly<Record<string, readonly string[]>> = naturalItemsBySection,
    presentSections: readonly string[] = allSectionIds,
    pin?: SidebarItem,
  ) => {
    const next = normalizeSidebarOrder(candidate, presentSections, presentItems);
    if (sameSidebarOrder(next, sidebarOrderRef.current)) return;
    saveOrder(next, pin);
  };
  const createSection = (rawName: string) => {
    const name = rawName.trim();
    if (!name || sectionIdFor(name) === UNASSIGNED_SECTION_ID) return;
    const id = userSectionId(name);
    if (!allSectionIds.includes(id)) {
      const pending = [name, ...pendingSections].slice(0, CREATED_SECTION_LIMIT);
      setPendingSections(pending);
      saveExtraSections(pending);
    }
    const present = [...new Set([...allSectionIds, id])];
    commitSidebarOrder(
      { ...sidebarOrderRef.current, sectionOrder: [id, ...currentSidebarOrder.sectionOrder.filter((candidate) => candidate !== id)] },
      naturalItemsBySection,
      present,
    );
    setNewSectionOpen(false);
    setNewSectionName("");
    setPlusOpen(false);
  };
  const sectionLabel = (id: string) => id === UNASSIGNED_SECTION_ID ? t("chrome.unassigned") : userSectionName(id) ?? id;
  const commitSectionOrder = (visibleOrder: string[]) => {
    if (!sectionsReorderable) return;
    commitSidebarOrder({ ...sidebarOrderRef.current, sectionOrder: visibleOrder });
  };
  const announceSectionPosition = (id: string, visibleOrder: string[]) => {
    const position = visibleOrder.indexOf(id);
    if (position < 0) return;
    const name = userSectionName(id) ?? id;
    setReorderAnnouncement(`${name} moved to position ${position + 1} of ${visibleOrder.length}`);
  };
  const moveSidebarSection = (id: string, direction: -1 | 1) => {
    const next = moveSection(sectionIds, id, direction);
    if (sameSectionOrder(next, sectionIds)) return;
    commitSectionOrder(next);
    announceSectionPosition(id, next);
  };
  const resetSectionDrag = () => {
    sectionDragRef.current = { from: null, over: null };
    setDraggingSectionId(null);
    setSectionDropTarget(null);
  };
  const resetRowDrag = () => {
    setDrag(null);
    setItemSectionDropTarget(null);
  };
  const clearDropLine = () => {
    setItemSectionDropTarget(null);
    setDrag((current) => current?.over ? { ...current, over: null } : current);
  };
  const sectionAim = (id: string, clientY: number, rect: DOMRect) => {
    if (!sectionsReorderable || !sectionDragRef.current.from || sectionDragRef.current.from === id) return null;
    const place: SectionDropPlace = clientY < rect.top + rect.height / 2 ? "before" : "after";
    return { id, place };
  };
  const aimSection = (id: string, clientY: number, rect: DOMRect) => {
    const next = sectionAim(id, clientY, rect);
    if (!next) return false;
    sectionDragRef.current.over = next;
    setSectionDropTarget(next);
    return true;
  };
  const updateSectionDropTarget = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    if (!aimSection(id, event.clientY, event.currentTarget.getBoundingClientRect())) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  };
  const dropSection = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    placeSectionFrom(
      event.dataTransfer.getData("application/x-openmausbot-sidebar-section") ||
      event.dataTransfer.getData("text/plain") ||
      sectionDragRef.current.from,
    );
  };
  const placeSectionFrom = (from: string | null) => {
    const over = sectionDragRef.current.over;
    if (from && over) {
      const next = placeSection(sectionIds, from, over.id, over.place);
      if (!sameSectionOrder(next, sectionIds)) {
        commitSectionOrder(next);
        announceSectionPosition(from, next);
      }
    }
    resetSectionDrag();
  };
  const itemDropOrder = (toKey: string) => {
    if (!rowsReorderable || !draggingItem) return null;
    const to = itemByKey.get(toKey);
    if (!to || to === draggingItem) return null;
    const drop = sidebarRowDrop(currentItemOrder(), draggingItem, to, priorityByKey, priorityPartition.pinned);
    return drop && { from: draggingItem, ...drop };
  };
  // A row moved to a section gives up its place among the pins.
  const pinnedOrderWithout = (key: string) => sidebarOrderRef.current.pinnedOrder?.filter((candidate) => candidate !== key);
  const assignSection = (kind: SidebarItemKind, id: string, section: string) => {
    const key = sidebarItemKey(kind, id);
    list.clear();
    if (!moveToSection(kind, id, section) || !sidebarOrderRef.current.pinnedOrder?.includes(key)) return;
    commitSidebarOrder(
      { ...sidebarOrderRef.current, pinnedOrder: pinnedOrderWithout(key) },
      naturalItemsBySection,
      allSectionIds,
      priorityByKey[key] === "pinned" ? itemByKey.get(key) : undefined,
    );
  };
  const applyItemDrop = (drop: { from: SidebarItem; itemOrder: SidebarItemOrder; pinnedOrder?: string[]; targetSectionId?: string } | null) => {
    resetRowDrag();
    if (!drop) return;
    const { from, itemOrder, targetSectionId } = drop;
    const pinnedOrder = targetSectionId ? pinnedOrderWithout(from.key) : drop.pinnedOrder ?? sidebarOrderRef.current.pinnedOrder;
    if (targetSectionId) {
      if (!moveToSection(from.kind, from.id, userSectionName(targetSectionId) ?? "")) return;
      setReorderAnnouncement(`${from.name} moved to ${sectionLabel(targetSectionId)}`);
    }
    const pin = targetSectionId && priorityByKey[from.key] === "pinned" ? from : undefined;
    commitSidebarOrder({ ...sidebarOrderRef.current, itemOrder, pinnedOrder }, itemOrder, allSectionIds, pin);
    if (pin?.kind === "bot") void flushBotPatches(pin.id);
  };
  const canDropItemInSection = (id: string) => {
    return rowsReorderable && draggingItem && sectionIds.includes(id)
      && canMoveToSection(priorityByKey[draggingItem.key], draggingItem.sectionId, id);
  };
  const aimItemSection = (id: string) => {
    if (!drag || !canDropItemInSection(id)) return false;
    if (itemSectionDropTarget !== id) setItemSectionDropTarget(id);
    if (drag.over !== null) setDrag((current) => (current ? { ...current, over: null } : null));
    return true;
  };
  const updateItemSectionDropTarget = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    if (!aimItemSection(id)) return false;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    return true;
  };
  const dropItemInSection = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    event.preventDefault();
    dropItemInSectionId(id);
  };
  const dropItemInSectionId = (id: string) => {
    const from = draggingItem;
    if (!from || !canDropItemInSection(id)) return resetRowDrag();
    const itemOrder = moveSidebarItem(currentItemOrder(), from.sectionId, id, from.key, undefined, "end");
    applyItemDrop({ from, itemOrder, targetSectionId: id });
  };
  const isSidebarRowEvent = (event: React.DragEvent<HTMLDivElement>) => {
    const target = event.target;
    return target instanceof Element && Boolean(target.closest("[data-sidebar-row]"));
  };
  const sectionDragOver = (event: React.DragEvent<HTMLDivElement>, id: string, _name: string) => {
    if (drag) {
      if (!isSidebarRowEvent(event)) updateItemSectionDropTarget(event, id);
      return;
    }
    updateSectionDropTarget(event, id);
  };
  const sectionDrop = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    if (event.defaultPrevented) return;
    if (drag) {
      if (!isSidebarRowEvent(event)) dropItemInSection(event, id);
      return;
    }
    dropSection(event);
  };
  const moveItemByKeyboard = (key: string, direction: -1 | 1) => {
    if (!rowsReorderable) return;
    const item = itemByKey.get(key);
    if (!item) return;
    const itemOrder = currentItemOrder();
    const priority = priorityByKey[item.key];
    if (priority === "pinned") {
      const { pinned } = priorityPartition;
      const target = itemByKey.get(pinned[pinned.indexOf(key) + direction] ?? "");
      const drop = target && sidebarRowDrop(itemOrder, item, target, priorityByKey, pinned);
      if (drop) applyItemDrop({ from: item, ...drop });
      return;
    }
    const keys = (itemOrder[item.sectionId] ?? []).filter((candidateKey) =>
      (priorityByKey[candidateKey] ?? null) === (priority ?? null),
    );
    const index = keys.indexOf(key);
    if (index < 0) return;
    if ((direction < 0 && index > 0) || (direction > 0 && index < keys.length - 1)) {
      const targetKey = keys[index + direction]!;
      const place = direction < 0 ? "before" : "after";
      applyItemDrop({
        from: item,
        itemOrder: priority
          ? moveSidebarItemWithinTier(itemOrder, item.sectionId, key, targetKey, keys, place)
          : moveSidebarItem(itemOrder, item.sectionId, item.sectionId, key, targetKey, place),
      });
      return;
    }
    if (priority) return;
    const sectionIndex = sectionIds.indexOf(item.sectionId);
    const targetSectionId = sectionIds[sectionIndex + direction];
    if (!targetSectionId) return;
    const targetKeys = itemOrder[targetSectionId] ?? [];
    const targetKey = direction > 0 ? targetKeys[0] : undefined;
    applyItemDrop({
      from: item,
      itemOrder: moveSidebarItem(itemOrder, item.sectionId, targetSectionId, key, targetKey, direction > 0 ? "before" : "end"),
      targetSectionId,
    });
  };
  const rowDrag = (item: SidebarItem): SidebarRowDrag => {
    const order = drag?.over === item.key ? itemDropOrder(item.key) : null;
    return {
      edge: order?.edge ?? null,
      onStart: () => {
        setItemSectionDropTarget(null);
        setDrag({ kind: item.kind, from: item.key, over: null });
      },
      onOver: () => {
        if (!drag) return false;
        const over = itemDropOrder(item.key) ? item.key : null;
        if (over) setItemSectionDropTarget(null);
        if (drag.over !== over) setDrag((current) => (current ? { ...current, over } : null));
        return over !== null;
      },
      onLeave: () => setDrag((current) => (current?.over === item.key ? { ...current, over: null } : current)),
      onDrop: () => applyItemDrop(itemDropOrder(item.key)),
      onEnd: resetRowDrag,
      onMove: (direction) => moveItemByKeyboard(item.key, direction),
    };
  };
  const rowAt = (target: Element | null) => {
    const row = target?.closest("[data-sidebar-row]");
    const kind = row?.getAttribute("data-sidebar-row-kind");
    const id = row?.getAttribute("data-sidebar-row-id");
    return kind === "bot" || kind === "group" ? itemByKey.get(sidebarItemKey(kind, id ?? "")) : undefined;
  };
  const sectionAt = (target: Element | null) =>
    target?.closest("[data-sidebar-item-drop-zone]")?.getAttribute("data-sidebar-item-drop-zone") ?? null;
  const dropRowAt = (target: Element | null) => {
    const item = rowAt(target);
    const id = sectionAt(target);
    if (item) rowDrag(item).onDrop();
    else if (id) dropItemInSectionId(id);
    else resetRowDrag();
  };
  const aimTouchSection = (target: Element | null, y: number): [HTMLElement, TouchDropMark] | null => {
    const section = target?.closest<HTMLElement>("[data-sidebar-item-drop-zone]");
    const id = section?.getAttribute("data-sidebar-item-drop-zone");
    const over = section && id ? sectionAim(id, y, section.getBoundingClientRect()) : null;
    sectionDragRef.current.over = over;
    return over ? [section!, over.place === "before" ? "top" : "bottom"] : null;
  };
  // over() runs every frame; the order is fixed until drop, so recompute only on a new row
  const touchEdgeRef = useRef<{ key: string; edge: TouchDropMark | undefined } | null>(null);
  const touchListRef = useTouchDrag("[data-sidebar-row], [data-sidebar-section-handle]", "[data-sidebar-row], [data-sidebar-item-drop-zone]", {
    holdMenu: {
      open: (pressed, x, y) => {
        const item = rowAt(pressed);
        if (!item) return false;
        if (item.kind === "bot") setMenu({ botId: item.id, x, y });
        else setRoomMenu({ groupId: item.id, x, y });
        return true;
      },
      close: () => {
        setMenu(null);
        setRoomMenu(null);
      },
    },
    lift: (pressed) => {
      touchEdgeRef.current = null;
      const item = rowAt(pressed);
      if (item) {
        if (!rowsReorderable) return null;
        rowDrag(item).onStart();
        return pressed;
      }
      const id = sectionAt(pressed);
      if (!id || !sectionsReorderable) return null;
      sectionDragRef.current = { from: id, over: null };
      setDraggingSectionId(id);
      return pressed.closest<HTMLElement>("[data-sidebar-section-header]");
    },
    over: (target, y) => {
      if (!drag) return aimTouchSection(target, y);
      const item = rowAt(target);
      if (item) {
        if (touchEdgeRef.current?.key !== item.key) touchEdgeRef.current = { key: item.key, edge: itemDropOrder(item.key)?.edge };
        const edge = touchEdgeRef.current.edge;
        return edge ? [target!.closest<HTMLElement>("[data-sidebar-row]")!, edge] : null;
      }
      const section = target?.closest<HTMLElement>("[data-sidebar-item-drop-zone]");
      return section && canDropItemInSection(section.getAttribute("data-sidebar-item-drop-zone")!) ? [section, "into"] : null;
    },
    drop: (target, y) => {
      if (drag) return dropRowAt(target);
      if (aimTouchSection(target, y)) placeSectionFrom(sectionDragRef.current.from);
      else resetSectionDrag();
    },
    cancel: () => {
      resetRowDrag();
      resetSectionDrag();
    },
  });
  const listRef = useSidebarDragScroll(touchListRef, rowsReorderable && draggingItem?.kind === "bot", (target) => {
    const item = rowAt(target);
    if (item && rowDrag(item).onOver()) return;
    const id = sectionAt(target);
    if (item || !id || !aimItemSection(id)) clearDropLine();
  }, dropRowAt);
  const pendingTeamUndo = toast.value?.undo;
  const pendingRestore = toast.value?.restoreBotId;
  // Rows render in sidebar order, so this count is the Ctrl+number App's handler reads off the same rows.
  let botNumber = 0;
  // A bot row is memo'd: it keeps one drag handle until its drop edge changes, and the handle asks the newest render.
  const rowLatest = useRef({ rowDrag, itemByKey, open, onClose, onTerminalAttention });
  rowLatest.current = { rowDrag, itemByKey, open, onClose, onTerminalAttention };
  const rowHandles = useRef(new Map<string, SidebarRowDrag>());
  const heldRowDrag = (item: SidebarItem): SidebarRowDrag => {
    const { edge } = rowDrag(item);
    const held = rowHandles.current.get(item.key);
    if (held?.edge === edge) return held;
    const now = () => rowLatest.current.rowDrag(rowLatest.current.itemByKey.get(item.key) ?? item);
    const next: SidebarRowDrag = {
      edge,
      onStart: () => now().onStart(),
      onOver: () => now().onOver(),
      onLeave: () => now().onLeave(),
      onDrop: () => now().onDrop(),
      onEnd: () => now().onEnd(),
      onMove: (direction) => now().onMove?.(direction),
    };
    rowHandles.current.set(item.key, next);
    return next;
  };
  const reselect = useCallback(() => {
    if (rowLatest.current.open || asideRef.current?.matches('[data-phone-menu][aria-expanded="true"] ~ aside')) rowLatest.current.onClose();
  }, []);
  const openAttention = useCallback((attention: TerminalAttention) => rowLatest.current.onTerminalAttention?.(attention), []);
  const renderItem = (item: SidebarItem) => !itemByKey.has(item.key) ? (
    <div key={item.key} aria-hidden style={{ height: list.heights?.get(item.id) }} />
  ) : item.kind === "group" ? (
    <SidebarGroupListItem
      key={item.key}
      id={item.id}
      joinedGroup={rooms.find((room) => room.id === item.id)}
      density={density}
      onMenu={setRoomMenu}
      drag={rowsReorderable ? heldRowDrag(item) : undefined}
      onReselect={reselect}
    />
  ) : (
    <SidebarBotListItem
      key={item.key}
      id={item.id}
      density={density}
      onMenu={setMenu}
      drag={rowsReorderable ? heldRowDrag(item) : undefined}
      onTerminalAttention={onTerminalAttention ? openAttention : undefined}
      onReselect={reselect}
      hotkey={!phone && ++botNumber <= 9 ? botNumber : undefined}
    />
  );

  const sidebarToggle = (!phone || showPhoneDrawerCollapse()) && (
    <button
      type="button"
      onClick={toggleCollapsed}
      aria-label={
        density === "icons"
          ? collapsedQuestion
            ? t("ask.expandSidebar")
            : collapsedRoutine
              ? t("routine.expandSidebar")
              : collapsedUnreadBadge != null
                ? t("chrome.expandSidebarUnread", { count: collapsedUnreadBadge })
                : t("chrome.expandSidebar")
          : t("chrome.collapseSidebar")
      }
      data-sidebar-needs-you={collapsedAsking || undefined}
      data-arrival-glow={collapsedArrival.playing || undefined}
      onAnimationEnd={collapsedArrival.onAnimationEnd}
      className={cn(
        "relative flex size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink md:shrink-0",
        collapsedAsking && "needs-you-glow",
        collapsedArrival.playing && "arrival-glow",
      )}
      title={density === "icons" ? t("chrome.expandSidebar") : t("chrome.collapseSidebar")}
    >
      {density === "icons"
        ? sidebarOnRight ? <PanelRightOpen size={20} /> : <PanelLeftOpen size={20} />
        : sidebarOnRight ? <PanelRightClose size={20} /> : <PanelLeftClose size={20} />}
      {sidebarCollapsed && collapsedUnreadBadge != null && (
        <span
          ref={collapsedBadgeRef}
          data-sidebar-collapsed-unread
          aria-hidden="true"
          className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold leading-none text-accent-ink"
        >
          {collapsedUnreadBadge}
        </span>
      )}
    </button>
  );

  return (
    <aside
      ref={asideRef}
      {...list.events}
      aria-label={t("chrome.navAria")}
      data-phone-drawer
      className={cn(
        "relative flex h-full min-w-0 shrink-0 flex-col border-r border-hairline/40 bg-panel",
        // Below md only: the sidebar leaves the flow and slides in over the chat.
        // Scoped with max-md: rather than cancelled with md: on purpose — Tailwind
        // v4 emits the native `translate` property, and any value other than
        // `none` turns this element into a containing block for its `fixed`
        // descendants. Cancelling it with an `md:` prefix still emits a value, which
        // silently reparents the wizard overlay and the "+" menu backdrop on
        // desktop.
        "max-md:absolute max-md:inset-y-0 max-md:z-40",
        sidebarOnRight ? "max-md:right-0" : "max-md:left-0",
        "max-md:peer-aria-expanded:translate-x-0 max-md:will-change-transform max-md:transition-transform max-md:duration-(--motion-large) max-md:ease-entrance motion-reduce:transition-none",
        open
          ? "max-md:translate-x-0"
          : sidebarOnRight ? "max-md:translate-x-full" : "max-md:-translate-x-full",
        sidebarOnRight && "max-md:border-l max-md:border-r-0",
        sidebarOnRight && "md:order-last md:border-l md:border-r-0",
      )}
      style={{ width: sidebarDisplayWidth }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("chrome.resizeSidebar")}
        tabIndex={0}
        aria-valuenow={sidebarDisplayWidth}
        aria-valuemin={SIDEBAR_COLLAPSED_WIDTH}
        aria-valuemax={SIDEBAR_MAX_WIDTH}
        aria-valuetext={t("chrome.sidebarWidthPixels", { width: sidebarDisplayWidth })}
        data-sidebar-resize
        onPointerDown={onSidebarResizeStart}
        onPointerMove={onSidebarResizeMove}
        onPointerUp={onSidebarResizeEnd}
        onPointerCancel={onSidebarResizeCancel}
        onLostPointerCapture={() => onSidebarResizeEnd()}
        onKeyDown={onSidebarResizeKeyDown}
        className={cn(
          "absolute inset-y-0 z-10 hidden w-1.5 cursor-col-resize touch-none hover:bg-accent/40 focus-visible:bg-accent/60",
          !folded && "md:block",
          sidebarOnRight ? "left-0" : "right-0",
        )}
      />
      <div
        ref={sidebarGhostRef}
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 left-full z-30 origin-left bg-panel",
          sidebarOnRight && "md:left-auto md:right-full md:origin-right",
        )}
      />
      {/* macOS owns inset traffic lights; Linux/Windows use native chrome. */}
      <div
        className={cn("flex items-center pt-3.5 pb-1", density === "icons" ? "flex-col gap-1 px-2" : phone ? "justify-between px-4" : "justify-start px-2")}
        style={windowDragStyle}
      >
        {macInset ? (
          <div className={density === "icons" ? "h-5 w-full" : "w-14"} />
        ) : isPhone() && !window.ogb ? (
          <div className={cn("flex min-w-0 items-center", density === "icons" ? "w-full flex-col justify-center gap-1" : "flex-1 gap-1")}>
            <DeviceSwitcher labeled iconOnly={density === "icons"} drawerOpen={open} />
            <BoardButton onOpen={onClose} />
          </div>
        ) : phone ? (
          density === "icons" ? <div /> : <BrandMark />
        ) : null}
        <div
          className={cn("relative flex items-center md:min-w-0", density === "icons" ? "flex-col gap-1" : "gap-1")}
          style={windowNoDragStyle}
        >
          {!phone && sidebarToggle}
          {!phone && !macInset && density !== "icons" && <BrandMark omitEmpty />}
          {density !== "icons" && <DeviceSwitcher />}
          {!(isPhone() && !window.ogb) && <BoardButton />}
          {phone && sidebarToggle}

          <button
            ref={importReturnRef}
            data-one-press=""
            onClick={() => setPlusOpen((o) => !o)}
            aria-label={t("chrome.newOrShare")}
            className="flex size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
            title={t("chrome.newOrShare")}
          >
            <Plus size={20} strokeWidth={2} />
          </button>
          <Presence open={plusOpen}>
            {(closing) => (
              <>
                {!closing && <div className="fixed inset-0 z-30" onMouseDown={() => setPlusOpen(false)} />}
                <div data-new-menu data-one-press="" data-closing={closing || undefined} inert={closing} className={cn(
                  "animate-pop-in absolute top-full z-40 mt-1 w-52 overflow-hidden rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60",
                  (density === "icons" ? !sidebarOnRight : !phone) ? "left-0" : "right-0",
                )}>
                  <button
                    onClick={() => {
                      setPlusOpen(false);
                      dispatch({ type: "newBot" });
                    }}
                    className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
                  >
                    <BotIcon size={16} className="text-ink-secondary" />
                    {t("chrome.newBot")}
                  </button>
                  <button
                    onClick={() => {
                      setPlusOpen(false);
                      setWizard(true);
                    }}
                    className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
                  >
                    <Users size={16} className="text-ink-secondary" />
                    {t("chrome.newChannel")}
                  </button>
                  {newSectionOpen ? (
                    <form
                      className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
                      onSubmit={(e) => {
                        e.preventDefault();
                        createSection(newSectionName);
                      }}
                    >
                      <FolderPlus size={16} className="text-ink-secondary" />
                      {/* One label line tall; phones draw a 16 px field at 14 px, since iOS zooms into anything smaller. */}
                      <span className="h-[1lh] min-w-0 flex-1">
                        <input
                          ref={newSectionRef}
                          autoFocus
                          maxLength={60}
                          value={newSectionName}
                          onChange={(e) => setNewSectionName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.stopPropagation();
                              setNewSectionOpen(false);
                              setNewSectionName("");
                            }
                          }}
                          placeholder={t("chrome.newContextName")}
                          aria-label={t("chrome.newContextName")}
                          className="block size-full text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none max-md:w-[calc(100%/0.875)] max-md:origin-left max-md:scale-[0.875] max-md:text-[16px]"
                        />
                      </span>
                      <button
                        type="submit"
                        disabled={!newSectionName.trim()}
                        className={cn(
                          "h-5 shrink-0 rounded-lg px-2 text-[12px] font-medium",
                          newSectionName.trim() ? "bg-accent text-panel" : "bg-raised/70 text-ink-secondary",
                        )}
                      >
                        {t("chrome.add")}
                      </button>
                    </form>
                  ) : (
                    <button
                      onClick={() => setNewSectionOpen(true)}
                      className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
                    >
                      <FolderPlus size={16} className="text-ink-secondary" />
                      {t("chrome.newSection")}
                    </button>
                  )}
                  <TeamRoomMenuItems onPick={() => setPlusOpen(false)} />
                  {showNewMenuExport() && <button
                    onClick={() => {
                      setPlusOpen(false);
                      void exportAllBots();
                    }}
                    disabled={exportingTeam}
                    className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
                  >
                    {exportingTeam ? <Loader2 size={16} className="animate-spin text-ink-secondary" /> : <ArrowDownToLine size={16} className="text-ink-secondary" />}
                    {exportingTeam ? t("chrome.exporting") : t("chrome.exportAllBots")}
                  </button>}

                  {archivedBots.length > 0 && (
                    <button
                      onClick={() => {
                        setPlusOpen(false);
                        setArchivedBotsOpen(true);
                      }}
                      className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
                    >
                      <Archive size={16} className="text-ink-secondary" />
                      <span className="flex-1">{t("chrome.archivedBots")}</span>
                      <span className="text-[11.5px] text-ink-secondary">{archivedBots.length}</span>
                    </button>
                  )}
                  {trashBots.length > 0 && (
                    <button
                      onClick={() => {
                        setPlusOpen(false);
                        setTrashOpen(true);
                      }}
                      className={cn("flex w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink", MENU_ITEM_HOVER)}
                    >
                      <Trash2 size={16} className="shrink-0 text-ink-secondary" />
                      <span className="flex-1 whitespace-nowrap">{t("chrome.recentlyDeleted")}</span>
                      <span className="text-[11.5px] text-ink-secondary">{trashBots.length}</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </Presence>
        </div>
      </div>

      {/* Search */}
      {density === "icons" ? (
        <div className="flex justify-center px-1 pt-2 pb-2">
          <button
            type="button"
            onClick={() => {
              if (folded) onUnfold?.();
              const next = { width: sidebarWidthRef.current, collapsed: false };
              applySidebarLayout(next);
              persistSidebarLayout(next);
              focusSearchAfterExpand.current = true;
            }}
            aria-label={t("chrome.searchBotsAria")}
            title={t("chrome.search")}
            data-tip-key={phone ? undefined : shortcutLabel("palette")}
            className="flex size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <Search size={16} />
          </button>
        </div>
      ) : (
        <div className="px-3 pt-2 pb-3">
          <div data-sidebar-search className="relative flex items-center gap-2 rounded-lg bg-raised/70 px-3 py-2">
            <Search size={16} className="text-ink-secondary" />
            <input
              ref={searchInputRef}
              value={query}
              onCompositionStart={() => { composingSearch.current = true; }}
              onCompositionEnd={() => { composingSearch.current = false; }}
              onChange={(e) => setQuery(e.target.value)}
              onFocus={() => trackScreen("sidebar-search")}
              onKeyDown={(e) => {
                if (e.key !== "Escape" || !query) return;
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }}
              placeholder={t("chrome.search")}
              aria-label={t("chrome.searchBotsAria")}
              className="w-full bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
            />
            {/* Laid over the input: it takes no room, and a click on it lands in the box. */}
            {!phone && !query && <span aria-hidden="true" data-sidebar-search-keys className="pointer-events-none absolute inset-y-0 right-3 my-auto flex h-fit gap-1">{shortcutKeys("palette").map((key) => <kbd key={key} className={KEY_CHIP}>{key}</kbd>)}</span>}
          </div>
        </div>
      )}

      {/* Bot list */}
      <TodayProvider><div ref={listRef} data-sidebar-list onDragOver={(event) => {
        if (drag && !drag.away && !isSidebarRowEvent(event)) setDrag((current) => current && { ...current, away: true });
        if (drag && !event.defaultPrevented) clearDropLine();
      }} onDragLeave={(event) => {
        if (drag && !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) clearDropLine();
      }} className={cn("min-w-0 flex-1 overflow-x-hidden overflow-y-auto", density === "icons" ? "px-0" : "px-2")}>
        <div className="flex flex-col gap-0.5" onDropCapture={(event) => {
          if (!drag || !(event.dataTransfer.types?.includes("Files") || event.dataTransfer.files?.length)) return;
          event.preventDefault();
          event.stopPropagation();
          resetRowDrag();
        }}>
          {empty && q && q.length < MIN_QUERY && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">{t("palette.noMatch", { query })}</div>
          )}
          {(["chief", "pinned"] as const).map((tier) => {
            const priorityItems = priorityItemsByTier[tier];
            if (priorityItems.length === 0) return null;
            return (
              <div key={tier} data-sidebar-priority-tier={tier} className="flex flex-col gap-0.5">
                {tier === "pinned" && density !== "icons" && <SidebarPinnedHeader />}
                {priorityItems.map(renderItem)}
              </div>
            );
          })}
          {sectionIds.map((id) => {
            const name = sectionLabel(id);
            const sectionItems = orderedItemsBySection.get(id) ?? [];
            const lone = id === UNASSIGNED_SECTION_ID && loneUnassigned;
            const collapsed = sectionCollapsed(id);
            const hiddenItems = collapsed ? sectionItems.filter((item) => item.id !== foldedPick && itemByKey.has(item.key)) : [];
            const shownItems = collapsed ? sectionItems.filter((item) => item.id === foldedPick) : sectionItems;
            return (
              <div
                key={id}
                data-sidebar-section-id={id}
                data-sidebar-bot-drop-zone={id === UNASSIGNED_SECTION_ID ? "" : name}
                data-sidebar-item-drop-zone={id}
                className="flex flex-col gap-0.5"
                onDragEnter={(event) => sectionDragOver(event, id, name)}
                onDragOver={(event) => sectionDragOver(event, id, name)}
                onDrop={(event) => sectionDrop(event, id)}
              >
                {sectionDropTarget?.id === id && sectionDropTarget.place === "before" && draggingSectionId !== id && (
                  <div className="mx-2 h-0.5 rounded-full bg-accent" />
                )}
                {density !== "icons" && !lone && (
                  <FoldedSectionHeader
                    name={name}
                    reorderable={sectionsReorderable}
                    dragging={draggingSectionId === id}
                    collapsed={collapsed}
                    hiddenCount={hiddenItems.length}
                    arrivalIds={hiddenItems.map((item) => item.id)}
                    joined={joinedRooms.filter((room) => hiddenItems.some((item) => joinedRoomIdOf(item.id) === room.roomId))}
                    onToggle={sectionsCollapsible ? () => toggleSection(id) : undefined}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("application/x-openmausbot-sidebar-section", id);
                      event.dataTransfer.setData("text/plain", id);
                      sectionDragRef.current = { from: id, over: null };
                      setDraggingSectionId(id);
                    }}
                    onDragEnd={resetSectionDrag}
                    onDragOver={(event) => sectionDragOver(event, id, name)}
                    onDrop={(event) => sectionDrop(event, id)}
                    onMove={(direction) => moveSidebarSection(id, direction)}
                  />
                )}
                {shownItems.map(renderItem)}
                {itemSectionDropTarget === id && (
                  <div data-sidebar-bot-drop-marker className="mx-1 my-1 h-1 rounded-full bg-accent shadow-[0_0_8px] shadow-accent/60" />
                )}
                {sectionDropTarget?.id === id && sectionDropTarget.place === "after" && draggingSectionId !== id && (
                  <div className="mx-2 h-0.5 rounded-full bg-accent" />
                )}
              </div>
            );
          })}
          <SearchResults query={query} onLanded={() => {
            if (composingSearch.current) return;
            setQuery("");
            searchInputRef.current?.blur();
          }} onReselect={reselect} />
          <span className="sr-only" aria-live="polite">{reorderAnnouncement}</span>
        </div>
      </div></TodayProvider>

      {/* Footer */}
      <div className={cn("min-w-0 overflow-x-hidden pb-3 pt-2", density === "icons" ? "px-2" : "px-3")} data-sidebar-footer={sidebarOnRight ? "right" : open ? "open" : ""}>
        {density === "icons" && (
          <div className="flex min-h-10 items-center justify-center" data-sidebar-update>
            <UpdateButton iconOnly />
          </div>
        )}

        {showPhone && density === "icons" && (
          <SidebarPhoneButton
            density={density}
            onOpen={() => dispatch(phoneSettingsAction())}
          />
        )}
        <CallWidgetSlot narrow={density === "icons"} className="mb-2 max-md:hidden" />
        <div className={cn("flex min-w-0 items-center", density === "icons" && "justify-center")} data-sidebar-profile-row data-one-press="brief">
          <button
            onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "account" })}
            className={cn("flex min-w-0 items-center rounded-xl py-2 text-left hover:bg-raised/50", density === "icons" ? "justify-center px-2" : "flex-1 gap-3 px-3")}
            aria-label={density === "icons" ? t("settings.section.account") : undefined}
            title={density === "icons" ? t("settings.section.account") : undefined}
          >
            <InitialsAvatar initials={profileInitials(profile?.profile)} imageUrl={profile?.profile?.avatarUrl} size={28} pending={!profile} />
            {profile ? (
              <span className={cn("truncate text-[14px] text-ink", density === "icons" && "hidden")}>
                {profile.profile?.name?.trim() || profile.profile?.email?.trim() || t("chrome.you")}
              </span>
            ) : (
              <span aria-hidden="true" className={cn("h-3 w-20 animate-pulse rounded-full bg-raised motion-reduce:animate-none", density === "icons" && "hidden")} />
            )}
          </button>
          {density !== "icons" && (
            <div className="flex shrink-0 items-center" data-sidebar-update>
              <UpdateButton />
            </div>
          )}
          {showPhone && density !== "icons" && (
            <SidebarPhoneButton
              density={density}
              onOpen={() => dispatch(phoneSettingsAction())}
            />
          )}
          {density !== "icons" && <button
            onClick={() => dispatch({ type: "toggleAppSettings", open: true })}
            aria-label={t("chrome.appSettings")}
            className="flex size-10 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink"
            title={t("chrome.appSettings")}
          >
            <Settings size={18} aria-hidden="true" />
          </button>}
        </div>
      </div>

      {menuPresence.value && (
        <BotContextMenu
          menu={menuPresence.value}
          closing={menuPresence.closing}
          onClose={() => setMenu(null)}
          onReplace={list.clear}
          onMoveToSection={(botId) => menu && setSectionPicker({ botId, x: menu.x, y: menu.y })}
          onDeleteRequest={(bot) => setDeleteTarget(bot)}
        />
      )}
      {deletePresence.value && (
        <ConfirmDialog
          closing={deletePresence.closing}
          title={t("chrome.deleteBotTitle")}
          body={t(deleteReach === "every-pc" ? "chrome.deleteBotBodyAllPcs" : "chrome.deleteBotBody", { name: deletePresence.value.name })}
          confirmLabel={t("chrome.delete")}
          onConfirm={() => {
            if (deleteTarget) {
              const { id, name } = deleteTarget;
              list.clear();
              dispatch({ type: "deleteBot", botId: id, onDeleted: () => setTeamFeedback({ error: false, text: t("chrome.botTrashed", { name }), restoreBotId: id }) });
            }
            setDeleteTarget(null);
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
      {sectionPickerPresence.value && (
        <SectionPicker
          extraSections={extraSections}
          current={state.bots.find((b) => b.id === sectionPickerPresence.value?.botId)?.section}
          anchor={sectionPickerPresence.value}
          closing={sectionPickerPresence.closing}
          onClose={() => setSectionPicker(null)}
          onAssign={(section) => sectionPicker && assignSection("bot", sectionPicker.botId, section)}
        />
      )}
      {roomMenuPresence.value && (
        <RoomContextMenu
          key={roomMenuPresence.value.groupId}
          menu={roomMenuPresence.value}
          closing={roomMenuPresence.closing}
          onClose={() => setRoomMenu(null)}
          onReplace={list.clear}
          onMoveToSection={(groupId) => roomMenu && setRoomSectionPicker({ groupId, x: roomMenu.x, y: roomMenu.y })}
        />
      )}
      {roomSectionPickerPresence.value && (
        <SectionPicker
          extraSections={extraSections}
          current={state.groups.find((g) => g.id === roomSectionPickerPresence.value?.groupId)?.section}
          anchor={roomSectionPickerPresence.value}
          closing={roomSectionPickerPresence.closing}
          onClose={() => setRoomSectionPicker(null)}
          onAssign={(section) => roomSectionPicker && assignSection("group", roomSectionPicker.groupId, section)}
        />
      )}
      {wizardPresence.value && (
        <GroupWizard closing={wizardPresence.closing} onClose={() => setWizard(false)} returnFocusRef={importReturnRef} />
      )}
      <TeamRoomDialogs />
      <Presence open={archivedBotsOpen}>
        {(closing) => (
          <ArchivedBotsPanel
            closing={closing}
            onClose={() => setArchivedBotsOpen(false)}
            onRestored={(message) => setTeamFeedback({ error: false, text: message })}
          />
        )}
      </Presence>
      <Presence open={trashOpen}>
        {(closing) => (
          <RecentlyDeletedPanel
            bots={trashBots}
            closing={closing}
            onClose={() => setTrashOpen(false)}
            onChanged={refreshTrash}
            onRestored={(message) => setTeamFeedback({ error: false, text: message })}
          />
        )}
      </Presence>
      <Presence open={teamLibraryOpen}>
        {(closing) => (
          <TeamLibraryPanel
            closing={closing}
            returnFocusRef={importReturnRef}
            initialUrl={teamInstallUrl ?? undefined}
            onClose={() => {
              setTeamLibraryOpen(false);
              setTeamInstallUrl(null);
            }}
            onImported={(result) => {
              setTeamLibraryOpen(false);
              setTeamInstallUrl(null);
              setTeamFeedback(
                result.archived.length > 0
                  ? {
                      error: false,
                      text: t(result.members === 1 ? "chrome.teamLoadedOne" : "chrome.teamLoadedMany", { name: result.name, count: result.members }),
                      undo: result,
                    }
                  : {
                      error: false,
                      text: t(result.members === 1 ? "chrome.teamLoadedOne" : "chrome.teamLoadedMany", { name: result.name, count: result.members }),
                    },
              );
            }}
          />
        )}
      </Presence>
      {toast.value &&
        createPortal(
          <div
            role="status"
            data-closing={toast.closing || undefined}
            inert={toast.closing}
            className={cn(
              "animate-pop-in fixed bottom-4 left-4 z-[60] max-w-[300px] rounded-xl border bg-panel px-3.5 py-2.5 text-[13px] shadow-2xl shadow-black/50",
              toast.value.error
                ? "border-danger/30 text-danger"
                : "border-hairline/40 text-ink",
            )}
          >
            <div className="flex items-center gap-3">
              <span>{toast.value.text}</span>
              {pendingTeamUndo && (
                <button
                  onClick={() => void undoTeamLoad(pendingTeamUndo)}
                  className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
                >
                  {t("chrome.undo")}
                </button>
              )}
              {pendingRestore && (
                <button
                  onClick={() => undoTrash(pendingRestore)}
                  className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-raised"
                >
                  {t("chrome.undo")}
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}
    </aside>
  );
});
