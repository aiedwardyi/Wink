import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Phone } from "lucide-react";
import { visibleMessages, type Bot } from "@/state/store";
import { CallStart, useCallControls } from "./CallControls";

type Props = { bot: Bot; doc: Document; hidden: boolean; blocked?: boolean };
const editor = '[data-testid="composer-editor"]';

// Timeline rows are virtualized. Match the saved ID or the engine receipt,
// never the words (the same question can be typed and spoken).
function CallMarks({ bot, doc }: Pick<Props, "bot" | "doc">) {
  const messages = visibleMessages(bot);
  const [rows, setRows] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    const ids = new Set<string>();
    for (const { id, call } of messages) {
      if (!call) continue;
      ids.add("saved-" + id);
      if (call.messageId) ids.add(call.messageId);
    }
    const update = () => {
      const next = Array.from(doc.querySelectorAll<HTMLElement>("[data-message-role][data-message-id]"))
        .filter(row => ids.has(row.dataset.messageId!));
      setRows(old => old.length === next.length && old.every((row, i) => row === next[i]) ? old : next);
    };
    update();
    if (!ids.size) return;
    const observer = new MutationObserver(update);
    observer.observe(doc.body, { childList: true, subtree: true, attributeFilter: ["data-message-id"] });
    return () => observer.disconnect();
  }, [doc, messages]);
  return rows.map(row => createPortal(<Phone data-wink-call-mark="" size={12} aria-hidden
    style={{ color: "var(--muted-foreground)", pointerEvents: "none", marginTop: -16, marginLeft: row.dataset.messageRole === "user" ? "auto" : 0 }} />,
    row, row.dataset.messageId));
}

// Only the spacer lives inside the frame. Menus, dialogs and End stay in the
// same document as the call host, even when the page replaces its composer.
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
    const layout = () => {
      const surface = doc.querySelector<HTMLElement>("[data-chat-composer-main-surface]");
      const actions = surface?.querySelector<HTMLElement>('[data-chat-composer-actions="right"]')
        ?? surface?.querySelector("[data-chat-composer-transition-prompt]")?.parentElement;
      const field = surface?.querySelector<HTMLElement>(editor);
      const draft = field?.tagName === "TEXTAREA" ? (field as HTMLTextAreaElement).value : field?.textContent;
      const show = on || (available && !!actions && !draft?.trim() &&
        !surface?.querySelector("[data-chat-composer-mobile-pending-actions]"));
      setPresent(!!surface);
      if (!surface || !show) {
        slot.remove();
        buttons.hidden = true;
        if (!surface) return;
      } else {
        buttons.hidden = false;
        if (on) {
          if (slot.parentNode !== surface) surface.prepend(slot);
          slot.style.height = buttons.offsetHeight + "px";
        } else {
          if (slot.parentNode !== actions) actions!.append(slot);
          slot.style.width = buttons.offsetWidth + "px";
          slot.style.height = "32px";
        }
      }
      const bounds = surface.getBoundingClientRect();
      // The call's notice goes above the usage line and anything else on the box.
      const top = (surface.closest("form") ?? surface).getBoundingClientRect().top;
      const anchor = slot.getBoundingClientRect();
      box.style.left = bounds.left + "px";
      box.style.width = bounds.width + "px";
      box.style.top = top + "px";
      buttons.style.left = anchor.left - bounds.left + "px";
      buttons.style.top = anchor.top - top + "px";
    };
    const resize = new ResizeObserver(layout);
    // A streaming reply changes the page with every word. Only the message box moves the buttons.
    let surface: Element | null = null;
    const typing = new MutationObserver(layout);
    function find() {
      if (surface?.isConnected) return;
      typing.disconnect();
      resize.disconnect();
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
    };
  }, [doc, on, available]);

  useLayoutEffect(() => {
    if (wasOn.current && !on && !hidden && !blocked) doc.querySelector<HTMLElement>(editor)?.focus();
    wasOn.current = on;
  }, [doc, hidden, blocked, on]);

  return <div className="pointer-events-none relative z-10 col-start-1 row-start-3 min-h-0">
    <CallMarks bot={bot} doc={doc} />
    <div ref={dock} className="absolute">
      <div className="pointer-events-auto absolute inset-x-0 bottom-full rounded-t-xl bg-app">{bar}</div>
      <div ref={row} onMouseDown={event => {
        // Returning focus to the frame blurs the window and dismisses the menu.
        if (event.target instanceof Element && event.target.closest("[data-call-tap]")) event.preventDefault();
      }} className={"pointer-events-auto absolute " + (on
        ? "grid w-full grid-cols-[0_minmax(0,1fr)] px-2 py-1"
        : "flex items-center gap-1")}>
        {on ? composer.call?.({ closing: false }) : start}
      </div>
    </div>
  </div>;
}
