// Group details: the group's own info (name, picture, settings and join code), in the slot and look of Bot details.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LogOut, Pencil, X } from "lucide-react";

import { request } from "@/lib/api-request";
import { cn } from "@/lib/cn";
import { DRAWER_PANEL_HEADER } from "@/lib/drawer-button";
import { useI18n } from "@/lib/i18n";
import { noteJoinedRoom, useLoadedJoinedRooms } from "@/lib/joined-rooms";
import { hapticTick } from "@/lib/phone-swipe";
import { nextRename } from "@/lib/rename";
import { BULLETIN_LIMIT, heldBulletin, holdBulletin, nextBulletin } from "@/lib/room-bulletin";
import { phoneAlerts } from "@/lib/room-alerts";
import { useRoomDetailsTarget, type RoomDetailsSection } from "@/lib/room-details";
import { hostRoomBase, isTeamRoom, joinedRoomBase, joinedSelection, roomPictureUrl, type JoinedView } from "@/lib/team-rooms";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Presence } from "@/lib/use-presence";
import { useSettingsSwipe } from "@/lib/use-settings-swipe";
import { syncWebPushRooms } from "@/lib/web-push";
import { useStoreDispatch, type Group } from "@/state/store";

import { DETAILS_BOX, DETAILS_INPUT, DETAILS_ROW, FitTextarea } from "./BotDetailsRows";
import { ConfirmDialog } from "./ConfirmDialog";
import { HostGuestLink } from "./GuestLink";
import { RenameActions } from "./RenameActions";
import { AlertsRow, AutoTranslateRow } from "./RoomAlertsRow";
import { RoomWhoAnswers } from "./RoomDetailsBots";
import { HostInviteCode, JoinedInviteCode } from "./RoomDetailsPeople";
import { RoomFolderRow, SearchChatRow, WhoAnswersRow } from "./RoomDetailsRows";
import { RoomPicture, TeamRoomPicture } from "./RoomPicture";
import { SaveStatus } from "./SaveStatus";
import { trackFeature, trackScreen } from "@/lib/usage-stats";

export function RoomDetailsPanel({ group, joinedId, closing = false }: { group?: Group; joinedId?: string; closing?: boolean }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const phone = useIsPhone();
  const panelRef = useRef<HTMLElement>(null);
  const restoreFocusOnClose = useRef(false);
  const sections = useRef<Partial<Record<RoomDetailsSection, HTMLElement | null>>>({});
  const target = useRoomDetailsTarget();
  const joined = useLoadedJoinedRooms().find((room) => room.roomId === joinedId);

  const close = () => {
    restoreFocusOnClose.current = true;
    dispatch({ type: "toggleSettings", open: false });
  };
  useSettingsSwipe(panelRef, phone && !closing, false, () => {
    hapticTick();
    if (panelRef.current) panelRef.current.style.animation = "none";
    close();
  });

  useEffect(() => {
    sections.current[target.section]?.scrollIntoView({ block: "start" });
  }, [target.nonce]);

  useEffect(() => {
    if (closing) return;
    restoreFocusOnClose.current = false;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"][aria-modal="true"], [role="menu"]')) return;
      event.preventDefault();
      restoreFocusOnClose.current = true;
      dispatch({ type: "toggleSettings", open: false });
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      if (!restoreFocusOnClose.current) return;
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active !== document.body && !panelRef.current?.contains(active)) return;
        if (previousFocus?.isConnected) previousFocus.focus();
      });
    };
  }, [closing, dispatch]);

  const section = (id: RoomDetailsSection | "leave", label: string, children: ReactNode, titled = true) => (
    <section ref={(node) => void (id !== "leave" && (sections.current[id] = node))} data-room-details-section={id} aria-label={label} className="scroll-mt-4">
      {titled && <h3 className="mb-1.5 px-1 text-[12.5px] font-medium text-ink-secondary">{label}</h3>}
      {children}
    </section>
  );

  return (
    <aside ref={panelRef} data-room-details="" data-side-panel="" data-closing={closing || undefined} inert={closing} className="max-md:animate-panel-in md:animate-panel-slide relative z-20 flex h-full w-[400px] shrink-0 flex-col border-l border-hairline/40 bg-panel [&_:is(button:not(:disabled),summary)]:cursor-pointer md:data-closing:-ml-[400px] max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:w-full">
      <div className={cn("flex h-16 items-center justify-between pl-4 pr-1.5 max-md:pr-0", DRAWER_PANEL_HEADER)}>
        <span className="text-[15px] font-semibold text-ink">{t("room.details")}</span>
        <button onClick={close} aria-label={t("room.closeDetails")} title={t("room.closeDetails")} className="flex size-7 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink max-md:size-11">
          <X size={15} />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 pb-5 pt-2">
        {group ? (
          section("room", t("room.section"), <HostRoom group={group} phone={phone} />, false)
        ) : joined && (
          <>
            {section("room", t("room.section"), (
              <>
                <JoinedRoom room={joined} />
                <div className="mt-4"><JoinedInviteCode room={joined} /></div>
              </>
            ), false)}
            {joined.status === "joined" && section("leave", t("teamRoom.leave"), <LeaveRoom roomId={joined.roomId} name={joined.state?.roomName ?? ""} />, false)}
          </>
        )}
      </div>
    </aside>
  );
}

function HostRoom({ group, phone }: { group: Group; phone: boolean }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const [name, setName] = useState<string | null>(null);
  const shownBulletin = () => heldBulletin(group.id, group.bulletin) ?? group.bulletin;
  const [bulletin, setBulletin] = useState(shownBulletin);
  const editing = useRef(false);
  const unsaved = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // an open draft outranks an incoming patch: resyncing under the cursor loses the edit
  useEffect(() => void (!editing.current && setBulletin(shownBulletin())), [group.bulletin]);
  // a close can unmount without a blur, so the last keystrokes go out here
  useEffect(() => () => saveBulletin(), []);
  const saveName = () => {
    const next = name === null ? null : nextRename(group.name, name);
    if (next) dispatch({ type: "patchGroup", groupId: group.id, patch: { name: next } });
    setName(null);
  };
  const saveBulletin = () => {
    clearTimeout(timer.current);
    const draft = unsaved.current;
    unsaved.current = null;
    if (draft === null) return;
    holdBulletin(group.id, draft);
    if (draft.length <= BULLETIN_LIMIT) dispatch({ type: "patchGroup", groupId: group.id, patch: { bulletin: draft } });
  };
  const editBulletin = (text: string) => {
    setBulletin(text);
    unsaved.current = nextBulletin(group.bulletin, text);
    if (unsaved.current === null) holdBulletin(group.id, null);
    clearTimeout(timer.current);
    if (unsaved.current !== null) timer.current = setTimeout(saveBulletin, 400);
  };
  const leaveBulletin = () => {
    editing.current = false;
    if (unsaved.current !== null) saveBulletin();
    else setBulletin(shownBulletin());
  };
  return (
    <>
      <div className="flex items-center gap-3 px-1">
        {!group.dm && <TeamRoomPicture group={group} size={48} />}
        {name === null ? (
          <>
            <span className="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{group.name}</span>
            <button type="button" onClick={() => setName(group.name)} aria-label={t("rename.aria")} title={t("rename.aria")} className="flex size-8 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink">
              <Pencil size={15} />
            </button>
          </>
        ) : (
          <>
            <input
              autoFocus
              aria-label={t("bot.name")}
              className={DETAILS_INPUT}
              value={name}
              onChange={(event) => setName(event.target.value)}
              onBlur={saveName}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") saveName();
                if (event.key === "Escape") {
                  event.preventDefault();
                  setName(null);
                }
              }}
            />
            <RenameActions onSave={saveName} onCancel={() => setName(null)} />
          </>
        )}
      </div>
      <div className={cn(DETAILS_BOX, "mt-4")}>
        <div className={DETAILS_ROW}>
          <div className="relative mb-1.5 text-[14px] font-medium text-ink">
            {t("room.bulletinTitle")}
            <SaveStatus id={group.id} />
          </div>
          <FitTextarea
            rows={1}
            aria-label={t("room.bulletinTitle")}
            className={DETAILS_INPUT}
            placeholder={t("room.instructionsHint")}
            value={bulletin}
            onFocus={() => {
              editing.current = true;
              trackScreen("room-instructions");
            }}
            onChange={(event) => editBulletin(event.target.value)}
            onBlur={leaveBulletin}
          />
          {bulletin.length > BULLETIN_LIMIT && <div className="mt-1.5 text-[12px] text-danger">{t("room.bulletinTooLong")}</div>}
        </div>
        {!group.dm && group.memberIds.length > 0 && <RoomFolderRow group={group} />}
        {!group.dm && <RoomWhoAnswers group={group} />}
        <AlertsRow chat={group.id} />
        {group.hosted && <AutoTranslateRow base={hostRoomBase(group.hosted.roomId)} />}
        {phone && !isTeamRoom(group) && <SearchChatRow />}
      </div>
      {!group.dm && <div className="mt-4"><HostInviteCode group={group} /></div>}
      {!group.dm && <div className="mt-4"><HostGuestLink group={group} /></div>}
    </>
  );
}

function JoinedRoom({ room }: { room: JoinedView }) {
  const { roomId, state, link } = room;
  const picture = roomPictureUrl(joinedRoomBase(roomId), state?.picture);
  return (
    <>
      <div className="flex items-center gap-3 px-1">
        <RoomPicture src={picture} size={48} retry={link} />
        <span className="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{state?.roomName}</span>
      </div>
      {room.status === "joined" && (
        <div className={cn(DETAILS_BOX, "mt-4")}>
          <WhoAnswersRow group={{ defaultResponder: state?.answers ?? { kind: "mentions" } }} bots={state?.bots ?? []} />
          <AlertsRow chat={joinedSelection(roomId)} />
          <AutoTranslateRow base={joinedRoomBase(roomId)} />
        </div>
      )}
    </>
  );
}

function LeaveRoom({ roomId, name }: { roomId: string; name: string }) {
  const { t } = useI18n();
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const leave = async () => {
    if (busy) return;
    trackFeature("room.leave");
    setBusy(true);
    setFailed(false);
    try {
      const { room } = await request(`${joinedRoomBase(roomId)}/leave`, { method: "POST" });
      noteJoinedRoom(room);
      if (phoneAlerts().wishes.includes(joinedSelection(roomId))) void syncWebPushRooms(joinedSelection(roomId)).catch(() => {});
      setLeaving(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className={DETAILS_BOX}>
        <button type="button" onClick={() => { setFailed(false); setLeaving(true); }} className={cn(DETAILS_ROW, "flex w-full items-center gap-2 text-left text-[14px] text-danger hover:bg-danger/5")}>
          <LogOut size={16} />
          {t("teamRoom.leave")}
        </button>
      </div>
      <Presence open={leaving}>
        {(closing) => (
          <ConfirmDialog
            closing={closing}
            title={t("teamRoom.leaveTitle", { name })}
            body={t("teamRoom.leaveBody")}
            confirmLabel={t("teamRoom.leave")}
            confirmDisabled={busy}
            onCancel={() => setLeaving(false)}
            onConfirm={() => void leave()}
          >
            {failed && <div role="alert" className="mt-2 text-[12.5px] text-danger">{t("errors.request")}</div>}
          </ConfirmDialog>
        )}
      </Presence>
    </>
  );
}
