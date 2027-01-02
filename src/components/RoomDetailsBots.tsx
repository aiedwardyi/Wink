// Shared host Add bot picker + New bot creation and Who answers, reused by the People tab and Group details.
import { useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { CARD_BUTTON } from "@/lib/button-style";
import { newBotPayload, resolveWizardModel, type EnginePick } from "@/lib/group-wizard";
import { useI18n } from "@/lib/i18n";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { useMemberAction } from "@/lib/show-pane";
import { api, useStore, type Bot, type Group } from "@/state/store";

import { DETAILS_BOX } from "./BotDetailsRows";
import { AddBotPicker } from "./BotPickerList";
import { NewBotRow, type NameFocus, type NewRow } from "./GroupWizard";
import { WhoAnswersRow } from "./RoomDetailsRows";

/** Add bot's open picker, its ticked bots, typed new bots and the name box's focus. */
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

export const ADD_BOT_BUTTON = cn(CARD_BUTTON, "member-action bg-ink/5 text-ink hover:bg-control");

/** Host "+ Add bot" action and inline picker (with "+ New bot"), used in the side pane People tab. */
export function HostAddBot({ group, draft, className }: { group: Group; draft?: BotsDraft; className?: string }) {
  const { t } = useI18n();
  const { state, dispatch, refreshInstances } = useStore();
  const ownDraft = useBotsDraft();
  const activeDraft = draft ?? ownDraft;
  const { rows, setRows, addedNew, setAddedNew, adding, setAdding, nextRowKey, nameFocus } = activeDraft;
  useMemberAction(group.threadId, "addBot", () => setAdding(true));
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
  }, [adding, setAdding]);

  // Archived bots stay listed while they are still members, so they remain ticked in the picker.
  const bots = useMemo(
    () => state.bots.filter((b) => !b.hidden || group.memberIds.includes(b.id)),
    [state.bots, group.memberIds],
  );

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

  return (
    <div className={className}>
      <button
        type="button"
        data-room-add-bot
        aria-expanded={adding}
        onClick={() => {
          const last = rows.at(-1);
          if (!adding && last) nameFocus.current = { key: last.key, start: last.name.length, end: last.name.length };
          setAdding(!adding);
        }}
        className={ADD_BOT_BUTTON}
      >
        <Plus size={14} aria-hidden className="shrink-0" />
        <span>{t("groupWizard.addBot")}</span>
      </button>
      {adding && (
        <div ref={revealOnOpen} className={cn(DETAILS_BOX, "mx-3 my-2 p-2")}>
          <AddBotPicker
            bots={bots}
            members={group.memberIds}
            draft={activeDraft}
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
    </div>
  );
}

export function RoomWhoAnswers({ group }: { group: Group }) {
  const { state } = useStore();
  return <WhoAnswersRow group={group} bots={state.bots.filter((b) => group.memberIds.includes(b.id))} />;
}
