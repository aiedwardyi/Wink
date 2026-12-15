import { useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Room in the page for the usage line: on top of the message box, under the page's own menus. Messages end where it starts. */
export function ScreenUsage({ doc, children }: { doc: Document; children: ReactNode }) {
  const [room, setRoom] = useState<HTMLElement>();
  useLayoutEffect(() => {
    const room = doc.createElement("div");
    room.dataset.winkUsage = "";
    let form: HTMLElement | null = null;
    const resize = new ResizeObserver(() => {
      const bottom = form?.closest("[data-chat-composer-overlay]")?.getBoundingClientRect().bottom;
      const height = bottom && room.offsetHeight ? bottom - room.getBoundingClientRect().top : 0;
      doc.body.style.setProperty("--usage-line-top", height + "px");
    });
    // The page builds its message box again when the chat changes modes.
    function find() {
      if (form?.isConnected) return;
      resize.disconnect();
      form = doc.querySelector("[data-chat-composer-form]");
      if (!form) return;
      form.prepend(room);
      resize.observe(form);
    }
    const page = new MutationObserver(find);
    page.observe(doc.body, { childList: true, subtree: true });
    find();
    setRoom(room);
    return () => {
      page.disconnect();
      resize.disconnect();
      room.remove();
      doc.body.style.removeProperty("--usage-line-top");
    };
  }, [doc]);
  return room && createPortal(children, room);
}
