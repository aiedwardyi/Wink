// Group details: the group's own info (name, picture, settings and join code), in the slot and look of Bot details.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LogOut, Pencil, X } from "lucide-react";

import { isImeKey } from "@/lib/composer-enter";
import { request } from "@/lib/api-request";
import { cn } from "@/lib/cn";
import { DRAWER_PANEL_HEADER } from "@/lib/drawer-button";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { noteJoinedRoom, useLoadedJoinedRooms } from "@/lib/joined-rooms";
import { hapticTick } from "@/lib/phone-swipe";
import { nextRename } from "@/lib/rename";
import { useSavedField } from "@/lib/saved-field";
import { saveField } from "../../shared/saved-field";
import { BULLETIN_LIMIT, bulletinSaved, heldBulletin, holdBulletin, nextBulletin } from "@/lib/room-bulletin";
import { phoneAlerts } from "@/lib/room-alerts";
import { useRoomDetailsTarget, type RoomDetailsSection } from "@/lib/room-details";
import { canEditRoom, hostRoomBase, isTeamRoom, joinedRoomBase, joinedSelection, ownerAction, ownerProblem, roomPictureUrl, type EditableRoom, type JoinedView } from "@/lib/team-rooms";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { Presence } from "@/lib/use-presence";
import { useSettingsSwipe } from "@/lib/use-settings-swipe";
import { syncWebPushRooms } from "@/lib/web-push";
import { setSaveStatus } from "@/state/description-save-status";
import { useStoreDispatch, type Group } from "@/state/store";

import { DETAILS_BOX, DETAILS_INPUT, DETAILS_ROW, FitTextarea } from "./BotDetailsRows";
import { ConfirmDialog } from "./ConfirmDialog";
import { HostGuestLink, JoinedGuestLink } from "./GuestLink";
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
          section("room", t("room.section"), <OwnerRoom group={group} phone={phone} />, false)
        ) : joined && (
          <>
            {section("room", t("room.section"), (
              <>
                {canEditRoom(joined) ? <OwnerRoom room={joined} /> : <JoinedRoom room={joined} />}
                <div className="mt-4"><JoinedInviteCode room={joined} /></div>
                <JoinedGuestLink room={joined} />
              </>
            ), false)}
            {joined.status === "joined" && section("leave", t("teamRoom.leave"), <LeaveRoom roomId={joined.roomId} name={joined.state?.roomName ?? ""} />, false)}
          </>
        )}
      </div>
    </aside>
  );
}

function OwnerRoom({ group, room, phone }: { group: Group; phone: boolean; room?: never } | { group?: never; phone?: never; room: EditableRoom }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const id = group ? group.id : joinedSelection(room.roomId);
  const title = group ? group.name : room.state.roomName;
  const saved = group ? group.bulletin : room.state.instructions ?? "";
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const rename = useSavedField(`group:${id}:name`);
  const [nameEdit, setNameEdit] = useState<"open" | "changed" | null>(null);
  const shownBulletin = () => heldBulletin(id, saved) ?? saved;
  const [bulletin, setBulletin] = useState(shownBulletin);
  const editing = useRef(false);
  const unsaved = useRef<string | null>(null);
  const submitted = useRef(0);
  const latest = useRef({ saved, room });
  latest.current = { saved, room };
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // an open draft outranks an incoming patch: resyncing under the cursor loses the edit
  useEffect(() => void (!editing.current && setBulletin(shownBulletin())), [saved]);
  // a close can unmount without a blur, so the last keystrokes go out here
  useEffect(() => () => saveBulletin(), []);
  useEffect(() => {
    if (room && room.link !== "live") saveBulletin();
  }, [room?.link]);
  const cancelName = () => {
    rename.change(null);
    setNameEdit(null);
  };
  const saveName = () => {
    if (rename.saving) return;
    const next = nextRename(title, rename.draft ?? title);
    setNameEdit(null);
    rename.change(next);
    if (!next) return;
    if (!room) return dispatch({ type: "patchGroup", groupId: id, patch: { name: next } });
    if (room.link !== "live") return rename.setError(t("teamRoom.unreachable"));
    setProblem(null);
    void rename.save(() => ownerAction(room.roomId, { name: next })).catch((cause) => rename.setError(t(ownerProblem(cause))));
  };
  const saveBulletin = () => {
    clearTimeout(timer.current);
    const draft = unsaved.current;
    unsaved.current = null;
    if (draft === null) return;
    holdBulletin(id, draft);
    submitted.current++;
    if (draft.length > BULLETIN_LIMIT) return;
    if (!room) return dispatch({ type: "patchGroup", groupId: id, patch: { bulletin: draft } });
    if (latest.current.room?.link !== "live") {
      setSaveStatus(id, "idle");
      return setProblem("teamRoom.unreachable");
    }
    setProblem(null);
    setSaveStatus(id, "saving");
    const answer = saveField(() => submitted.current);
    void ownerAction(room.roomId, { bulletin: draft }).then(() => answer.settle(() => {
      bulletinSaved(id, draft);
      if (heldBulletin(id, latest.current.saved) !== null || unsaved.current !== null) return;
      setSaveStatus(id, "saved");
      if (!editing.current && latest.current.saved !== saved) setBulletin(latest.current.saved);
    }), (cause) => answer.settle(() => {
      setSaveStatus(id, "idle");
      setProblem(ownerProblem(cause));
    }));
  };
  const editBulletin = (text: string) => {
    setBulletin(text);
    unsaved.current = nextBulletin(saved, text);
    if (unsaved.current === null) holdBulletin(id, null);
    clearTimeout(timer.current);
    if (room && room.link !== "live") return saveBulletin();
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
        {room ? <TeamRoomPicture room={room} size={48} /> : !group.dm && <TeamRoomPicture group={group} size={48} />}
        {nameEdit === null ? (
          <>
            <span className="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{title}</span>
            <button type="button" onClick={() => setNameEdit("open")} aria-label={t("rename.aria")} title={t("rename.aria")} className="flex size-8 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink">
              <Pencil size={15} />
            </button>
          </>
        ) : (
          <>
            <input
              autoFocus
              aria-label={t("bot.name")}
              className={DETAILS_INPUT}
              value={rename.draft ?? title}
              onChange={(event) => {
                rename.change(event.target.value);
                setNameEdit(room && room.link !== "live" ? "open" : "changed");
              }}
              onBlur={() => nameEdit === "changed" ? saveName() : setNameEdit(null)}
              onKeyDown={(event) => {
                if (isImeKey(event.nativeEvent)) return;
                if (event.key === "Enter") saveName();
                if (event.key === "Escape") {
                  event.preventDefault();
                  cancelName();
                }
              }}
            />
            <RenameActions onSave={saveName} onCancel={cancelName} />
          </>
        )}
      </div>
      {room && (room.link === "offline" || problem || rename.error) && (
        <p role="alert" className="mt-2 text-[12.5px] text-danger">{room.link === "offline" ? t("teamRoom.offline", { host: room.state.host }) : problem ? t(problem) : rename.error}</p>
      )}
      <div className={cn(DETAILS_BOX, "mt-4")}>
        <div className={DETAILS_ROW}>
          <div className="relative mb-1.5 text-[14px] font-medium text-ink">
            {t("room.bulletinTitle")}
            <SaveStatus id={id} />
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
        {group && !group.dm && group.memberIds.length > 0 && <RoomFolderRow group={group} />}
        {room ? <WhoAnswersRow group={{ defaultResponder: room.state.answers ?? { kind: "mentions" } }} bots={room.state.bots ?? []} onPick={(defaultResponder) => {
          setProblem(null);
          void ownerAction(room.roomId, { defaultResponder }).catch((cause) => setProblem(ownerProblem(cause)));
        }} /> : !group.dm && <RoomWhoAnswers group={group} />}
        <AlertsRow chat={id} />
        {room ? <AutoTranslateRow base={joinedRoomBase(room.roomId)} /> : group.hosted && <AutoTranslateRow base={hostRoomBase(group.hosted.roomId)} />}
        {phone && !isTeamRoom(group) && <SearchChatRow />}
      </div>
      {group && !group.dm && <div className="mt-4"><HostInviteCode group={group} /></div>}
      {group && !group.dm && <div className="mt-4"><HostGuestLink group={group} /></div>}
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
