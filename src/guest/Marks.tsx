import { SmilePlus } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { EXTENDED_REACTIONS } from "../../shared/reactions";
import type { VisitorAuthor } from "../../shared/visitors";
import { reactionIcon } from "@/lib/reaction-icons";
import { useDismiss } from "./dismiss";
import "./marks.css";
import type { Room } from "./room";
import { say } from "./words";

const Icon = ({ emoji, size }: { emoji: string; size: number }) => <img src={reactionIcon(emoji)} alt={emoji} width={size} height={size} draggable={false} />;

const nameOf = (by: VisitorAuthor, me: string) => (by.id === me ? say("you") : by.kind === "visitor" ? `${by.name} (${say("guest")})` : by.name);

/** What everybody reacted to a line with, and this guest's own way to. */
export function Marks({ lineId, room }: { lineId: string; room: Room }) {
  const marks = useSyncExternalStore(room.hear, () => room.now().feed.marks?.get(lineId));
  const [picking, setPicking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const byEmoji = new Map<string, VisitorAuthor[]>();
  for (const { emoji, by } of marks ?? []) byEmoji.set(emoji, [...(byEmoji.get(emoji) ?? []), by]);
  const mine = (emoji: string) => Boolean(byEmoji.get(emoji)?.some((by) => by.id === room.me));
  return (
    <div className="marks" data-none={!byEmoji.size || undefined} data-picking={picking || undefined}>
      {[...byEmoji].map(([emoji, by]) => {
        const names = by.map((each) => nameOf(each, room.me)).filter(Boolean).join(", ");
        return <button key={emoji} type="button" className="mark" aria-pressed={mine(emoji)} aria-label={`${emoji} ${by.length}: ${names}`} title={names} onClick={() => room.react(lineId, emoji)}><Icon emoji={emoji} size={17} /><span>{by.length}</span></button>;
      })}
      <button ref={button} type="button" className="mark mark-add" aria-label={say("react")} title={say("react")} aria-expanded={picking} onClick={() => setPicking(!picking)}><SmilePlus size={16} aria-hidden /></button>
      {picking && <Picker beside={button.current!} mine={mine} onPick={(emoji) => room.react(lineId, emoji)} onClose={() => setPicking(false)} />}
    </div>
  );
}

const EDGE = 8;

/** Outside the list of lines, which would cut it off. */
function Picker({ beside, mine, onPick, onClose }: { beside: HTMLElement; mine: (emoji: string) => boolean; onPick: (emoji: string) => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const picker = box.current!;
    const at = beside.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = picker;
    const below = at.bottom + EDGE;
    picker.style.top = `${below + height + EDGE < window.innerHeight ? below : Math.max(EDGE, at.top - height - EDGE)}px`;
    picker.style.left = `${Math.max(EDGE, Math.min(at.left, window.innerWidth - width - EDGE))}px`;
    picker.querySelector("button")!.focus({ preventScroll: true });
  }, [beside]);
  useDismiss(true, (at) => box.current?.contains(at) || beside.contains(at), (escape) => {
    onClose();
    if (escape) beside.focus();
  });
  useEffect(() => {
    const gone = () => close.current();
    document.addEventListener("scroll", gone, true);
    window.addEventListener("resize", gone);
    return () => {
      document.removeEventListener("scroll", gone, true);
      window.removeEventListener("resize", gone);
    };
  }, []);
  return createPortal(
    <div ref={box} className="mark-picker" role="group" aria-label={say("react")}>
      {EXTENDED_REACTIONS.map((emoji) => <button key={emoji} type="button" aria-pressed={mine(emoji)} aria-label={emoji} onClick={() => {
        onPick(emoji);
        onClose();
        beside.focus({ preventScroll: true });
      }}><Icon emoji={emoji} size={24} /></button>)}
    </div>,
    document.body,
  );
}
