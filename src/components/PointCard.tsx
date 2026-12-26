import { memo, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, ArrowUpRight, X } from "lucide-react";
import { composerEnterIntent } from "@/lib/composer-enter";
import { useI18n } from "@/lib/i18n";
import { EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import { copyNumbered } from "@/lib/selected-text";
import { BotAvatar } from "./Avatar";
import { ChatMarkdown } from "./ChatMarkdown";
import { MessageSurface } from "./MessageSurface";
import { MessageBoundary, TurnPresence } from "./TurnPresence";

function Face({ target, size }: { target: PointTarget; size: number }) {
  return target.photo
    ? <img src={target.photo} alt="" width={size} height={size} className="rounded-full object-cover" style={{ height: size }} />
    : <BotAvatar bot={target.profile} size={size} animated={false} />;
}

const Row = memo(function Row({ text, question, streaming, whole, icon }: PointRow & { icon?: string }) {
  const { t } = useI18n();
  return (
    <div data-orbit-message={question ? "user" : "bot"} className={question ? "flex items-center justify-end gap-2" : "flex"}>
      {icon && <img className="point-icon" src={icon} alt="" />}
      <div data-orbit-message-body className="min-w-0 max-w-full">
        <MessageSurface user={Boolean(question)}>
          {question ? text || t("pointAsk.screenshot") : (
            <MessageBoundary fallbackText={text}>
              <ChatMarkdown text={text} streaming={streaming} whole={whole} localLinks={false} reply />
            </MessageBoundary>
          )}
        </MessageSurface>
      </div>
    </div>
  );
});

export function PointCard({ target }: { target: PointTarget }) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const asking = useRef(false);
  const composing = useRef(false);
  const outgoing = useRef<{ text: string }>(undefined);
  const before = useRef<Keyframe | null>(null);
  const [draft, setDraft] = useState("");
  const [icon, setIcon] = useState<string>();
  const [error, setError] = useState<"captureError" | "sendError">();
  const [pending, setPending] = useState<{ text: string }>();
  const [chat, setChat] = useState<PointChat>({ type: "chat", rows: [] });
  // Only the first question carries the screenshot, so only it can go without words.
  const first = !chat.rows.length;
  const expanded = Boolean(pending || !first);
  const blocked = Boolean(pending || (!first && !draft.trim()) || error === "captureError");

  function resize() {
    const { offsetWidth: width, offsetHeight: height } = panel.current!;
    window.point.size({ width, height });
  }

  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") window.point.close();
    };
    // The see-through edge around the box belongs to its window, so a click there never blurs it.
    const beside = (event: PointerEvent) => {
      if (!event.composedPath().includes(panel.current!)) window.point.close();
    };
    window.addEventListener("keydown", escape);
    window.addEventListener("pointerdown", beside);
    const stop = window.point.watch(update => {
      if (update.type === "icon") {
        setIcon("data:image/png;base64," + update.icon);
      } else if (update.type === "chat") {
        setChat(update);
      } else if (update.type === "accepted") {
        const text = outgoing.current!.text.trim();
        outgoing.current = undefined;
        setPending(undefined);
        setChat(prev => ({ ...prev, rows: [...prev.rows, { id: update.sendId, question: true, text }] }));
      } else {
        setError(update.type);
        if (outgoing.current) setDraft(outgoing.current.text);
        outgoing.current = undefined;
        setPending(undefined);
      }
    });
    const observer = new ResizeObserver(() => {
      if (!panel.current!.hasAttribute("data-expanded")) resize();
    });
    observer.observe(panel.current!);
    return () => {
      stop();
      observer.disconnect();
      window.removeEventListener("keydown", escape);
      window.removeEventListener("pointerdown", beside);
    };
  }, []);

  useLayoutEffect(() => {
    const field = input.current!;
    const entry = field.parentElement!;
    entry.removeAttribute("data-tall");
    if (field.scrollHeight > 28) entry.setAttribute("data-tall", "");
    if (pending || error) field.focus({ preventScroll: true });
  }, [draft, pending, error]);

  useLayoutEffect(() => {
    if (!expanded || !before.current) return;
    const pill = before.current;
    before.current = null;
    // The window takes the card's full size at once, or its edge would trail behind the growing card.
    resize();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const { width } = getComputedStyle(log.current!.querySelector("[data-orbit-message-body]")!);
    const motion = { duration: MOTION_LARGE_MS, easing: EASE_STANDARD };
    panel.current!.animate([pill, {}], motion);
    // Until the card has its size, any question looks too long for it and would wrap twice.
    log.current!.animate({ overflow: ["hidden", "hidden"], "--point-line": [width, width] }, motion);
  }, [expanded]);

  useLayoutEffect(() => {
    const list = log.current;
    if (!list) return;
    const box = panel.current!;
    const follow = () => { if (pinned.current) list.scrollTop = list.scrollHeight; };
    // The window is cut to the taller box before the box grows, or its new edge would be drawn outside the cut.
    const fit = () => {
      if (asking.current) return;
      const height = box.offsetHeight - list.clientHeight + list.scrollHeight;
      if (height <= box.offsetHeight) return follow();
      asking.current = true;
      void window.point.grow(height).then(granted => {
        asking.current = false;
        box.style.setProperty("--point-height", granted + "px");
        box.toggleAttribute("data-full", granted < height);
        follow();
      });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(list);
    observer.observe(list.firstElementChild!);
    return () => observer.disconnect();
  }, [chat, pending]);

  function submit() {
    if (blocked || composing.current || outgoing.current) return;
    if (!expanded) {
      const { width, height, padding, borderRadius, backgroundColor } = getComputedStyle(panel.current!);
      before.current = { width, height, padding, borderRadius, backgroundColor };
    }
    pinned.current = true;
    outgoing.current = { text: draft };
    setPending(outgoing.current);
    setDraft("");
    setError(undefined);
    window.point.submit(draft.trim());
  }

  const working = pending ? t("activity.preparing") : chat.working;
  return (
    <main ref={panel} data-expanded={expanded || undefined} aria-label={target.title}>
      {expanded && (
        <>
          <header>
            <button aria-label={t("show.close")} onClick={() => window.point.close()}><X size={17} /></button>
            <div className="point-name">
              <Face target={target} size={23} />
              <span className="truncate">{target.name}</span>
            </div>
            <button title={t("pointAsk.open")} aria-label={t("pointAsk.open")} onClick={() => window.point.open()}>
              <ArrowUpRight size={18} />
            </button>
          </header>
          <div
            className="point-history" ref={log} role="log"
            onCopy={copyNumbered}
            onScroll={event => {
              const list = event.currentTarget;
              pinned.current = list.scrollHeight - list.clientHeight - list.scrollTop < 20;
            }}
          >
            <div className="flex min-h-full flex-col justify-end gap-3">
              {chat.rows.map((row, i) => <Row key={row.id} {...row} icon={!i ? icon : undefined} />)}
              {pending && <Row id="pending" text={pending.text.trim()} question icon={first ? icon : undefined} />}
              {working && <TurnPresence visible avatar={<Face target={target} size={28} />} label={working} />}
            </div>
          </div>
          {chat.needs && (
            <button className="point-handoff" onClick={() => window.point.open()}>
              <span className="truncate">{t(chat.needs === "approval" ? "pointAsk.approval" : "pointAsk.choice")}</span>
              <span className="shrink-0 text-accent-text">{t("pointAsk.open")}</span>
            </button>
          )}
        </>
      )}
      <div className="point-entry">
        <div className="point-face"><Face target={target} size={28} /></div>
        <textarea
          ref={input} autoFocus rows={1} value={draft} readOnly={Boolean(pending)}
          aria-label={target.placeholder} placeholder={target.placeholder}
          onChange={event => setDraft(event.target.value)}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={event => {
            const intent = composerEnterIntent(event, { composing: composing.current || event.nativeEvent.isComposing, justEnded: false });
            if (intent !== "send" && intent !== "send-after") return;
            event.preventDefault();
            if (!event.repeat) submit();
          }}
        />
        <button disabled={blocked} aria-label={t("composer.send")} onClick={submit}>
          <ArrowUp size={19} strokeWidth={2.5} />
        </button>
      </div>
      {error && <div role="alert">{t(error === "sendError" ? "pointAsk.sendError" : "pointAsk.captureError")}</div>}
    </main>
  );
}
