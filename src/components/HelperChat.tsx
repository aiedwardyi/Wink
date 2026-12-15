import { useLayoutEffect, useState, type ReactNode } from "react";
import { BackButton } from "./BackButton";
import { useI18n } from "@/lib/i18n";
import { showWorkers } from "@/lib/show-pane";
import { useSkin } from "@/lib/skins";
import { mountScreen, stayInThread, themeScreen } from "@/lib/t3-screen";

export function ChatUnavailable({ retry }: { retry: () => void }) {
  const { t } = useI18n();
  return <div role="alert" className="flex items-center justify-center gap-3 p-3 text-sm text-ink-secondary">
    {t("shortcuts.chat")} · {t("engines.unavailable")}
    <button type="button" className="text-accent" onClick={retry}>{t("show.reload")}</button>
  </div>;
}

export function HelperChat({ botId, threadId, child, title, children }: {
  botId: string; threadId: string; child: string; title: string; children: ReactNode;
}) {
  const { t } = useI18n();
  const skin = useSkin();
  const url = `/api/t3/screen/${encodeURIComponent(botId)}/${encodeURIComponent(child)}/`;
  const [page, setPage] = useState<Document | null>();
  useLayoutEffect(() => { if (page) return stayInThread(page, threadId); }, [page, threadId]);
  useLayoutEffect(() => { if (page) themeScreen(page); }, [page, skin]);
  return <>
    <div className="verify-watch-bar show-frame-bar">
      <BackButton className="verify-watch-icon" label="" ariaLabel={t("show.workers")} onClick={() => showWorkers(threadId)} />
      {children}
    </div>
    {page === null ? <ChatUnavailable retry={() => setPage(undefined)} /> :
    <iframe key={url} title={title} sandbox="allow-scripts allow-same-origin"
      className="min-h-0 w-full flex-1 border-0" src={url}
      onLoad={event => {
        const doc = mountScreen(event.currentTarget, url, child);
        setPage(doc);
        if (!doc) return;
        const sheet = doc.createElement("style");
        sheet.textContent = `
          [data-chat-composer-stack], [data-chat-composer-form], [data-chat-composer-main-surface],
          [data-testid="composer-editor"], [data-chat-thread-status-line],
          [data-thread-now-line] [data-slot="inline-button"]:last-child { display: none !important }
        `;
        doc.head.append(sheet);
      }} />}
  </>;
}
