import { useEffect, useState } from "react";
import { localeTag, useI18n } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { trackFeature } from "@/lib/usage-stats";
import { api } from "@/state/store";
import { Fold } from "./Fold";
import { ROW_BUTTON } from "./SettingsPrimitives";

type Source = { source: string; facts: string[]; date?: string };
type Found = { sources: string[]; notes: number };
type Review = { groups: { source: string; facts: string[] }[]; found: number; hidden: number; left: number };
export type LocalNotesSaved = { sources: Source[]; note: { text: string; ok: boolean } };

/** Import Memory's offer of the notes another AI tool keeps on this PC (Claude Code's auto memory). Finding them opens no file;
 * Import reads them for review, and Add to Memory saves each tool's lines the way a paste is saved. */
export function LocalNotesRow({ onSaved }: { onSaved: (saved: LocalNotesSaved) => void }) {
  const { t, locale } = useI18n();
  const [found, setFound] = useState<Found | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    let gone = false;
    void api("/api/about-you/local").then((body: Found) => {
      if (!gone && Array.isArray(body?.sources) && body.notes > 0) setFound(body);
    }).catch(() => {});
    return () => {
      gone = true;
    };
  }, []);

  if (!found) return null;
  // lines past what one tool may bring: a second tap adds none of them, so the row says they were left out
  const leftText = (count: number) => (count === 1 ? t("aboutYou.localLeftOne") : t("aboutYou.localLeft", { count }));
  const names = (list: string[]) => new Intl.ListFormat(localeTag(locale), { type: "conjunction" }).format(list);

  const read = async () => {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      const body: Review = await api("/api/about-you/local", { method: "POST" });
      if (body.groups.length) setReview(body);
      else setNote([body.left ? leftText(body.left) : t(body.found ? "aboutYou.nothingNew" : "aboutYou.localNone"), body.hidden ? t("aboutYou.hidden", { count: body.hidden }) : ""].filter(Boolean).join(" "));
    } catch {
      setNote(t("aboutYou.loadFailed"));
    } finally {
      setBusy(false);
    }
  };

  // one save per tool, each with its own Source line, so each shows and is removed as its own row
  const save = async () => {
    if (!review || busy) return;
    setBusy(true);
    let added = 0;
    let sources: Source[] | null = null;
    try {
      for (const { source, facts } of review.groups) {
        const body = await api("/api/about-you", { method: "POST", body: JSON.stringify({ text: `${facts.map((fact) => `- ${fact}`).join("\n")}\nSource: ${source}` }) });
        added += body.added;
        sources = body.sources;
      }
      trackFeature("memory.import");
      setReview(null);
      onSaved({ sources: sources!, note: added ? { text: t("aboutYou.success", { source: names(review.groups.map(({ source }) => source)) }), ok: true } : { text: t("aboutYou.nothingNew"), ok: false } });
    } catch {
      // a tool saved before the failure stays saved, so the list is shown and the note does not say nothing changed
      if (sources) {
        setReview(null);
        onSaved({ sources, note: { text: t("aboutYou.unconfirmed"), ok: false } });
      } else setNote(t("aboutYou.failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-local-notes className="mb-4 rounded-lg border border-hairline/40 bg-raised px-3 py-2.5">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-ink">{t("aboutYou.localFound", { tools: names(found.sources) })}</div>
          <div className="text-[12px] text-ink-secondary">{found.notes === 1 ? t("aboutYou.localNoteOne") : t("aboutYou.localNotes", { count: found.notes })}</div>
        </div>
        <button onClick={() => void read()} disabled={busy || Boolean(review)} className={cn(ROW_BUTTON, "text-ink")}>{t("aboutYou.localImport")}</button>
      </div>
      {note && <div role="status" className="mt-2 text-[13px] text-ink">{note}</div>}
      <Fold open={Boolean(review)}>
        {review && (
          <div className="mt-3 border-t border-hairline/40 pt-3">
            <div className="text-[12.5px] text-ink-secondary">{t("aboutYou.localReview")}</div>
            <div className="mt-2 flex max-h-[240px] flex-col gap-3 overflow-y-auto">
              {review.groups.map(({ source, facts }) => (
                <div key={source} data-local-notes-source={source}>
                  <div className="text-[13px] font-medium text-ink">
                    {t("aboutYou.from", { source })} <span className="font-normal text-ink-secondary">· {facts.length === 1 ? t("aboutYou.factOne") : t("aboutYou.facts", { count: facts.length })}</span>
                  </div>
                  <ul className="mt-1 flex flex-col gap-1 text-[13px] leading-relaxed text-ink">
                    {facts.map((fact, index) => <li key={index} className="[overflow-wrap:anywhere]">{fact}</li>)}
                  </ul>
                </div>
              ))}
            </div>
            {review.hidden > 0 && <div className="mt-2 text-[12.5px] text-ink-secondary">{t("aboutYou.hidden", { count: review.hidden })}</div>}
            {review.left > 0 && <div className="mt-2 text-[12.5px] text-ink-secondary">{leftText(review.left)}</div>}
            <div className="mt-3 flex justify-end gap-2">
              <button onClick={() => setReview(null)} disabled={busy} className={cn(ROW_BUTTON, "text-ink")}>{t("aboutYou.cancel")}</button>
              <button onClick={() => void save()} disabled={busy} className={cn(ROW_BUTTON, "text-ink")}>{t("aboutYou.add")}</button>
            </div>
          </div>
        )}
      </Fold>
    </div>
  );
}
