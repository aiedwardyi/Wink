import { useLayoutEffect, useRef, useState } from "react";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { installRendererErrorReports } from "@/lib/error-reports";
import { installUsageErrorStats } from "@/lib/usage-stats";
import { useStore, visibleMessages, type Bot } from "@/state/store";
import { ChatSignIn, ChatStart, ErrorRow, NoteMessage } from "./ChatView";
import { DaySeparator } from "./DaySeparator";
import { WhatsNewSlot } from "./WhatsNew";

const empty = '[data-workspace-area="conversation"] [data-slot="empty"]:has([data-slot="empty-title"])';

// The editor can arrive before the transcript. Only the page's own empty
// state confirms an empty chat. Once a message lands, never infer emptiness
// from a gap in the virtual list or a reconnect.
export function T3StartScreen({ doc, bot, shown }: { doc: Document; bot: Bot; shown: boolean }) {
  const { state } = useStore();
  const rows = visibleMessages(bot);
  const [space, setSpace] = useState<number>();
  const [menuOpen, setMenuOpen] = useState(false);
  const overlay = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = doc.defaultView;
    if (!page) return;
    const reports = installRendererErrorReports(page, window);
    const stats = installUsageErrorStats(page);
    return () => { reports(); stats(); };
  }, [doc]);

  useLayoutEffect(() => {
    let composer: HTMLElement | null = null;
    const resize = new ResizeObserver(measure);
    const observer = new MutationObserver(check);
    function measure() {
      setSpace(composer?.offsetHeight);
    }
    function check() {
      if (doc.querySelector("[data-message-role]")) {
        if (overlay.current) overlay.current.hidden = true;
        setSpace(undefined);
        observer.disconnect();
        resize.disconnect();
        return;
      }
      const next = doc.querySelector(empty) && doc.querySelector<HTMLElement>('[data-workspace-area="composer"], .chat-composer-lane');
      if (next !== composer) {
        resize.disconnect();
        composer = next;
        if (composer) resize.observe(composer);
        measure();
      }
      // The frame keeps its closed mobile drawer and a toast dialog mounted.
      setMenuOpen(!!doc.querySelector(
        ':is([role="menu"], [role="dialog"], [role="listbox"]):not([hidden], [data-closed], [aria-modal="false"])',
      ));
    }
    observer.observe(doc.body, { childList: true, subtree: true, attributeFilter: ["hidden", "data-closed"] });
    check();
    return () => { observer.disconnect(); resize.disconnect(); };
  }, [doc]);

  if (!shown || space === undefined || bot.hasMore || (bot.activeLeafId && !rows.length) ||
      rows.some(row => row.kind === "text" || row.role === "user")) return null;
  const engine = state.instances.find(instance => instance.instanceId === bot.modelSelection.instanceId);
  const notices = rows.filter(row => row.kind === "note" && !row.verify ||
    row.kind === "activity" && row.tool?.name.startsWith("error:"));
  return (
    <div ref={overlay} data-chat-start hidden={menuOpen} className="absolute inset-x-0 top-0 z-[1] col-start-1 row-start-3 overflow-y-auto overscroll-contain"
      style={{ bottom: space }}>
      <div className={`${CHAT_COLUMN_CLASS} flex min-h-full w-full flex-col gap-3 px-5 pb-3 max-md:px-3`}>
        <ChatStart bot={bot} transcript={rows} />
        {notices.length > 0 && <DaySeparator at={notices[0].at} />}
        {notices.map(row => {
          if (row.kind === "note") return <NoteMessage key={row.id} message={row} />;
          const tool = row.tool!;
          const account = tool.accountId && state.instances.find(instance => instance.instanceId === tool.accountId);
          return <ErrorRow key={row.id} botId={bot.id} botName={bot.name} signIn={tool.signIn}
            setupInstance={account || (tool.signIn || tool.setup ? engine : undefined)} bound={!!account}
            receivedAt={row.at} identities={state.instances.map(instance => instance.snapshot.account)}
            message={tool.name.slice(6).trim()} folder={tool.folder} usageProvider={tool.usageProvider} usageLimit={tool.usageLimit} usageWait={tool.usageWait} />;
        })}
        <WhatsNewSlot thread={bot.threadId} last={rows.at(-1)?.id} />
        <ChatSignIn bot={bot} />
      </div>
    </div>
  );
}
