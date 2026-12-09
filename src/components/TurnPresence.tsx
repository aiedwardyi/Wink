// Left-edge tail: mascot looks around while it works, with a live activity
// sheen beside it. Once reply text shows, it docks in that reply's action
// strip instead, and fades out there when the turn ends.
import { cloneElement, Component, isValidElement, useEffect, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { termElapsed } from "@/lib/terminal-skin";
import { SwitchModelAction } from "@/lib/no-reply-switch";
import type { Message } from "@/state/store";
import { BotAvatar, RoomBotAvatar, type BotAvatarProps } from "./Avatar";
import { OrbitMark } from "./OrbitRing";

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

export type ReplyDock = { slot: string; live: boolean; avatar: ReactNode; label: string; since?: number; quiet?: boolean; wrap?: boolean; onSwitch?: () => void };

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
  const [keys, setKeys] = useState<{ live: string | null; key: string; moved: Map<string, string> }>({ live: null, key: "", moved: new Map() });
  if (liveSlot !== keys.live) {
    const carried = liveSlot && keys.live;
    const key = carried ? keys.key : liveSlot ?? "";
    const moved = carried ? new Map(keys.moved) : keys.moved;
    if (carried) {
      // the slot it leaves goes to the row landing there (a quick answer), which must not take the carried key
      if (moved.get(keys.live!) === key) moved.delete(keys.live!);
      moved.set(liveSlot, key);
    }
    setKeys({ live: liveSlot, key, moved });
  }
  return (slot: string, taken: Set<string>) => [keys.moved.get(slot), slot].find((key) => key !== undefined && !taken.has(key));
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
  /** When the turn began; the label counts up from it. */
  since?: number;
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
        {terminal ? <TermGlyph ring={visible} /> : ringFace(avatar, visible)}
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
export function DockedPresence({ avatar, label, live, since, quiet, wrap, onSwitch, className }: Omit<ReplyDock, "slot"> & { className?: string }) {
  const terminal = isTerminalSkin(useSkin());
  if (!useDockFade(live)) return null;
  return (
    <div
      data-turn-mascot
      aria-hidden={!live}
      className={cn("turn-mascot-docked pointer-events-none flex w-max max-w-[min(20rem,calc(100vw-4rem))] items-center gap-1.5", terminal ? "text-[14px]" : "text-[13px]", live ? "turn-mascot-in" : "turn-mascot-out", className)}
    >
      {terminal ? <TermGlyph ring={live} /> : ringFace(avatar, live)}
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

function TermGlyph({ ring = false }: { ring?: boolean }) {
  const mark = (
    <span aria-hidden="true" className="term-blink text-[15px] leading-none text-accent">
      ✽
    </span>
  );
  if (!ring) return mark;
  return <OrbitMark>{mark}</OrbitMark>;
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    const timer = setInterval(tick, 1000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return <span className="shrink-0 text-[13px] leading-none whitespace-nowrap text-ink-secondary tabular-nums">({termElapsed(now - since)})</span>;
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
