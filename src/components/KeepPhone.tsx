import { useLayoutEffect, useReducer, useSyncExternalStore } from "react";
import { Ellipsis, Share, SquarePlus, X } from "lucide-react";
import { CARD_BUTTON } from "@/lib/button-style";
import { useI18n } from "@/lib/i18n";
import { closeInstall, installOffer } from "@/lib/notify";
import { needsYou } from "@/lib/open-question";
import { isNewReply } from "@/lib/shown-message";
import type { Bot, Message } from "@/state/store";

const events = ["beforeinstallprompt", "appinstalled", "storage"];
function subscribe(fn: () => void) {
  events.forEach(name => window.addEventListener(name, fn));
  return () => events.forEach(name => window.removeEventListener(name, fn));
}

let anchor: string | undefined;
let stepsIn: string | undefined;

export default function KeepPhone({ bot, answer, streaming }: { bot: Bot; answer: Message; streaming: boolean }) {
  const { t } = useI18n();
  const offer = useSyncExternalStore(subscribe, installOffer);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const waiting = needsYou(bot);
  const steps = offer && stepsIn === bot.id;
  const line = offer && !stepsIn && !streaming && (!anchor || anchor === answer.id) && !bot.hidden && !bot.busy && !waiting.question && !waiting.request
    && isNewReply(answer) && !answer.stopped && !answer.placeholder && !answer.quick && !answer.importOffer && answer.replySource !== "partial_answer";
  useLayoutEffect(() => { if (line) anchor = answer.id; }, [line, answer.id]);
  if (!steps && !line) return null;

  const close = () => {
    closeInstall();
    redraw();
  };
  const add = async () => {
    const current = installOffer();
    if (!current) return;
    if (current === "ios") {
      stepsIn = bot.id;
      return redraw();
    }
    close();
    try { await current.prompt(); } catch { /* the browser withdrew its one-use prompt */ }
  };
  const more = /iPhone/.test(navigator.userAgent) && !/CriOS/.test(navigator.userAgent) && Number(/Version\/(\d+)/.exec(navigator.userAgent)?.[1]) >= 26;
  return (
    <div role="status" className="-mx-3 flex min-w-0 items-center before:flex-1 after:flex-1 in-data-rail-bar:after:min-w-6 pb-1 pt-2 text-[12.5px] leading-4 text-ink-secondary">
      <span className="inline-flex min-w-0 items-center rounded-lg border border-hairline/68 bg-app pl-3 pr-1">
        {steps ? (
          <span className="flex min-h-9 items-center py-1"><span>
            {t(more ? "chat.keepMore" : "chat.keepShare").split(/(\{more\}|\{share\})/).map((part, i, all) =>
              part === "{more}" ? <Ellipsis key={part} size={15} className={`${all[i - 1] ? "mx-1.5" : "mr-1.5"} inline align-[-3px] text-ink`} aria-hidden="true" /> :
              part === "{share}" ? <Share key={part} size={14} className={`${all[i - 1] ? "mx-1.5" : "mr-1.5"} inline align-[-3px] text-ink`} aria-hidden="true" /> : part.trim())}
          </span></span>
        ) : (
          <button type="button" className={`${CARD_BUTTON} -my-1 flex min-h-11 items-center gap-2 font-medium text-ink`} onClick={add}>
            <SquarePlus size={15} className="shrink-0" aria-hidden="true" />{t("chat.keepPhone")}
          </button>
        )}
        <button type="button" aria-label={t("reading.dismiss")} className="-my-1 ml-1 flex h-11 w-8 shrink-0 items-center justify-center rounded-md hover:text-ink" onClick={close}>
          <X size={14} aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
