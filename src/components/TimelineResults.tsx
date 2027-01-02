import { useLayoutEffect, useRef } from "react";
import { z } from "zod";

import { useI18n } from "@/lib/i18n";
import { observation } from "../../shared/pick-observation";
import { pickStamp } from "../../shared/timeline-time";
import "./TimelineResults.css";

export type Scope = "all" | "project";

export const actual = z.object({
  text: z.string().min(1),
  full: z.string().optional(),
  who: z.enum(["person", "check", "bot"]),
  at: z.number(),
  asExpected: z.boolean().optional(),
});

function Quote({ text, full = text }: { text: string; full?: string }) {
  const ref = useRef<HTMLQuoteElement>(null);
  useLayoutEffect(() => {
    const node = ref.current!;
    const words = observation(text) || text;
    const start = full.indexOf(words);
    const left = start > 0 ? "..." : "";
    const right = start >= 0 && start + words.length < full.length ? "..." : "";
    const fit = () => {
      const height = Math.ceil(parseFloat(getComputedStyle(node).lineHeight) * 3);
      const fits = (before: string, piece: string, after: string) => {
        node.textContent = before + (after ? piece.replace(/[,.，。]$/, "") : piece) + after;
        return !height || node.offsetHeight <= height;
      };
      if (fits(left, words, right)) return;
      const clauses = words.split(/(?<=[,.!?，。！？])\s+/);
      if (clauses.length > 1) {
        const last = clauses.at(-1)!;
        if (fits("...", last, right)) return;
        for (const part of clauses.slice(0, -1)) {
          if (fits(part === clauses[0] ? left : "...", part, "...")) return;
        }
      }
      const letters = [...words];
      let low = 0, high = letters.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        node.textContent = left + letters.slice(0, mid).join("") + "...";
        if (node.offsetHeight <= Math.ceil(height)) low = mid;
        else high = mid - 1;
      }
      const prefix = letters.slice(0, low).join("");
      const space = prefix.lastIndexOf(" ");
      fits(left, (space > 0 ? prefix.slice(0, space) : prefix).trimEnd(), "...");
    };
    fit();
    let width = node.offsetWidth;
    const resize = globalThis.ResizeObserver && new ResizeObserver(() => {
      if (node.offsetWidth === width) return;
      width = node.offsetWidth;
      fit();
    });
    resize?.observe(node);
    document.fonts?.addEventListener("loadingdone", fit);
    return () => {
      resize?.disconnect();
      document.fonts?.removeEventListener("loadingdone", fit);
    };
  }, [full, text]);
  return <q ref={ref} title={full} />;
}

const signs = {
  hit: "M3.4 8.5 6.6 11.6 12.6 4.9",
  miss: "M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5",
  unknown: "M4 8h.01M8 8h.01M12 8h.01",
};

export function PickResult({ expect, result, you }: { expect?: string; result?: z.infer<typeof actual>; you: string }) {
  const { t } = useI18n();
  const verdict = !result ? "unknown" : !expect || result.asExpected === undefined ? undefined : result.asExpected ? "hit" : "miss";
  const person = result?.who === "person";
  const who = person ? you.trim().split(/\s+/)[0] : t(result?.who === "check" ? "timeline.check" : "timeline.bot");
  return (
    <article className="timeline-result" data-result={verdict ?? "actual"}>
      <span className="timeline-result-rail" aria-hidden="true" />
      <div className="timeline-result-guess">
        <b>{t("timeline.expected")}</b>
        {expect || <span>{t("timeline.noGuess")}</span>}
      </div>
      {verdict ? (
        <svg className="timeline-result-mark" aria-hidden="true" viewBox="-6 -6 28 28">
          <path d={signs[verdict]} />
        </svg>
      ) : <span className="timeline-result-mark" aria-hidden="true" />}
      <div>
        <header>
          <b data-verdict={verdict}>{verdict ? t(`timeline.${verdict}`) : t("timeline.actual")}</b>
          {result && <span className="timeline-result-by"><span title={who}>{who}</span> · <time>{pickStamp(result.at).slice(11)}</time></span>}
        </header>
        {!result ? t("timeline.fillsIn") : person ? <Quote text={result.text} full={result.full} /> : result.text}
      </div>
    </article>
  );
}

/** All | This project, in the search bar: All first and on by default. */
export function ScopeToggle({ scope, onChange }: { scope: Scope; onChange: (next: Scope) => void }) {
  const { t } = useI18n();
  return (
    <span className="timeline-scope" role="group" aria-label={t("timeline.scope")}>
      {(["all", "project"] as const).map((each) => (
        <button key={each} type="button" aria-pressed={scope === each} onClick={() => onChange(each)}>{t(each === "all" ? "timeline.allProjects" : "timeline.thisProject")}</button>
      ))}
    </span>
  );
}

/** Desktop: the two lanes' names and counts, at the top of the sheet. */
export function LaneHead({ picks, results }: { picks: number; results: number }) {
  const { t } = useI18n();
  return (
    <div className="timeline-lane-head">
      <span className="timeline-lane-title"><b>{t("timeline.picks")}</b> <span className="timeline-lane-count">{picks}</span></span>
      <span className="timeline-lane-title"><b>{t("timeline.results")}</b> <span className="timeline-lane-count">{results}</span></span>
    </div>
  );
}
