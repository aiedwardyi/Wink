// Room details' Bots: the bots in the room, and Add bot for the rest, added together.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { newBotPayload, resolveWizardModel, type EnginePick } from "@/lib/group-wizard";
import { useI18n } from "@/lib/i18n";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { roomPeople, roomTeamBots } from "@/lib/team-rooms";
import { api, useStore, type Bot, type Group } from "@/state/store";
import type { TeamBot } from "@/state/store-types";

import { BotAvatar } from "./Avatar";
import { BotModelLine, useBotModel } from "./BotModelLine";
import { DETAILS_BOX, DETAILS_ROW } from "./BotDetailsRows";
import { AddBotPicker } from "./BotPickerList";
import { NewBotRow, type NameFocus, type NewRow } from "./GroupWizard";
import { RemoveBotButton, useRemoveBotConfirm, type AskedRemove } from "./RemoveBotConfirm";
import { WhoAnswersRow } from "./RoomDetailsRows";
import { OwnBots, SUB_ROW } from "./RoomRoster";
import { TeammateBotRows } from "./RoomTeamBots";

/** Add bot's open picker, its ticked bots, typed new bots and the name box's focus, held by the panel: the first teammate's join moves the list into People. */
export function useBotsDraft() {
  const [rows, setRows] = useState<NewRow[]>([]);
  const [addedNew, setAddedNew] = useState(0);
  const [adding, show] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const setAdding = (open: boolean) => {
    if (!open) setPicked([]);
    show(open);
  };
  const nextRowKey = useRef(1);
  const nameFocus: NameFocus = useRef(null);
  return { rows, setRows, addedNew, setAddedNew, adding, setAdding, picked, setPicked, nextRowKey, nameFocus };
}
export type BotsDraft = ReturnType<typeof useBotsDraft>;

/** `nested`: the rows under your name in the one roster, with your synced PCs' bots; they fold into the box `id` under `toggle`. */
export function RoomDetailsBots({ group, draft, nested }: { group: Group; draft: BotsDraft; nested?: { bots: readonly TeamBot[]; id: string; open: boolean; toggle?: ReactNode } }) {
  const { t } = useI18n();
  const { state, dispatch, refreshInstances } = useStore();
  const { rows, setRows, addedNew, setAddedNew, adding, setAdding, nextRowKey, nameFocus } = draft;
  const [problem, setProblem] = useState(false);
  const { ask, dialog } = useRemoveBotConfirm();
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
          <OwnBotRemove bot={b} sameName={inRoom.filter((other) => other.name === b.name).length > 1} remove={ask(b.name, () => setMember(b.id, false))} />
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
    }} className="w-full text-left text-[14px] font-medium text-accent-text hover:brightness-110">
      + {t("groupWizard.addBot")}
    </button>
  );
  return (
    <>
      {nested ? (
        <OwnBots id={nested.id} open={nested.open} toggle={nested.toggle} add={add}>{listed}</OwnBots>
      ) : (
        <ul className={DETAILS_BOX} aria-label={t("chrome.bots")}>
          {listed}
          <li className={DETAILS_ROW}>{add}</li>
        </ul>
      )}
      {dialog}
      {problem && <p role="alert" className="mt-1 px-1 text-[12.5px] text-danger">{t("errors.request")}</p>}
      {adding && (
        <div ref={revealOnOpen} className={`${DETAILS_BOX} mt-2 p-2`}>
          <AddBotPicker
            bots={bots}
            members={group.memberIds}
            draft={draft}
            emptyHint={t("chrome.createBotFirst")}
            save={(ids) => {
              const next = [...new Set([...memberIds.current, ...ids])];
              memberIds.current = next;
              dispatch({ type: "patchGroup", groupId: group.id, patch: { memberIds: next } });
              return true;
            }}
          >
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
          </AddBotPicker>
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

function OwnBotRemove({ bot, sameName, remove }: { bot: Bot; sameName: boolean; remove: AskedRemove }) {
  const { t } = useI18n();
  const model = useBotModel(bot)?.label;
  return <RemoveBotButton label={sameName && model ? t("room.removeBotModel", { name: bot.name, model }) : t("room.removeBot", { name: bot.name })} remove={remove} />;
}
