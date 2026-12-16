import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { isVoiceLine } from "../../shared/live-call";
import { request } from "@/lib/api-request";
import { useActiveCall } from "@/lib/live-call/active";
import { callRows } from "@/lib/live-call/call-card";
import { visibleMessages, type Bot, type Message } from "@/state/store";
import { CallCard, CallMark } from "./CallCard";
import motion from "../motion.css?inline";
import styles from "./ChatFrameCalls.css?inline";

const sheet = `@scope ([data-wink-call]) {${motion}} ${styles}`;

type Slot = { row: HTMLElement; id: string; mark?: HTMLElement };

export function ChatFrameCalls({ bot, doc, url }: { bot: Bot; doc: Document; url: string }) {
  const messages = visibleMessages(bot);
  const on = useActiveCall()?.botId === bot.id;
  const before = bot.hasMore && messages[0]?.id;
  const [earlier, setEarlier] = useState<{ before: string; rows: Message[] }>();
  useEffect(() => {
    if (!before) return;
    const controller = new AbortController();
    request(url + "calls?before=" + encodeURIComponent(before), { signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted) setEarlier({ before, rows }); }, () => {});
    return () => controller.abort();
  }, [before, url]);

  const calls = useMemo(() => {
    const transcript = before && earlier?.before === before ? earlier.rows.concat(messages) : messages;
    const { rows, live } = callRows(transcript, on);
    const byId = new Map<string, Message>();
    const cards = new Map<string, Message[]>();
    for (const [id, lines] of rows) {
      let at = lines[0]!;
      for (const line of lines) {
        if (id !== live && isVoiceLine(line)) at = line;
        byId.set("saved-" + line.id, line);
        if (line.call?.messageId) byId.set(line.call.messageId, line);
      }
      cards.set(at.id, lines);
    }
    return { byId, cards, live };
  }, [messages, before, earlier, on]);

  const [slots, setSlots] = useState<Slot[]>([]);
  useLayoutEffect(() => {
    setSlots(old => old.length ? [] : old);
    if (!calls.byId.size) return;
    const mounted = new Map<HTMLElement, Slot>();
    function update() {
      let changed = false;
      for (const [row, { id, mark }] of mounted) {
        if (row.isConnected && row.dataset.messageId === id && (!mark || row.contains(mark))) continue;
        row.removeAttribute("data-wink-voice");
        mark?.remove();
        mounted.delete(row);
        changed = true;
      }
      for (const row of doc.querySelectorAll<HTMLElement>("[data-message-role][data-message-id]")) {
        const id = row.dataset.messageId!;
        const message = calls.byId.get(id);
        if (!message || mounted.has(row)) continue;
        const slot: Slot = { row, id };
        if (isVoiceLine(message)) row.dataset.winkVoice = "";
        else {
          const body = row.querySelector("[data-user-message-body], [data-assistant-citation-source]");
          if (!body) continue;
          const mark = doc.createElement("span");
          mark.dataset.winkCallMark = "";
          (body.querySelector("p") ?? body).prepend(mark);
          slot.mark = mark;
        }
        mounted.set(row, slot);
        changed = true;
      }
      if (changed) setSlots([...mounted.values()]);
    }
    update();
    const observer = new MutationObserver(update);
    observer.observe(doc.body, { subtree: true, childList: true, attributeFilter: ["data-message-id"] });
    return () => {
      observer.disconnect();
      for (const { row, mark } of mounted.values()) {
        row.removeAttribute("data-wink-voice");
        mark?.remove();
      }
    };
  }, [doc, calls]);

  if (!slots.length) return null;
  return <>
    {createPortal(<style>{sheet}</style>, doc.head)}
    {slots.map(({ row, id, mark }) => {
      const message = calls.byId.get(id);
      if (!message) return null;
      const lines = calls.cards.get(message.id);
      return createPortal(<>
        {lines && <section data-wink-call="">
          <CallCard rows={lines} live={message.call?.id === calls.live} botName={bot.name} />
        </section>}
        {mark && createPortal(<CallMark user={message.role === "user"} />, mark)}
      </>, row, id);
    })}
  </>;
}
