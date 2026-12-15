import { useEffect, useState, type ComponentProps } from "react";
import { request } from "@/lib/api-request";
import type { ChatView } from "./ChatView";
import styles from "../../lab/t3/inner/wink.css?inline";

type Screen = { url: string; threadId: string };

export default function T3Screen({ bot }: ComponentProps<typeof ChatView>) {
  return <Thread key={bot.threadId} id={bot.id} name={bot.name} />;
}

function Thread({ id, name }: { id: string; name: string }) {
  const [screen, setScreen] = useState<Screen>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    request("/api/t3/screen?botId=" + encodeURIComponent(id), { signal }).then(({ url, threadId }: Screen) => {
      if (!threadId || url !== "/api/t3/screen/" + encodeURIComponent(id) + "/" + encodeURIComponent(threadId) + "/") {
        throw new Error("Chat unavailable");
      }
      if (!signal.aborted) setScreen({ url, threadId });
    }).catch(error => {
      if (!signal.aborted) setError(error.message);
    });
    return () => controller.abort();
  }, [id]);

  if (error) return <div role="alert" className="p-4 text-sm text-ink-secondary">{error}</div>;
  if (!screen) return null;
  return <iframe data-t3-screen={id} title={name} src={screen.url} sandbox="allow-scripts allow-same-origin allow-forms"
    className="h-full min-w-0 flex-1 border-0" onLoad={event => {
      const doc = event.currentTarget.contentDocument;
      const root = doc?.getElementById("root");
      if (!doc || !root) return setError("Chat unavailable");
      const url = doc.location.href;
      const { navigation } = doc.defaultView as Window & { navigation?: EventTarget };
      navigation?.addEventListener("navigate", event => {
        const { destination } = event as Event & { destination: { url: string } };
        if (destination.url !== url) event.preventDefault();
      });
      root.dataset.winkInner = "";
      const sheet = doc.createElement("style");
      sheet.textContent = styles;
      doc.head.append(sheet);
    }} />;
}
