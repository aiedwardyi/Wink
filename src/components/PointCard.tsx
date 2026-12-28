import { useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Users } from "lucide-react";
import { composerEnterIntent } from "@/lib/composer-enter";
import { useI18n } from "@/lib/i18n";
import { BotAvatar } from "./Avatar";

function Face({ target }: { target: PointTarget }) {
  if (target.groupId) return <Users size={24} className="text-ink-secondary" />;
  return target.photo
    ? <img src={target.photo} alt="" width={28} height={28} className="rounded-full object-cover" />
    : <BotAvatar bot={target.profile} size={28} animated={false} />;
}

export function PointCard({ target }: { target: PointTarget }) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const submitted = useRef(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<PointUpdate["type"]>();

  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (!submitted.current) window.point.close();
    };
    // The see-through edge around the box belongs to its window, so a click there never blurs it.
    const beside = (event: PointerEvent) => {
      if (!submitted.current && !event.composedPath().includes(panel.current!)) window.point.close();
    };
    window.addEventListener("keydown", escape);
    window.addEventListener("pointerdown", beside);
    const stop = window.point.watch(update => {
      submitted.current = false;
      panel.current!.style.visibility = "";
      if (update.draft !== undefined) setDraft(update.draft);
      setError(update.type);
    });
    const observer = new ResizeObserver(() => {
      const { offsetWidth: width, offsetHeight: height } = panel.current!;
      window.point.size({ width, height });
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
    if (error) field.focus({ preventScroll: true });
  }, [draft, error]);

  function submit() {
    if (error === "captureError" || composing.current || submitted.current) return;
    submitted.current = true;
    panel.current!.style.visibility = "hidden";
    window.point.submit(draft);
  }

  return (
    <main ref={panel} aria-label={target.title}>
      <div className="point-entry">
        <div className="point-face"><Face target={target} /></div>
        <textarea
          ref={input} autoFocus rows={1} value={draft}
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
        <button disabled={error === "captureError"} aria-label={t("composer.send")} onClick={submit}>
          <ArrowUp size={19} strokeWidth={2.5} />
        </button>
      </div>
      {error && <div role="alert">{t(error === "sendError" ? "pointAsk.sendError" : "pointAsk.captureError")}</div>}
    </main>
  );
}
