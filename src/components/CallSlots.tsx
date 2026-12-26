import { Suspense } from "react";

import { useStore, useStoreSelect, type Group } from "@/state/store";
import { useLoadedJoinedRooms } from "@/lib/joined-rooms";
import { isTeamRoom } from "@/lib/team-rooms";
import { useActiveCall, useCallNote, useEndCallUnlessAllowed } from "@/lib/live-call/active";
import { lazyView } from "@/lib/stale-build";

const LiveCallHost = lazyView(() => import("./LiveCallBar").then((m) => ({ default: m.LiveCallHost })));
const CallWidget = lazyView(() => import("./CallWidget").then((m) => ({ default: m.CallWidget })));
export const warmCallSlots = () => Promise.all([LiveCallHost.preload(), CallWidget.preload()]);

const NO_GROUPS: Group[] = [];

// Both load with the first call, so a chat without one pays nothing.
export function CallHostSlot() {
  const active = useActiveCall();
  const { state: { hydrated, config } } = useStore(["hydrated", "config"]);
  const joined = useLoadedJoinedRooms();
  const bot = useStoreSelect((store) => active && store.bots.find(candidate => candidate.id === active.botId));
  const room = active?.room;
  const groups = useStoreSelect((store) => room ? store.groups : NO_GROUPS);
  const inRoom = !room || (room.kind === "host"
    ? groups.some(group => isTeamRoom(group) && group.hosted.roomId === room.id)
    : joined.some(view => view.roomId === room.id && view.status === "joined"));
  const access = !config || (config.features?.voiceCalls === true && (!active?.openaiTrial || config.liveCall?.openaiTrial === true));
  const allowed = access && (!hydrated || Boolean(bot && bot.threadId === active?.bot.threadId && inRoom));
  useEndCallUnlessAllowed(active, allowed, config?.gemini?.configured);
  if (!active || !allowed || !hydrated || !config || !bot) return null;
  return <Suspense fallback={null}><LiveCallHost key={active.id} active={active} bot={bot} /></Suspense>;
}

export function CallWidgetSlot(props: { narrow?: boolean; className?: string }) {
  const note = useCallNote();
  const failure = note && !note.inChat ? note : undefined;
  return useActiveCall() || failure ? <Suspense fallback={null}><CallWidget {...props} failure={failure} /></Suspense> : null;
}
