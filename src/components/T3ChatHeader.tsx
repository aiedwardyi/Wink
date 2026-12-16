import { useMemo, useRef, type ReactNode } from "react";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { useI18n } from "@/lib/i18n";
import { stateForBot } from "@/lib/mascot";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { chatWorkers } from "@/lib/t3-workers";
import { usePhoneHeaderNameFloor } from "@/lib/use-phone-header-name";
import { shownWorkers } from "@/lib/worker-runs";
import { useStore, type Bot, type Message } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { lastActivities, useLivePanes } from "./ChatView";
import { DeviceTag } from "./DeviceSwitcher";
import { ShowPaneButton } from "./ShowPaneButton";
import type { WorkerSource } from "./WorkerRows";

export function useChatWorkers(id: string, rows: Message[], history: Message[] | undefined, enabled: boolean) {
  const { state, dispatch } = useStore();
  const runs = useMemo(() => chatWorkers(rows, history, state.instances), [rows, history, state.instances]);
  const live = useLivePanes(id, enabled && runs.some(run => run.sessionId),
    state.terminalPanes[id]?.join("\n") ?? "", runs.map(row => row.sessionId).join("\n"), dispatch, runs);
  const panes = runs.length ? live : null;
  const workers = useMemo(() => shownWorkers(runs, panes, lastActivities.get(id)), [runs, panes, id]);
  return { workers, panes };
}

export function T3ChatHeader({ bot, workers, children }: { bot: Bot; workers: WorkerSource; children: ReactNode }) {
  const { t } = useI18n();
  const { state, dispatch } = useStore();
  const mascotMotion = state.mascotMotion?.botId === bot.id ? state.mascotMotion : null;
  const side = useSidebarSide();
  const phoneClusterRef = useRef<HTMLDivElement>(null);
  const phoneNameRef = useRef<HTMLButtonElement>(null);
  usePhoneHeaderNameFloor(phoneClusterRef, phoneNameRef, bot.name, side === "right");
  const openProfile = () => dispatch({ type: "toggleSettings", open: true });
  return (
    <header className={`@container/chathead flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-5 py-3 max-md:flex-nowrap max-md:py-1.5 ${side === "right" ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT}`}>
      <div ref={phoneClusterRef} className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden rounded-lg px-1.5 py-1 md:min-w-13 max-md:flex-[0_1000_auto]">
        <button data-orbit-chat-focus-fallback className="flex min-w-0 items-center gap-3 rounded-lg p-1.5 hover:bg-raised max-md:size-10 max-md:shrink-0 max-md:justify-center"
          onClick={openProfile} title={t("chat.avatarTip")}>
          <BotAvatar bot={bot} state={stateForBot(bot)} size={28}
            motion={mascotMotion?.kind ?? "none"} motionKey={mascotMotion?.nonce ?? 0} />
          <span className="truncate text-[15px] font-semibold max-md:hidden">{bot.name}</span>
        </button>
        <button ref={phoneNameRef} type="button" onClick={openProfile}
          className="min-w-0 shrink truncate text-left text-[15px] font-semibold text-ink md:hidden"
          title={t("chat.openProfile", { name: bot.name })} aria-label={t("chat.openProfile", { name: bot.name })}>
          {bot.name}
        </button>
        <DeviceTag />
      </div>
      <div className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2 max-md:min-w-0 max-md:shrink max-md:flex-nowrap">
        {children}
        <ShowPaneButton threadId={bot.threadId} workers={workers} />
      </div>
    </header>
  );
}
