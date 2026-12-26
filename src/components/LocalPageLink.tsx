import { useState, type ReactNode } from "react";

import { useI18n } from "@/lib/i18n";
import { openLocalPage, type PageLine } from "@/lib/local-page";

const WHY = { app: "chat.localPage.notRunning", pc: "chat.localPage.silent", net: "chat.localPage.needsTailscale", unreached: "chat.localPage.unreached", offline: "chat.fileLink.pcOffline" } as const;

/** A link to a page a bot runs on its own PC, wherever the owner taps it. */
export function LocalPageLink({ href, threadId, row, className, children }: { href: string; threadId: string; row?: string; className: string; children?: ReactNode }) {
  const { t } = useI18n();
  const [line, setLine] = useState<PageLine | null>(null);
  const name = line?.pc ?? "";
  return (
    <>
      <a
        href={href}
        title={href}
        target="_blank"
        rel="noreferrer"
        className={className}
        onClick={(event) => {
          if (!row || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          void openLocalPage(threadId, row, href, setLine);
        }}
      >
        {children}
      </a>
      {line && <span role="status" className={`ml-1.5 text-[12px] ${line.why && window.ogb ? "text-danger" : "text-ink-secondary"}`}>
        {line.why ? t(WHY[line.why], { name }) : name ? t("chat.localPage.opening", { name }) : t("chat.localPage.openingSoon")}
      </span>}
    </>
  );
}
