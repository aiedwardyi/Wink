import { useEffect, useRef, useState } from "react";
import type { RateLimitWindow } from "../../server/contracts.ts";
import { useI18n, type Translate } from "@/lib/i18n";
import { shortcutLabel } from "@/lib/shortcuts";
import { usageAccount } from "@/lib/accounts";
import { planMeterWindows, windowKind } from "@/lib/usage";
import { modelWindows, windowExpired } from "../../shared/usage-limits.ts";
import type { UsageBoard, UsageBoardAccount, UsageBoardEngine, UsageBoardWindow } from "@/lib/usage-board";
import { Presence } from "@/lib/use-presence";
import { useUsageBoard } from "@/lib/use-usage-board";
import { useVisibleClock } from "@/lib/use-visible-clock";
import { useStore, type InstanceInfo } from "@/state/store";
import { engineName, windowFacts } from "./UsageDesk";
import { UsageQuickView } from "./UsageQuickView";
import { barSlots, WindowBar } from "./UsageBars";
import "./UsageDesk.css";
import { trackButton, trackScreen } from "@/lib/usage-stats";
import { cn } from "@/lib/cn";

type ChatPlanMetersProps = {
  windows: RateLimitWindow[] | undefined;
  /** A split plan's pools; the chat's model says which one the line shows. */
  poolWindows?: RateLimitWindow[];
  /** The chat's model; without it the engine's default. */
  model?: string;
  driverKind?: string;
  observedAt?: string;
  /** The chat's shown engine instance; without it the line shows today's values and opens Usage directly. */
  instanceId?: string;
  /** Bot, task and engine; a change shuts an open quick view before the next identity paints. */
  identity?: string;
  /** The chat is covered (the terminal is open): no quick view, and Alt+U falls through to all Usage. */
  hidden?: boolean;
  now?: number;
  onOpenUsage: () => void;
};

export type MeterTarget = { engine: UsageBoardEngine; account: UsageBoardAccount };

/** The board row a chat's quota belongs to: the account answering it now (`identity` starts with its bot and task), else its engine's Main, or where a draining Main is moving. Joined by id only. */
export function meterTarget(board: UsageBoard | null, instances: InstanceInfo[], instanceId: string | undefined, status: ReturnType<typeof useUsageBoard>["status"], identity = ""): MeterTarget | null {
  if (!board || !instanceId) return null;
  const shown = usageAccount(instances, instanceId) ?? instances.find((instance) => instance.instanceId === instanceId);
  const base = shown?.accountOf ?? shown?.instanceId ?? instanceId;
  const engine = board.engines.find((each) => each.base === base || each.accounts.some((account) => account.id === base));
  if (!engine) return null;
  const draining = instances.find((instance) => instance.instanceId === engine.mainId)?.drain;
  const answering = engine.accounts.find((account) => account.bots.some(({ botId, busy, threads }) => busy
    && threads?.some((threadId) => identity.startsWith(`${botId}:${threadId}:`))));
  const id = answering ? answering.id : draining && draining.phase !== "failed" ? usageAccount(instances, engine.mainId)?.instanceId ?? engine.mainId : engine.mainId;
  if (status !== "ready" && id !== shown?.instanceId) return null;
  const account = engine.accounts.find((each) => each.id === id);
  return account ? { engine, account } : null;
}

// An account the bar names a state for instead of its last reading.
const offKey = (target: MeterTarget | null | undefined, keyMode = false) => target?.account.signIn === "signed-out" ? keyMode ? "usage.chat.needsKey" : "usage.chat.signedOut"
  : target?.account.signIn === "free" ? "usage.chat.freePlan"
  : target?.account.trialEnded ? "chatNotice.trialEnded"
  : target?.account.signIn === "payment-due" ? "usage.chat.paymentDue" : target?.account.signIn === "verify" ? "usage.desk.verify" : null;

const liveWindows = (windows: UsageBoardWindow[], now: number) => windows.filter((window) => !windowExpired(window.resetsAt, now));

/** The windows a usage line shows: the board row's live ones for the model, else today's instance report. */
export function meterWindows(target: MeterTarget | null, windows: RateLimitWindow[] | undefined, now: number, model: string) {
  return target ? liveWindows(modelWindows(target.account, model) ?? [], now) : todayWindows(windows, now);
}

function todayWindows(windows: RateLimitWindow[] | undefined, now: number): UsageBoardWindow[] {
  // An unread value has no percent to show; the line never makes one up.
  return planMeterWindows(windows, now).filter((window) => Number.isFinite(window.usedPercent)).map((window) => {
    const kind = windowKind(window.id, window.windowMinutes);
    return { id: window.id, kind: kind === "session" ? "session" : kind === "weekly" ? "week" : "other",
      usedPercent: window.usedPercent, resetsAt: window.resetsAt ?? null, windowMinutes: window.windowMinutes ?? null };
  });
}

export function lineFacts(windows: UsageBoardWindow[], coverage: UsageBoardAccount["coverage"], t: Translate) {
  return windowFacts({ windows, coverage } as Pick<UsageBoardAccount, "windows" | "coverage"> as UsageBoardAccount, t);
}

/**
 * Open state for a line's quick view; Alt+U reaches it through App's `orbit:usage-key` event, never a module listener.
 * The view is open for one identity: a new bot, task or engine reads as shut on its first render, while the line itself stays
 * mounted so its board subscription (and the cache behind it) carries over without a read.
 */
export function useQuickToggle(quick: boolean, identity: string) {
  const [openFor, setOpenFor] = useState<string | null>(null);
  if (openFor !== null && (openFor !== identity || !quick)) setOpenFor(null);
  const open = openFor === identity;
  const setOpen = (next: boolean) => {
    if (next && !open) trackButton("usage-open", "quick", "ok");
    setOpenFor(next ? identity : null);
  };
  useEffect(() => {
    if (!quick) return;
    const key = (event: Event) => {
      if (event.defaultPrevented) return;
      if (open) { setOpen(false); return; }
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("orbit:usage-key", key);
    return () => window.removeEventListener("orbit:usage-key", key);
  }, [quick, open, identity]); // eslint-disable-line react-hooks/exhaustive-deps
  return [open && quick, setOpen] as const;
}

export function ChatPlanMeters(props: ChatPlanMetersProps) {
  return props.instanceId ? <BoardMeter {...props} instanceId={props.instanceId} /> : <TodayMeter {...props} />;
}

function TodayMeter({ windows, now, onOpenUsage }: ChatPlanMetersProps) {
  // Decide visibility without the clock; chats without windows never subscribe to a tick.
  if (todayWindows(windows, now ?? Date.now()).length === 0) return null;
  return <MeterLine windows={windows} now={now} onOpen={onOpenUsage} />;
}

function BoardMeter({ windows: reported, poolWindows, model: chosen, instanceId, identity = instanceId, hidden, now, onOpenUsage }: ChatPlanMetersProps & { instanceId: string }) {
  const { state } = useStore(["instances", "config"]);
  const model = chosen ?? state.instances.find((instance) => instance.instanceId === instanceId)?.models?.default ?? "";
  const windows = reported && modelWindows({ windows: reported, poolWindows }, model);
  const board = useUsageBoard();
  const target = meterTarget(board.board, state.instances, instanceId, board.status, identity);
  const at = now ?? Date.now();
  const keyMode = target?.engine.engine === "gemini" && state.config?.gemini?.chatAuth === "key";
  if (meterWindows(target, windows, at, model).length === 0 && !offKey(target)) return null;
  return <MeterLine windows={windows} model={model} now={now} onOpen={onOpenUsage} identity={identity} hidden={hidden} target={target} board={board} keyMode={keyMode} />;
}

function MeterLine({ windows, model = "", now, onOpen, identity = "", hidden, target, board, keyMode }: {
  windows: RateLimitWindow[] | undefined; model?: string; now?: number; onOpen: () => void; identity?: string; hidden?: boolean;
  target?: MeterTarget | null; board?: ReturnType<typeof useUsageBoard>; keyMode?: boolean;
}) {
  const { t } = useI18n();
  const tick = useVisibleClock();
  const clock = now ?? tick;
  const button = useRef<HTMLButtonElement>(null);
  const off = offKey(target, keyMode);
  const shown = meterWindows(target ?? null, windows, clock, model);
  const quick = Boolean(!hidden && target && board?.board && (shown.length > 0 || off));
  const [open, setOpen] = useQuickToggle(quick, identity);
  if (shown.length === 0 && !off) return null;
  return (
    <div className="shrink-0 pb-1">
      <button ref={button} type="button" data-usage-meter="" onClick={quick ? () => { if (!open) trackScreen("usage-quick"); setOpen(!open); } : onOpen}
        aria-expanded={quick ? open : undefined} aria-haspopup={quick ? "dialog" : undefined}
        title={open ? undefined : t("settings.section.usage")} data-tip-key={open ? undefined : shortcutLabel("usage")}
        aria-label={quick && target ? t("usage.chat.openAria", { name: engineName(target.engine.engine) }) : t("usage.limits.openAria")} className="usage-chat-button w-full cursor-pointer text-left">
        {off && target ? <span className={cn("flex min-w-0 items-center gap-x-2 px-4 text-[12px]", target.account.trialEnded && "flex-wrap")}>
          <span data-meter-name="" className="min-w-0 truncate text-ink-secondary">{target.engine.accounts.length > 1 ? target.account.name : engineName(target.engine.engine)}</span>
          <span data-meter-off="" className={target.account.trialEnded ? "flex min-w-0 items-center gap-1.5 text-warning" : "flex shrink-0 items-center gap-1.5 whitespace-nowrap text-warning"}>
            <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />{t(off)}
          </span>
        </span> : <span className="usage-chat-windows" data-windows={shown.length}>
          {barSlots(target?.engine.engine ?? "", { windows: shown }, t).map((slot) => <WindowBar key={`${target?.account.id ?? "today"}:${slot.key}`} slot={slot} now={clock} t={t} chat />)}
        </span>}
      </button>
      <Presence open={Boolean(open && target && board?.board)}>
        {(closing) => target && board?.board && <UsageQuickView engine={target.engine} account={target.account} board={board.board} state={board} anchor={button} onClose={() => setOpen(false)} closing={closing} />}
      </Presence>
    </div>
  );
}
