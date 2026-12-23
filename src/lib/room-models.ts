import { useEffect, useRef } from "react";
import { roomModel, type RoomModel } from "../../shared/room-model";
import { compactSidebarModelLabel } from "@/components/BotModelLine";
import { shownModelSelection } from "@/state/store";
import type { AppState, Bot, Group } from "@/state/store-types";
import { request } from "./api-request";
import { useI18n } from "./i18n";
import { modelChipText } from "./model-chip";
import { retryPortrait } from "./room-portraits";
import { joinedRoomBase, type JoinedView } from "./team-rooms";

type Translate = ReturnType<typeof useI18n>["t"];
/** A joined room's one bot (none clears it), or every bot of the groups this PC hosts. */
type ModelPost = { model?: RoomModel } | { models: Record<string, RoomModel> };

/** The text this PC's People list shows for its own bot, and its engine. Nothing else about the model leaves. */
function sharedBotModel(bot: Bot, instances: AppState["instances"], t: Translate): RoomModel | undefined {
  const shown = bot.modelSelection && shownModelSelection(bot);
  const engine = shown ? instances.find((instance) => instance.instanceId === shown.instanceId) : undefined;
  if (!shown || !engine) return undefined;
  return roomModel({ kind: engine.driverKind, label: compactSidebarModelLabel(modelChipText({ instance: engine, model: shown.model, effort: shown.effort }, t)) });
}

const sameModel = (a?: RoomModel, b?: RoomModel) => a?.kind === b?.kind && a?.label === b?.label;

/**
 * Each of this PC's bots' engine and model name, for the groups it is in: sent again whenever the bot
 * moves to another model. An older host's 404 is kept, like a photo's; only a busy host is asked again.
 */
export function useRoomModels(rooms: JoinedView[], bots: readonly Bot[], groups: readonly Group[], instances: AppState["instances"]) {
  const { t } = useI18n();
  const jobs = useRef(new Map<string, { source: string }>());
  useEffect(() => {
    // before the engines load, every bot would read as having none
    if (!instances.length) return;
    const active = new Set<string>();
    const post = (key: string, source: string, body: ModelPost) => {
      active.add(key);
      if (jobs.current.get(key)?.source === source) return;
      const job = { source };
      jobs.current.set(key, job);
      request(key, { method: "POST", body: JSON.stringify(body) }).catch((error: { status?: number }) => {
        if (retryPortrait(error) && jobs.current.get(key) === job) jobs.current.delete(key);
      });
    };
    const modelOf = (botId: string) => {
      const bot = bots.find((candidate) => candidate.id === botId);
      return bot && !bot.hidden ? sharedBotModel(bot, instances, t) : undefined;
    };
    for (const room of rooms) {
      if (room.status !== "joined" || room.link !== "live") continue;
      for (const own of room.myBots ?? []) {
        const listed = room.state?.teamBots?.find((bot) => bot.id === own.id && bot.owner === room.me.id);
        if (!listed) continue;
        const model = modelOf(own.botId);
        const key = joinedRoomBase(room.roomId) + "/bots/" + own.id + "/model";
        const source = JSON.stringify(model ?? null);
        if (sameModel(model, listed.model)) {
          active.add(key);
          jobs.current.set(key, { source });
          continue;
        }
        post(key, source, model ? { model } : {});
      }
    }
    const hosted = groups.filter((group) => group.hosted);
    if (hosted.length) {
      const models: Record<string, RoomModel> = {};
      for (const id of new Set(hosted.flatMap((group) => group.memberIds))) {
        const model = modelOf(id);
        if (model) models[id] = model;
      }
      post("/api/room-models/host", JSON.stringify(models), { models });
    }
    for (const key of jobs.current.keys()) if (!active.has(key)) jobs.current.delete(key);
  }, [rooms, bots, groups, instances, t]);
}
