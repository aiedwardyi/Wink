// Teammates' own bots in Room details' Bots: everyone's for the host, the room's and this PC's own on a joined room.
import { useState, type ReactNode } from "react";

import { useI18n, type MessageKey } from "@/lib/i18n";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { addMyBot, removeMyBot, removeTeamBot, type JoinedPerson, type JoinedView } from "@/lib/team-rooms";
import type { TeamBot } from "@/state/store-types";
import { useStore } from "@/state/store";

import { RoomBotAvatar, type RoomBotLook } from "./Avatar";
import { DETAILS_BOX, DETAILS_ROW } from "./BotDetailsRows";
import { AddBotPicker } from "./BotPickerList";
import type { BotsDraft } from "./RoomDetailsBots";
import { RemoveBotButton, useRemoveBotConfirm, type AskedRemove } from "./RemoveBotConfirm";
import { OwnBots, SUB_ROW } from "./RoomRoster";

/** `remove` comes from useRemoveBotConfirm, so Remove always asks first. */
export function BotRow({ bot, label, sub = false, remove }: { bot: RoomBotLook & { id: string }; label: string; sub?: boolean; remove?: AskedRemove }) {
  const { t } = useI18n();
  return (
    <li data-room-team-bot={bot.id} className={sub ? SUB_ROW : `${DETAILS_ROW} flex items-center gap-3 py-2.5`}>
      <RoomBotAvatar bot={bot} state="happy" size={sub ? 24 : 28} motion="none" motionKey={0} animated={false} />
      <span className="min-w-0 flex-1 truncate text-[14px] text-ink">{label}</span>
      {remove && <RemoveBotButton label={t("room.removeBot", { name: bot.name })} remove={remove} />}
    </li>
  );
}

const ownerLabel = (bot: TeamBot, people: readonly JoinedPerson[], t: ReturnType<typeof useI18n>["t"]) => {
  const owner = people.find((person) => person.id === bot.owner)?.name;
  return owner ? t("teamRoom.botOwner", { name: bot.name, owner }) : bot.name;
};

/** The host's rows: every teammate's bot, which the host can take out. */
export function TeammateBotRows({ roomId, bots, people, sub, onProblem }: { roomId: string; bots: readonly TeamBot[]; people: readonly JoinedPerson[]; sub?: boolean; onProblem: () => void }) {
  const { t } = useI18n();
  const { ask, dialog } = useRemoveBotConfirm();
  return (
    <>
      {bots.map((bot) => <BotRow key={bot.id} bot={bot} label={ownerLabel(bot, people, t)} sub={sub} remove={ask(bot.name, () => void removeTeamBot(roomId, bot.id).catch(onProblem))} />)}
      {dialog}
    </>
  );
}

/** Only for a host that takes teammates' bots. `nested`: the rows under your name in the one roster; they fold into the box `id` under `toggle`. */
export function JoinedBots({ room, draft, nested }: { room: JoinedView; draft: BotsDraft; nested?: { bots: ReadonlyArray<RoomBotLook & { id: string }>; id: string; open: boolean; toggle?: ReactNode } }) {
  const { t } = useI18n();
  const { state } = useStore();
  const { adding: picking, setAdding: setPicking } = draft;
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const { ask, dialog } = useRemoveBotConfirm();
  const people = room.state?.people ?? [];
  const mine = room.myBots ?? [];
  const choices = state.bots.filter((bot) => !bot.hidden && !mine.some((added) => added.botId === bot.id));
  const onProblem = (cause?: unknown) => setProblem(cause instanceof Error && cause.message === "someone in this room already has that name" ? "teamRoom.botNameTaken" : "errors.request");
  // one at a time, so a failure keeps only the bots not yet in ticked for Add again
  const add = async (ids: string[]) => {
    setProblem(null);
    for (const id of ids) {
      try {
        await addMyBot(room.roomId, id);
      } catch (cause) {
        onProblem(cause);
        return false;
      }
      draft.setPicked((old) => old.filter((each) => each !== id));
    }
    return true;
  };
  // the owner, on any of their PCs, takes out anyone's; the host PC's own bots stay its to change
  const owner = room.status === "joined" && Boolean(room.me.host);
  const removable = (bot: { id: string; name: string }) => (mine.some((own) => own.id === bot.id) || (owner && room.state?.teamBots?.some((each) => each.id === bot.id)) ? ask(bot.name, () => void removeMyBot(room.roomId, bot.id).catch(onProblem)) : undefined);
  const addButton = room.status === "joined" && (
    <button type="button" data-add-my-bot aria-expanded={picking} onClick={() => setPicking(!picking)} className="w-full text-left text-[14px] font-medium text-accent-text hover:brightness-110">
      + {t("groupWizard.addBot")}
    </button>
  );
  return (
    <>
      {nested ? (
        <OwnBots id={nested.id} open={nested.open} toggle={nested.toggle} add={addButton}>
          {nested.bots.map((bot) => <BotRow key={bot.id} bot={bot} label={bot.name} sub remove={removable(bot)} />)}
        </OwnBots>
      ) : (
        <ul className={DETAILS_BOX} aria-label={t("chrome.bots")}>
          {room.state?.bots?.map((bot) => <BotRow key={bot.id} bot={bot} label={bot.name} />)}
          {room.state?.teamBots?.map((bot) => <BotRow key={bot.id} bot={bot} label={ownerLabel(bot, people, t)} remove={removable(bot)} />)}
          {addButton && <li className={DETAILS_ROW}>{addButton}</li>}
        </ul>
      )}
      {picking && <div ref={revealOnOpen} className={`${DETAILS_BOX} mt-2 p-2`}><AddBotPicker bots={choices} draft={draft} save={add} emptyHint={t("teamRoom.noBotsToAdd")} /></div>}
      {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{t(problem)}</p>}
      {dialog}
    </>
  );
}
