import { useLayoutEffect } from "react";
import type { Action, Bot } from "@/state/store-types";
import { newChat } from "./chat-mode";
import { composeMessage, pasteImageAttachment } from "./composer-attachments";

// The chat frame scopes both its socket and its uploads to this one thread.
export async function sendWindow(frame: HTMLIFrameElement, id: string, text: string, file: File) {
  const view = frame.contentDocument?.defaultView;
  const thread = view?.location.pathname.split("/")[2];
  if (!view || !thread || frame.inert ||
      frame.src !== view.location.origin + "/api/t3/screen/" + encodeURIComponent(id) + "/" + thread + "/") {
    throw new Error("Chat changed");
  }
  const threadId = decodeURIComponent(thread);
  const socket = new view.WebSocket(view.location.origin.replace(/^http/, "ws") + "/ws?orchestrationProtocol=2");
  const timer = setTimeout(() => socket.close(), 30000);
  const failed = new Error("Chat unavailable");
  const image = { type: "image", name: file.name, mimeType: file.type, sizeBytes: file.size };
  const message = (attachmentId: string) => ({
    type: "message.dispatch", commandId: crypto.randomUUID(), messageId: crypto.randomUUID(), threadId, text,
    attachments: [{ ...image, id: attachmentId }], deliveryIntent: "auto",
    dispatchMode: { type: "start_immediately" }, createdBy: "user", creationSource: "web",
  });
  function call(payload: typeof image | ReturnType<typeof message>) {
    const tag = payload.type === "image" ? "attachments.createUploadUrl" : "orchestration.dispatchCommand";
    return new Promise<{ attachmentId: string; relativeUrl: string }>((resolve, reject) => {
      const id = crypto.randomUUID();
      socket.onclose = () => reject(failed);
      socket.onmessage = event => {
        const reply = JSON.parse(event.data);
        if (reply.requestId !== id || reply._tag !== "Exit") return;
        if (reply.exit._tag === "Success") resolve(reply.exit.value);
        else reject(failed);
      };
      socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onclose = () => reject(failed);
    });
    const { relativeUrl, attachmentId } = await call(image);
    if (!/^[\w-]+$/.test(attachmentId) || relativeUrl !== "/api/attachments/upload/" + attachmentId) throw failed;
    const upload = await view.fetch(relativeUrl, { method: "POST", body: file, redirect: "error", signal: AbortSignal.timeout(20000) });
    if (!upload.ok || frame.inert || frame.contentDocument?.defaultView !== view) throw failed;
    await call(message(attachmentId));
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

export function usePointAsk(bot: Bot | undefined, dispatch: (action: Action) => void) {
  const { id, threadId, name } = bot ?? {};
  useLayoutEffect(() => {
    if (window.ogb?.platform !== "win32" || !id || !threadId || !name) return;
    return window.ogb.onPointAsk?.(name, async result => {
      try {
        if (!result) throw new Error("Window unavailable");
        const file = new File([new Uint8Array(result.image)], "window.png", { type: "image/png" });
        if (newChat) {
          const frame = document.querySelector<HTMLIFrameElement>('iframe[data-t3-screen][aria-hidden="false"]');
          if (!frame || frame.dataset.t3Screen !== id) throw new Error("Chat unavailable");
          await sendWindow(frame, id, result.text, file);
        } else {
          const image = await pasteImageAttachment(file);
          if (!image) throw new Error("Window unavailable");
          dispatch({ type: "send", botId: id, threadId, text: composeMessage(result.text, [image]) });
        }
      } catch {
        dispatch({ type: "error", message: "Couldn’t send the window. Check the open chat and try again." });
      }
    });
  }, [id, threadId, name, dispatch]);
}
