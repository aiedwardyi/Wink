import { useLayoutEffect, useRef, useState } from "react";
import type { Bot } from "@/state/store";
import { CallStart, useCallControls } from "./CallControls";
import "./T3Call.css";

type Props = { bot: Bot; doc: Document; hidden: boolean; blocked?: boolean };
const editor = '[data-testid="composer-editor"]';

// Only spacers live inside the frame. The call and its controls outlive the page's composer.
export function T3Call({ bot, doc, hidden, blocked }: Props) {
  const [present, setPresent] = useState(false);
  const { bar, composer, on } = useCallControls(bot, hidden || !present);
  const dock = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const wasOn = useRef(on);
  const start = composer.callButton ?? (composer.onCall && <CallStart bot={bot} onCall={composer.onCall} />);
  const available = !!start;

  useLayoutEffect(() => {
    const box = dock.current!, buttons = row.current!;
    const slot = doc.createElement("div");
    slot.dataset.winkCallSlot = "";
    slot.style.flex = "none";
    slot.style.height = "32px";
    const notes = doc.createElement("div");
    const layout = () => {
      const surface = doc.querySelector<HTMLElement>("[data-chat-composer-main-surface]");
      const footer = surface?.querySelector<HTMLElement>('[data-chat-composer-actions="right"]');
      const actions = footer ?? surface?.querySelector("[data-chat-composer-transition-prompt]")?.parentElement;
      const field = surface?.querySelector<HTMLElement>(editor);
      const draft = field?.tagName === "TEXTAREA" ? (field as HTMLTextAreaElement).value : field?.textContent;
      const pending = surface?.querySelector("[data-chat-composer-mobile-pending-actions]");
      const reserve = (on || available) && actions && !pending && !draft?.trim();
      setPresent(!!surface);
      buttons.hidden = !surface || !(on || reserve);
      if (reserve) {
        if (slot.parentNode !== actions) actions.append(slot);
        if (!on) slot.style.width = buttons.offsetWidth + "px";
      } else slot.remove();
      if (!surface) return;
      const form = surface.closest("form");
      const inline = on && footer && !pending;
      buttons.toggleAttribute("data-call-inline", !!inline);
      if (form && box.offsetHeight) {
        if (form.firstChild !== notes) form.prepend(notes);
        notes.style.height = box.offsetHeight + "px";
      } else notes.remove();
      const bounds = surface.getBoundingClientRect();
      const top = notes.isConnected ? notes.getBoundingClientRect().top : (form ?? surface).getBoundingClientRect().top - box.offsetHeight;
      const anchor = slot.getBoundingClientRect();
      box.style.left = bounds.left + "px";
      box.style.width = bounds.width + "px";
      box.style.top = top + "px";
      if (!on) {
        buttons.style.left = anchor.left - bounds.left + "px";
        buttons.style.top = anchor.top - top + "px";
      } else if (inline) {
        const area = footer.getBoundingClientRect();
        const send = (footer.querySelector('button[type="submit"]') ?? slot.previousElementSibling)?.getBoundingClientRect();
        const right = reserve ? anchor.right : send ? send.left - 8 : area.right;
        buttons.style.setProperty("--call-left", area.left - bounds.left + "px");
        buttons.style.setProperty("--call-right", bounds.right - right + "px");
        buttons.style.setProperty("--call-center", area.top + area.height / 2 - top + "px");
        buttons.style.setProperty("--call-send", reserve && send ? anchor.left - send.left + 4 + "px" : "0px");
      }
    };
    const resize = new ResizeObserver(layout);
    // A streaming reply changes the page with every word. Only the message box moves the buttons.
    let surface: Element | null = null;
    const typing = new MutationObserver(layout);
    function find() {
      if (surface?.isConnected) return;
      typing.disconnect();
      resize.disconnect();
      resize.observe(box);
      resize.observe(buttons);
      resize.observe(doc.documentElement);
      surface = doc.querySelector("[data-chat-composer-main-surface]");
      if (surface) {
        // A row under the box moves it without changing its size.
        resize.observe(surface.closest("form") ?? surface);
        resize.observe(surface);
        typing.observe(surface, { subtree: true, childList: true, characterData: true });
      }
      layout();
    }
    const page = new MutationObserver(find);
    page.observe(doc.body, { subtree: true, childList: true });
    doc.addEventListener("input", layout, true);
    find();
    return () => {
      doc.removeEventListener("input", layout, true);
      page.disconnect();
      typing.disconnect();
      resize.disconnect();
      slot.remove();
      notes.remove();
    };
  }, [doc, on, available]);

  useLayoutEffect(() => {
    if (wasOn.current && !on && !hidden && !blocked) doc.querySelector<HTMLElement>(editor)?.focus();
    wasOn.current = on;
  }, [doc, hidden, blocked, on]);

  return <div className="pointer-events-none relative z-10 col-start-1 row-start-3 min-h-0">
    <div ref={dock} className="absolute rounded-t-xl bg-app">
      <div className="pointer-events-auto">{bar}</div>
      <div ref={row} onMouseDown={event => {
        // Returning focus to the frame blurs the window and dismisses the menu.
        if (event.target instanceof Element && event.target.closest("[data-call-tap]")) event.preventDefault();
      }} className={on ? "px-3 [&_button]:pointer-events-auto" : "pointer-events-auto absolute flex items-center gap-1"}>
        {on ? composer.call?.({ closing: false }) : start}
      </div>
    </div>
  </div>;
}
