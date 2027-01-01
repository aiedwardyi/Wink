import { chatBannerError, ConnectionError, isDriveFull } from "./error-text";
import { ServerError } from "./server-error-text";

/** `opens`: a chat that is gone never opens again, so what it was refused is said in the open one. */
export function createErrorBanner(publish: (message: string | null, raw?: string) => void, opens: (chat: string) => boolean = () => true) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown: "chat" | "global" | undefined;
  let held = false;
  let chat = "";
  const waiting = new Map<string, () => void>();
  const dispose = () => clearTimeout(timer);
  const hide = () => {
    shown = undefined;
    publish(null);
    waiting.get(chat)?.();
  };
  const wait = () => {
    dispose();
    if (shown && !held) timer = setTimeout(hide, 6000);
  };
  return {
    dispose,
    openChat(id: string) {
      if (id === chat) return;
      const left = chat;
      chat = id;
      if (shown === "global" || (shown && !opens(left))) return;
      dispose();
      held = false;
      if (shown) hide();
      else waiting.get(chat)?.();
    },
    chatsChanged() {
      for (const [owner, display] of [...waiting]) if (!opens(owner)) display();
    },
    show(cause: unknown, owner = chat) {
      const message = chatBannerError(cause);
      if (!message) return;
      const shared = cause instanceof ConnectionError || isDriveFull(cause);
      const display = () => {
        if (!shared) waiting.delete(owner);
        if (cause instanceof ServerError) publish(message, cause.raw);
        else publish(message);
        shown = shared ? "global" : "chat";
        wait();
      };
      if (!shared && owner !== chat && opens(owner)) waiting.set(owner, display);
      else display();
    },
    /** While the pointer is on the banner or its Details is open it stays; 6 s after both let go it hides. */
    hold(on: boolean) {
      held = on;
      wait();
    },
  };
}
