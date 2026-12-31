import { useEffect, useMemo, useRef } from "react";
import { LayoutGrid } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import { closeShow } from "@/lib/show-pane";
import { endStartFlows, patchStartFlow, tickStartFlow, type StartFlow } from "@/lib/start-flow";
import { useThreadTurn } from "@/lib/thread-stream";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { api, useStoreDispatch, useStoreSelect, type Message } from "@/state/store";
import { finished, modelOf, ownLines, signWords, startSign } from "./start-signs";
import { startWords } from "./start-words";
import "./StartBar.css";

const OWN_LINES = 3;

/** One line over the message box: what happens now, and the way back to all six. In a room a line opened, `botId` is the one whose chat has them. */
export default function StartBar({ threadId, flow, botId, rows, works }: { threadId: string; flow: StartFlow; botId: string; rows: readonly Message[]; works?: boolean }) {
  const { locale } = useI18n();
  const words = startWords(locale);
  const dispatch = useStoreDispatch();
  const narrow = useIsPhone();
  const bot = useStoreSelect((state) => state.bots.find((each) => each.id === botId));
  const room = useStoreSelect((state) => state.groups.find((group) => flow.bot ? group.threadId === threadId : group.id === flow.room));
  const scout = useStoreSelect((state) => room && state.bots.find((each) => each.id !== botId && room.memberIds.includes(each.id)));
  const inRoom = flow.line === "duo" || flow.line === "friend" ? room : undefined;
  const working = inRoom ? [inRoom.busyBotId, ...(inRoom.replying ?? []).map((work) => work.id)].filter(Boolean) : [];
  const last = rows.at(-1);
  const turn = useThreadTurn(threadId, last?.id);
  // A turn's end is heard before its bot is called idle.
  const over = !turn.signal && last?.role === "bot";
  const phone = !window.ogb && /Android|iPhone|iPod|iPad|Mobile/i.test(navigator.userAgent);
  const sign = startSign({
    flow: room ? flow : { ...flow, room: undefined }, rows,
    busy: works ?? (inRoom ? working.length > 0 : Boolean(bot?.busy) && !over),
    handheld: phone || flow.line === "point" && window.ogb?.platform !== "win32",
    scoutBusy: working.some((id) => id !== botId),
    friendIn: (inRoom?.visitors?.here ?? 0) > 0,
    turned: Boolean(bot && flow.model && modelOf(bot) !== flow.model),
  });

  // What the bots play is told in their room only.
  const told = finished(sign) && !(flow.line === "duo" && flow.room);
  useEffect(() => {
    if (!told) return;
    tickStartFlow(threadId, flow.line);
    if (flow.bot && bot) tickStartFlow(bot.threadId, flow.line);
  }, [threadId, told, flow]);

  // Whoever has written three lines of their own needs no guide any more, in no chat.
  const alone = useMemo(() => ownLines(rows, flow) >= OWN_LINES, [rows, flow]);
  const ended = useRef(false);
  useEffect(() => {
    if (!alone || ended.current) return;
    ended.current = true;
    endStartFlows();
    void api(`/api/about-you/start-card?bot=${encodeURIComponent(botId)}`, { method: "POST" }).catch(() => {});
  }, [alone]);
  useEffect(() => {
    window.addEventListener("orbit:start-card-closed", endStartFlows);
    return () => window.removeEventListener("orbit:start-card-closed", endStartFlows);
  }, []);

  if (!bot) return null;
  const text = signWords(sign, locale, bot.name, scout?.name);
  return (
    <div role="region" aria-label={words.title} data-start-bar="" data-under={flow.open || undefined} className="start-bar">
      <button type="button" onClick={(event) => {
        patchStartFlow(bot.threadId, { open: true });
        // The pane would come along empty, on a phone it covers the six, in a small window it crushes them.
        if (flow.bot || narrow || event.currentTarget.closest("main")!.clientWidth < 480) closeShow();
        if (flow.bot) dispatch({ type: "select", id: bot.id });
      }}><LayoutGrid size={15} aria-hidden />{words.allSix}</button>
      <span role="status" data-mine={sign.startsWith("y_") || undefined}><i aria-hidden /><b key={text}>{text}</b></span>
    </div>
  );
}
