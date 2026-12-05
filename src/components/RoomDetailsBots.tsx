// Room details' Bots: the bots in the room, and Add bot for the rest, applied at once.
import { useEffect, useMemo, useRef, useState } from "react";

import { newBotPayload, resolveWizardModel, type EnginePick } from "@/lib/group-wizard";
import { useI18n } from "@/lib/i18n";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { roomPeople, roomTeamBots } from "@/lib/team-rooms";
import { usePresence } from "@/lib/use-presence";
import { api, useStore, type Bot, type Group } from "@/state/store";
import type { TeamBot } from "@/state/store-types";

import { BotAvatar } from "./Avatar";
import { BotModelLine, useBotModel } from "./BotModelLine";
import { ConfirmDialog } from "./ConfirmDialog";
import { DETAILS_BOX, DETAILS_ROW } from "./BotDetailsRows";
import { BotPickerList } from "./BotPickerList";
import { NewBotRow, type NameFocus, type NewRow } from "./GroupWizard";
import { WhoAnswersRow } from "./RoomDetailsRows";
import { OwnBots, SUB_ROW } from "./RoomRoster";
import { TeammateBotRows } from "./RoomTeamBots";

/** Add bot's open picker, typed new bots and the name box's focus, held by the panel: the first teammate's join moves the list into People. */
export function useBotsDraft() {
  const [rows, setRows] = useState<NewRow[]>([]);
  const [addedNew, setAddedNew] = useState(0);
  const [adding, setAdding] = useState(false);
  const nextRowKey = useRef(1);
  const nameFocus: NameFocus = useRef(null);
  return { rows, setRows, addedNew, setAddedNew, adding, setAdding, nextRowKey, nameFocus };
}
export type BotsDraft = ReturnType<typeof useBotsDraft>;

/** `nested`: the rows under your name in the one roster, with your synced PCs' bots; they fold into the box `id`. */
export function RoomDetailsBots({ group, draft, nested }: { group: Group; draft: BotsDraft; nested?: { bots: readonly TeamBot[]; id: string; open: boolean } }) {
  const { t } = useI18n();
  const { state, dispatch, refreshInstances } = useStore();
  const { rows, setRows, addedNew, setAddedNew, adding, setAdding, nextRowKey, nameFocus } = draft;
  const [problem, setProblem] = useState(false);
  const [removing, setRemoving] = useState<Bot | null>(null);
  const confirm = usePresence(removing);
  const memberIds = useRef(group.memberIds);
  memberIds.current = group.memberIds;

  useEffect(() => {
    void refreshInstances?.();
  }, [refreshInstances]);

  useEffect(() => {
    if (!adding) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"][aria-modal="true"], [role="menu"]')) return;
      event.preventDefault();
      setAdding(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [adding]);

  // Archived bots stay listed while they are still members, so they can be taken out.
  const bots = useMemo(
    () => state.bots.filter((b) => !b.hidden || group.memberIds.includes(b.id)),
    [state.bots, group.memberIds],
  );
  const inRoom = bots.filter((b) => group.memberIds.includes(b.id));

  const setMember = (id: string, on: boolean) => {
    const current = memberIds.current;
    const next = on ? (current.includes(id) ? current : [...current, id]) : current.filter((member) => member !== id);
    if (next === current) return;
    memberIds.current = next;
    dispatch({ type: "patchGroup", groupId: group.id, patch: { memberIds: next } });
  };

  const patchRow = (key: number, patch: Partial<NewRow>) =>
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const addBot = async (row: NewRow, pick: EnginePick) => {
    const name = row.name.trim();
    if (!name || row.saving) return;
    patchRow(row.key, { saving: true, error: null });
    try {
      const selection = { instanceId: pick.instance.instanceId, model: resolveWizardModel(pick.instance, row.model) };
      const result: { bot: Bot } = await api("/api/bots", {
        method: "POST",
        body: JSON.stringify({ ...newBotPayload(name, selection), section: group.section?.trim() || undefined }),
      });
      dispatch({ type: "botAdded", bot: result.bot, activate: false, focusComposer: false });
      setMember(result.bot.id, true);
      setAddedNew((count) => count + 1);
      setRows((prev) => prev.filter((candidate) => candidate.key !== row.key));
    } catch (cause) {
      patchRow(row.key, { saving: false, error: cause instanceof Error ? cause.message : String(cause) });
    }
  };

  const listed = (
    <>
      {inRoom.map((b) => (
        <li key={b.id} data-room-bot={b.id} className={nested ? SUB_ROW : `${DETAILS_ROW} flex items-center gap-3 py-2.5`}>
          <BotAvatar bot={b} state="happy" size={nested ? 24 : 28} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] text-ink">{b.name}</span>
            <BotModelLine bot={b} />
          </span>
          <RemoveBotButton bot={b} sameName={inRoom.filter((other) => other.name === b.name).length > 1} onClick={() => setRemoving(b)} />
        </li>
      ))}
      {group.hosted && <TeammateBotRows roomId={group.hosted.roomId} bots={nested?.bots ?? roomTeamBots(group)} people={roomPeople(group)} sub={Boolean(nested)} onProblem={() => setProblem(true)} />}
    </>
  );
  const add = (
    <button type="button" data-room-add-bot aria-expanded={adding} onClick={() => {
      const last = rows.at(-1);
      if (!adding && last) nameFocus.current = { key: last.key, start: last.name.length, end: last.name.length };
      setAdding(!adding);
    }} className="w-full text-left text-[14px] font-medium text-accent hover:brightness-110">
      + {t("groupWizard.addBot")}
    </button>
  );
  return (
    <>
      {nested ? (
        <OwnBots id={nested.id} open={nested.open} add={add}>{listed}</OwnBots>
      ) : (
        <ul className={DETAILS_BOX} aria-label={t("chrome.bots")}>
          {listed}
          <li className={DETAILS_ROW}>{add}</li>
        </ul>
      )}
      {confirm.mounted && confirm.value && (
        <ConfirmDialog
          closing={confirm.closing}
          title={t("teamRoom.removeTitle", { name: confirm.value.name })}
          body={t("room.removeBotBody")}
          confirmLabel={t("teamRoom.remove")}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            setRemoving(null);
            setMember(confirm.value!.id, false);
          }}
        />
      )}
      {problem && <p role="alert" className="mt-1 px-1 text-[12.5px] text-danger">{t("errors.request")}</p>}
      {adding && (
        <div ref={revealOnOpen} className={`${DETAILS_BOX} mt-2 p-2`}>
          <BotPickerList
            bots={bots}
            picked={new Set(group.memberIds)}
            emptyHint={t("chrome.createBotFirst")}
            onToggle={(id) => setMember(id, !group.memberIds.includes(id))}
          />
          {rows.map((row, rowIndex) => (
            <NewBotRow
              key={row.key}
              row={row}
              preferIndex={addedNew + rowIndex}
              instances={state.instances}
              onPatch={(patch) => patchRow(row.key, patch)}
              onAdd={(pick) => void addBot(row, pick)}
              taken={state.bots.filter((bot) => !bot.hidden).map((bot) => bot.name)}
              focus={nameFocus}
            />
          ))}
          <button
            type="button"
            data-manage-create-bot
            onClick={() => {
              const key = nextRowKey.current++;
              nameFocus.current = { key, start: 0, end: 0 };
              setRows((prev) => [...prev, { key, name: "", instanceId: null, model: null, saving: false, error: null }]);
            }}
            className="mt-1 px-2 py-1 text-[13px] font-medium text-accent hover:brightness-110"
          >
            {t("groupWizard.newBot")}
          </button>
        </div>
      )}
      {!nested && <RoomWhoAnswers group={group} />}
    </>
  );
}

export function RoomWhoAnswers({ group }: { group: Group }) {
  const { state } = useStore();
  if (!group.memberIds.length) return null;
  return <div className={`${DETAILS_BOX} mt-2`}><WhoAnswersRow group={group} bots={state.bots.filter((b) => group.memberIds.includes(b.id))} /></div>;
}

function RemoveBotButton({ bot, sameName, onClick }: { bot: Bot; sameName: boolean; onClick: () => void }) {
  const { t } = useI18n();
  const model = useBotModel(bot)?.label;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={sameName && model ? t("room.removeBotModel", { name: bot.name, model }) : t("room.removeBot", { name: bot.name })}
      className="shrink-0 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-danger/10 hover:text-danger"
    >
      {t("teamRoom.remove")}
    </button>
  );
}
