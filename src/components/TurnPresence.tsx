// Left-edge tail: mascot looks around while it works, with a live activity
// sheen beside it. Once reply text shows, it docks in that reply's action
// strip instead, and fades out there when the turn ends.
import { cloneElement, Component, isValidElement, useEffect, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { termElapsed } from "@/lib/terminal-skin";
import { onStep, type StepClock } from "@/lib/turn-origin";
import { SwitchModelAction } from "@/lib/no-reply-switch";
import { shownModelSelection } from "@/state/store-transforms";
import type { Bot, InstanceInfo, Message, TeamBot } from "@/state/store-types";
import { BotAvatar, RoomBotAvatar, type BotAvatarProps } from "./Avatar";
import { OrbitMark, OrbitRingFrame } from "./OrbitRing";
import { ProviderBrandMark } from "./ProviderIcons";

/** One bad markdown node must not white-screen the app — the bubble
 * degrades to plain text instead. Partial fence runs make this the rule
 * rather than the exception while streaming, so new text resets the trip:
 * every delta retries the render instead of sticking on the first bad one. */
export class MessageBoundary extends Component<{ children: ReactNode; fallbackText: string }, { failed: boolean; text: string }> {
  state = { failed: false, text: this.props.fallbackText };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  static getDerivedStateFromProps(
    props: { children: ReactNode; fallbackText: string },
    state: { failed: boolean; text: string },
  ) {
    if (props.fallbackText !== state.text) return { failed: false, text: props.fallbackText };
    return null;
  }
  render() {
    if (this.state.failed) {
      return (
        <div className="w-fit max-w-[min(42rem,78%)] rounded-2xl bg-card px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-ink">
          {this.props.fallbackText}
        </div>
      );
    }
    return this.props.children;
  }
}

export type ReplyDock = { slot: string; live: boolean; avatar: ReactNode; driverKind?: string; label: string; since?: StepClock; quiet?: boolean; wrap?: boolean; onSwitch?: () => void };

export function roomTurnDriver(bot: Bot | TeamBot | Message["from"], instances: InstanceInfo[]) {
  if (!bot) return;
  if ("modelSelection" in bot) {
    const { instanceId } = shownModelSelection(bot);
    return instances.find((instance) => instance.instanceId === instanceId)?.driverKind;
  }
  return "model" in bot ? bot.model?.kind : undefined;
}

const legacyParents = new WeakMap<Message[], Map<Message, string>>();

// The parent identifies a reply slot before the server assigns its message id.
export function replySlot(threadId: string, message: Message, transcript: Message[]) {
  // null is a chat's first row: the row drawn above it may be a line sorted there, whose reply owns that slot
  if (message.parentId !== undefined) return `reply:${threadId}:${message.parentId ?? ""}`;
  let parents = legacyParents.get(transcript);
  if (!parents) {
    parents = new Map();
    for (let i = 0; i < transcript.length; i++) {
      const row = transcript[i];
      if (!parents.has(row)) parents.set(row, transcript[i - 1]?.id ?? "");
    }
    legacyParents.set(transcript, parents);
  }
  return `reply:${threadId}:${parents.get(message) ?? ""}`;
}

// A live reply moved under a row landing mid-turn (your send, a launch) keeps the key it mounted with, through its settle.
export function useReplyKeys(liveSlot: string | null) {
  const [keys, setKeys] = useState<{ live: string | null; moved: Map<string, string[]> }>({ live: null, moved: new Map() });
  if (liveSlot !== keys.live) {
    // the whole chain, not one key: a reply whose first key a settled row took rendered on a later one
    const moved = liveSlot && keys.live ? new Map(keys.moved).set(liveSlot, [...(keys.moved.get(keys.live) ?? []), keys.live]) : keys.moved;
    setKeys({ live: liveSlot, moved });
  }
  // the slot a moved reply leaves keeps its key for that reply's settle; a quick answer landing there must not take it
  return (slot: string, taken: Set<string>, row: Message) => [...(row.quick?.state === "answer" ? [] : keys.moved.get(slot) ?? []), slot].find((key) => !taken.has(key));
}

/** Docks in the streaming reply, and only keeps a finished one to fade out.
 * A live dock after the buffer clears hides that reply's actions and sits on its time. */
export function useReplyDock(liveSlot: string | null, tailSlot: string | null, waiting: boolean) {
  const [dock, setDock] = useState<{ slot: string; live: boolean } | null>(null);
  const next = liveSlot
    ? { slot: liveSlot, live: true }
    : dock && dock.slot === tailSlot && !waiting
      ? { slot: dock.slot, live: false }
      : null;
  // Render-phase setState: React re-renders at once with the new dock.
  if (next?.slot !== dock?.slot || next?.live !== dock?.live) setDock(next);
  return next;
}

export function TurnPresence({
  avatar,
  driverKind,
  visible,
  docked = false,
  label = "Thinking",
  instant = false,
  quiet = false,
  wrap = false,
  since,
  onSwitch,
}: {
  avatar: ReactNode;
  driverKind?: string;
  visible: boolean;
  /** The mascot moved under live reply text: leave at once, no exit fade. */
  docked?: boolean;
  label?: string;
  /** Reply text is arriving: the label changes without the hold. */
  instant?: boolean;
  /** Label changes that screen readers should not hear again. */
  quiet?: boolean;
  /** A second line instead of an ellipsis when the label does not fit. */
  wrap?: boolean;
  /** The latest step of the turn this line stands for. */
  since?: StepClock;
  onSwitch?: () => void;
}) {
  const terminal = isTerminalSkin(useSkin());
  const [wasVisible, setWasVisible] = useState(visible);
  const [fading, setFading] = useState(false);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    setFading(!visible && !docked);
  }

  useEffect(() => {
    if (!fading) return;
    const timer = setTimeout(() => setFading(false), 280);
    return () => clearTimeout(timer);
  }, [fading]);

  if (docked || (!visible && !fading)) return null;
  return (
    <div className="turn-presence flex flex-col items-start">
      <div data-turn-mascot className={cn("flex max-w-full items-center gap-2", terminal ? "text-[14px]" : "text-[13px]", visible ? "turn-mascot-in" : "turn-mascot-out")}>
        {terminal ? <TermGlyph driverKind={driverKind} ring={visible} /> : ringFace(avatar, visible)}
        {visible ? <WorkingLabel label={label} instant={instant} quiet={quiet} wrap={wrap} /> : null}
        {visible && onSwitch ? <SwitchModelAction onClick={onSwitch} /> : null}
        {visible && since ? <Elapsed since={since} /> : null}
      </div>
    </div>
  );
}

/** True while the docked mascot is live or still fading out. */
export function useDockFade(live: boolean): boolean {
  const [gone, setGone] = useState(!live);
  if (live && gone) setGone(false);

  useEffect(() => {
    if (live) return;
    const timer = setTimeout(() => setGone(true), 280);
    return () => clearTimeout(timer);
  }, [live]);

  return !gone;
}

/** The mascot docked in a live reply's action strip. It fades out in place
 * when the turn ends, so the reply's own actions take the strip unmoved. */
export function DockedPresence({ avatar, driverKind, label, live, since, quiet, wrap, onSwitch, className }: Omit<ReplyDock, "slot"> & { className?: string }) {
  const terminal = isTerminalSkin(useSkin());
  if (!useDockFade(live)) return null;
  return (
    <div
      data-turn-mascot
      aria-hidden={!live}
      className={cn("turn-mascot-docked pointer-events-none flex w-max max-w-[min(20rem,calc(100vw-4rem))] items-center gap-1.5", terminal ? "text-[14px]" : "text-[13px]", live ? "turn-mascot-in" : "turn-mascot-out", className)}
    >
      {terminal ? <TermGlyph driverKind={driverKind} ring={live} /> : ringFace(avatar, live)}
      {live ? <WorkingLabel label={label} quiet={quiet} wrap={wrap} /> : null}
      {live && onSwitch ? <SwitchModelAction onClick={onSwitch} /> : null}
      {live && since ? <Elapsed since={since} /> : null}
    </div>
  );
}

function ringFace(avatar: ReactNode, on: boolean): ReactNode {
  if (isValidElement<BotAvatarProps>(avatar) && (avatar.type === BotAvatar || avatar.type === RoomBotAvatar)) {
    return cloneElement(avatar, { orbitRing: on });
  }
  if (!on) return avatar;
  return <OrbitMark>{avatar}</OrbitMark>;
}

function TermGlyph({ driverKind, ring }: { driverKind?: string; ring: boolean }) {
  if (!driverKind) {
    const glyph = <span aria-hidden="true" className="term-blink text-[15px] leading-none text-accent">✽</span>;
    return ring ? <OrbitMark>{glyph}</OrbitMark> : glyph;
  }
  const mark = (
    <span aria-hidden="true" className="term-blink size-[15px] text-accent">
      <ProviderBrandMark driverKind={driverKind} size={15} />
    </span>
  );
  // Reserve the glyph's advance for the label, but size the ring from the icon.
  return (
    <span aria-hidden="true" className="relative shrink-0 text-[15px] leading-none before:invisible before:content-['✽']">
      <span className="absolute top-0 right-1.5 flex">
        {ring ? <OrbitRingFrame hole style={{ inset: -10 }}>{mark}</OrbitRingFrame> : mark}
      </span>
    </span>
  );
}

const ELAPSED_FROM_MS = 3000;

/** The time since the latest step. A short step shows no number, only its room, so the line holds still when one comes. */
function Elapsed({ since }: { since: StepClock }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    // Ticks as the step's own seconds turn: a tick of any other phase shows each late, and one that drifts skips some.
    const tick = () => {
      clearTimeout(timer);
      const at = Date.now();
      if (document.visibilityState === "visible") setNow(at);
      timer = setTimeout(tick, 1000 - (Math.max(0, at - since()) % 1000));
    };
    tick();
    document.addEventListener("visibilitychange", tick);
    const stopSteps = onStep(tick);
    return () => {
      stopSteps();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [since]);
  const ms = now - since();
  return <span className="min-w-[4ch] shrink-0 text-[13px] leading-none whitespace-nowrap text-ink-secondary tabular-nums">{ms >= ELAPSED_FROM_MS ? `(${termElapsed(ms)})` : null}</span>;
}

const STAGE_HOLD_MS = 1000;

/** A fast tool loop flips the stage several times a second; each label keeps the screen for STAGE_HOLD_MS. The no-reply hint never holds: an engine event drops it at once. */
function useHeldLabel(label: string, instant: boolean, hint: boolean): string {
  const stamp = () => ({ label, at: hint ? 0 : Date.now() });
  const [held, setHeld] = useState(stamp);
  const holding = label !== held.label && !instant && Date.now() - held.at < STAGE_HOLD_MS;
  if (label !== held.label && !holding) setHeld(stamp());
  useEffect(() => {
    if (!holding) return;
    // The timer captures no props: it only wakes the render, which stamps from the current ones.
    const timer = setTimeout(() => setHeld((shown) => ({ ...shown })), held.at + STAGE_HOLD_MS - Date.now());
    return () => clearTimeout(timer);
  }, [holding, held]);
  return holding ? held.label : label;
}

function WorkingLabel({ label: stage, instant = false, quiet = false, wrap = false }: { label: string; instant?: boolean; quiet?: boolean; wrap?: boolean }) {
  const label = useHeldLabel(stage, instant, wrap);
  return (
    <span className={cn("thinking-shimmer min-w-0 text-[13px]", wrap ? "leading-snug" : "leading-none whitespace-nowrap text-ellipsis")} aria-live={quiet ? "off" : "polite"}>
      {label}
      <span className="thinking-sheen" data-idle-hide aria-hidden="true">
        <span className="overflow-x-clip text-ellipsis">{label}</span>
      </span>
    </span>
  );
}
