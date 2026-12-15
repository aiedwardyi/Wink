import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { ArrowUpLeft, GitFork, GitMerge } from "lucide-react";
import { request } from "@/lib/api-request";
import { ChatBranches } from "@/lib/chat-branches";
import { createErrorBanner } from "@/lib/error-banner";
import { useI18n } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store";
import { StarPrompt } from "./StarPrompt";
import T3Chat from "./T3Chat";

type Props = ComponentProps<typeof T3Chat>;
type Action = { action: "fork"; messageId?: string } | { action: "open"; target: string } | { action: "merge" };
const row = "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-control focus-visible:bg-control";

export default function BranchedChat(props: Props) {
  return <Conversation key={props.bot.threadId} {...props} />;
}

function Conversation(props: Props) {
  const { t } = useI18n();
  const { bot, hidden, focusComposerBlocked } = props;
  const dispatch = useStoreDispatch();
  const { id, threadId, tasks = [] } = bot;
  const source = tasks.find(task => task.threadId === threadId)?.forkedFrom;
  const children = tasks.filter(task => task.forkedFrom?.threadId === threadId);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const banner = useMemo(() => createErrorBanner(setError), []);
  useEffect(() => banner.dispose, [banner]);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        menu.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  async function act(action: Action) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setOpen(false);
    try {
      const result = await request("/api/bots/" + encodeURIComponent(id) + "/branches", {
        method: "POST", body: JSON.stringify({ threadId, ...action }),
      });
      dispatch({ type: "switchTask", botId: id, threadId: result.threadId });
    } catch (error) {
      banner.show(error);
    } finally {
      setBusy(false);
    }
  }
  const fork = (messageId?: string) => void act({ action: "fork", messageId });
  const controls = !source && !children.length ? null : <div ref={menu} className="relative shrink-0">
    <button type="button" aria-label={t("chat.forks")} title={t("chat.forks")} aria-expanded={open}
      disabled={busy} onClick={() => setOpen(!open)}
      className="flex items-center gap-1 rounded-lg p-1.5 text-xs text-ink-secondary hover:bg-raised hover:text-ink">
      <GitFork size={17} />{children.length || null}
    </button>
    {open && <div className="absolute right-0 top-full z-30 mt-1 max-h-[60dvh] w-56 max-w-[65vw] overflow-auto rounded-xl border border-hairline bg-card p-1 shadow-lg">
      <button className={row} onClick={() => fork()}><GitFork size={15} />{t("chat.fork")}</button>
      {source && <>
        <button className={row} onClick={() => act({ action: "open", target: source.threadId })}><ArrowUpLeft size={15} />{t("chat.original")}</button>
        <button className={row} onClick={() => act({ action: "merge" })}><GitMerge size={15} />{t("chat.mergeBack")}</button>
      </>}
      {children.length > 0 && <div className="mt-1 border-t border-hairline pt-1">
        {children.map(child => <button key={child.threadId} className={row}
          onClick={() => act({ action: "open", target: child.threadId })}>
          {child.forkedFrom?.mergedThrough ? <GitMerge size={15} className="shrink-0" /> : <GitFork size={15} className="shrink-0" />}
          <span className="truncate">{child.title}</span>
        </button>)}
      </div>}
    </div>}
  </div>;
  return <ChatBranches.Provider value={{ controls, fork }}>
    <div className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {source && <div className="flex items-center gap-2 px-5 pt-2 text-[11px] text-ink-secondary max-md:px-14">
        <span className="h-px flex-1 bg-hairline/70" />
        <button type="button" className="flex items-center gap-1.5 rounded-full px-2 py-1 hover:bg-control hover:text-ink"
          onClick={() => act({ action: "open", target: source.threadId })}>
          <GitFork size={13} />{t("chat.forkedFrom")}<ArrowUpLeft size={13} />
        </button>
        <span className="h-px flex-1 bg-hairline/70" />
      </div>}
      <div className="min-h-0 flex-1">
        <T3Chat {...props} />
      </div>
      {error && <div role="alert" className="mx-5 mb-2 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink">{error}</div>}
      {!hidden && !focusComposerBlocked && <StarPrompt />}
    </div>
  </ChatBranches.Provider>;
}
