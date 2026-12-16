import { useLayoutEffect, useMemo, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { chatMessageId } from "@/lib/chat-message-id";
import { importOfferFence, importOfferId } from "@/lib/import-links";
import { ImportProviderButtons } from "./ImportProviderButtons";
import { visibleMessages, type Bot, type Message } from "@/state/store";
import { T3PostedCard } from "./T3PostedCard";

type Slot = { container: HTMLElement; card: Message };

// The page has its own utility classes. Scope the app's to the cards alone.
function cardStyles(doc: Document) {
  if (doc.querySelector("style[data-card-styles]")) return;
  const sheet = doc.createElement("style");
  sheet.dataset.cardStyles = "";
  let css = "";
  for (const app of document.styleSheets) {
    if (app.href && new URL(app.href).origin !== location.origin) continue;
    for (const rule of app.cssRules) {
      if (typeof CSSLayerBlockRule !== "undefined" && rule instanceof CSSLayerBlockRule && rule.name === "utilities") {
        for (const style of rule.cssRules) css += style.cssText;
      }
    }
  }
  sheet.textContent = `@scope ([data-wink-card]) { ${css} }`;
  doc.head.append(sheet);
}

// Keep the page's own row and measurement. It can recycle the same element
// for a different message or bring a card back from an older page.
export function ChatFrameCards({ doc, bot, threadId }: { doc: Document; bot: Bot; threadId: string }) {
  const [slots, setSlots] = useState<Slot[]>([]);
  const rows = visibleMessages(bot);
  const offer = useMemo(() => {
    const reply = rows.at(-1);
    if (!reply?.importOffer || !reply.text || reply.id !== importOfferId(rows)) return;
    const prompt = reply.text.slice(importOfferFence(reply.text) + "```text\n".length).split("\n```", 1)[0];
    return { reply, prompt };
  }, [rows]);
  useLayoutEffect(() => {
    const mounted = new Map<HTMLElement, Slot>();
    function sync(immediate = false) {
      if (!offer && !doc.winkRows?.size && !mounted.size) return;
      let changed = false;
      for (const [row, slot] of mounted) {
        if (row.isConnected && row.contains(slot.container) && row.dataset.messageId === slot.container.dataset.winkCard) continue;
        slot.container.remove();
        delete row.dataset.winkCardRow;
        mounted.delete(row);
        changed = true;
      }
      const selector = offer ? '[data-message-id]' : '[data-message-id^="saved-"]';
      for (const row of doc.querySelectorAll<HTMLElement>('[data-message-role="assistant"]' + selector)) {
        const id = row.dataset.messageId!;
        const card = doc.winkRows?.get(id)?.card ??
          (offer && chatMessageId(threadId, id, doc) === offer.reply.id ? offer.reply : undefined);
        const prior = mounted.get(row);
        if (!card || card === prior?.card) continue;
        if (!prior) cardStyles(doc);
        const container = prior?.container ?? doc.createElement("div");
        container.dataset.winkCard = id;
        if (card.kind !== "text") row.dataset.winkCardRow = "";
        if (!prior) row.append(container);
        mounted.set(row, { container, card });
        changed = true;
      }
      if (!changed) return;
      const render = () => setSlots([...mounted.values()]);
      if (immediate) flushSync(render);
      else render();
    }
    // Measure the real card on the first layout, even at the bottom of a long chat.
    const update = () => sync(true);
    const observer = new MutationObserver(update);
    doc.addEventListener("wink:rows", update);
    observer.observe(doc.body, { childList: true, subtree: true, attributeFilter: ["data-message-id"] });
    setSlots([]);
    sync();
    return () => {
      observer.disconnect();
      doc.removeEventListener("wink:rows", update);
      for (const [row, slot] of mounted) {
        slot.container.remove();
        delete row.dataset.winkCardRow;
      }
    };
  }, [doc, offer, threadId]);
  return slots.map(({ container, card }) => createPortal(
    card.kind === "text" && offer ? <ImportProviderButtons prompt={offer.prompt} />
      : <T3PostedCard bot={bot} message={card} rows={rows} />,
    container, card.id,
  ));
}
