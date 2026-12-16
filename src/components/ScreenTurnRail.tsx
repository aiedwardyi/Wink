import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { messageList, screenTimeline, watchPosition } from "@/lib/screen-timeline";
import { visibleMessages, type Bot } from "@/state/store";
import { TurnRail } from "./TurnRail";

type Props = { doc: Document; bot: Bot; threadId: string; shown?: boolean; hidden?: boolean };

export function ScreenTurnRail({ doc, bot, threadId, shown = true, hidden }: Props) {
  const [list, setList] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (hidden) return;
    // The editor can load first. An empty thread gets its list with its first reply.
    const check = () => {
      if (!list) setList(messageList(doc));
      else if (!list.isConnected || list.ownerDocument !== doc) setList(null);
    };
    const observer = new MutationObserver(check);
    observer.observe(doc.body, { childList: true, subtree: true });
    check();
    return () => observer.disconnect();
  }, [doc, list, hidden]);

  return list && <Attached list={list} bot={bot} threadId={threadId} shown={shown} hidden={hidden} />;
}

function Attached({ list, bot, threadId, shown, hidden }: Omit<Props, "doc"> & { list: HTMLDivElement }) {
  const zone = useRef<HTMLDivElement>(null);
  const scrollRef = useMemo(() => ({ current: list }), [list]);
  const page = useMemo(() => screenTimeline(list, threadId), [list, threadId]);
  const [tall, setTall] = useState(false);
  const [following, setFollowing] = useState(true);
  const [latest, setLatest] = useState(false);
  const railShown = tall || bot.hasMore;
  useLayoutEffect(() => hidden ? undefined : watchPosition(list), [list, hidden]);
  // Covering the chat hides the controls. Keep the same scrollbar width
  // until the rail actually detaches from the active conversation.
  useLayoutEffect(() => {
    if (!railShown) return;
    list.setAttribute("data-rail-bar", "");
    return () => list.removeAttribute("data-rail-bar");
  }, [list, railShown]);

  useLayoutEffect(() => {
    if (hidden) return;
    const doc = list.ownerDocument;
    const el = zone.current!;
    const composer = doc.querySelector("[data-chat-composer-main-surface]");
    const measure = () => {
      const rect = list.getBoundingClientRect();
      // The page scrolls behind the floating message box.
      const bottom = Math.min(rect.bottom, composer?.getBoundingClientRect().top ?? rect.bottom);
      Object.assign(el.style, { top: rect.top + "px", left: rect.left + "px", width: rect.width + "px",
        height: Math.max(0, bottom - rect.top) + "px" });
      setTall(list.scrollHeight > list.clientHeight * 3);
    };
    const follow = () => setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop <= 1);
    const pill = () => setLatest(!!doc.querySelector("[data-scroll-to-end]"));
    let frame = 0;
    const resize = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    resize.observe(list);
    if (composer) resize.observe(composer);
    if (list.firstElementChild) resize.observe(list.firstElementChild);
    const observer = new MutationObserver(pill);
    observer.observe(doc.body, { childList: true, subtree: true });
    list.addEventListener("scroll", follow, { passive: true });
    doc.addEventListener("wink:jump", page.cancel);
    list.addEventListener("wheel", page.cancel, { passive: true });
    list.addEventListener("pointerdown", page.cancel);
    list.addEventListener("touchstart", page.cancel, { passive: true });
    measure();
    follow();
    pill();
    return () => {
      page.cancel();
      cancelAnimationFrame(frame);
      resize.disconnect();
      observer.disconnect();
      list.removeEventListener("scroll", follow);
      doc.removeEventListener("wink:jump", page.cancel);
      list.removeEventListener("wheel", page.cancel);
      list.removeEventListener("pointerdown", page.cancel);
      list.removeEventListener("touchstart", page.cancel);
    };
  }, [list, page, hidden]);

  if (hidden) return null;
  return <div ref={zone} className="pointer-events-none absolute col-start-1 row-start-3">
    {shown && railShown && <TurnRail
      threadId={bot.threadId} messages={visibleMessages(bot)} scrollRef={scrollRef} page={page}
      following={following} enabled latestShown={latest}
      onJump={id => { list.ownerDocument.dispatchEvent(new Event("wink:jump")); page.jump(id); }}
      onLatest={() => { list.ownerDocument.dispatchEvent(new Event("wink:jump")); page.latest(); }}
      onWheel={deltaY => list.dispatchEvent(new WheelEvent("wheel", { deltaY }))}
    />}
  </div>;
}
