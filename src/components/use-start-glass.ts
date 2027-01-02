import { useEffect, useMemo, useRef } from "react";

import type { LocaleId } from "@/lib/i18n";
import { START_LINES, type StartLine } from "@/lib/start-flow";
import { createStage, type Stage } from "@/scenes/start-page/stage";
import { startWords } from "./start-words";

type OnRoom = (room: number, rest: number) => void;

export type StartGlass = {
  /** The one stage of the page and its cards, made when somebody first needs it. */
  stage(chat: HTMLElement, marks: SVGSVGElement[]): Stage;
  now(): Stage | null;
  hear(listener: OnRoom | null): void;
};

/** One glass goes from the page into the first card and back, so it belongs to neither. */
export function useStartGlass(locale: LocaleId, handheld: ReadonlySet<StartLine>): StartGlass {
  const made = useRef<Stage | null>(null);
  const listener = useRef<OnRoom | null>(null);
  useEffect(() => () => {
    made.current?.stop();
    made.current = null;
  }, [locale, handheld]);
  return useMemo(() => ({
    stage(chat, marks) {
      if (made.current) return made.current;
      const layer = document.createElement("div");
      layer.dataset.startGlass = "";
      layer.setAttribute("aria-hidden", "true");
      made.current = createStage({
        layer, chat, words: startWords(locale), marks,
        handheld: START_LINES.map((line) => handheld.has(line)),
        onRoom: (room, rest) => listener.current?.(room, rest),
      });
      void made.current.films();
      return made.current;
    },
    now: () => made.current,
    hear: (next) => { listener.current = next; },
  }), [locale, handheld]);
}
