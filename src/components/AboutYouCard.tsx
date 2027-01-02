import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { localeTag, useI18n } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { Presence } from "@/lib/use-presence";
import { useWhenBack } from "@/lib/use-when-back";
import { api, useConnected } from "@/state/store";
import { UNNAMED_SOURCE } from "../../shared/about-you-note";
import { ConfirmDialog } from "./ConfirmDialog";
import { Fold } from "./Fold";
import { ImportMemoryCard, type ImportDraft } from "./ImportMemoryCard";
import { Card, ROW_BUTTON, Section } from "./SettingsPrimitives";

type Source = { source: string; facts: string[]; date?: string };

let importDraft: ImportDraft = { text: "", pending: null };
const draftWatchers = new Set<() => void>();
const watchImportDraft = (watcher: () => void) => {
  draftWatchers.add(watcher);
  return () => void draftWatchers.delete(watcher);
};
const readImportDraft = () => importDraft;
function setImportDraft(change: Partial<ImportDraft>) {
  importDraft = { ...importDraft, ...change };
  for (const watcher of draftWatchers) watcher();
}
export const resetImportDraftForTest = () => setImportDraft({ text: "", pending: null });

/** Import Memory in Settings: the chat's card, open and for every bot, over what is saved already. */
export function AboutYouCard() {
  const { t, locale } = useI18n();
  const [sources, setSources] = useState<Source[] | null>(null);
  const draft = useSyncExternalStore(watchImportDraft, readImportDraft);
  const [open, setOpen] = useState<string | null>(null);
  // kept through the dialog's exit, so its title doesn't blank while it fades
  const [removing, setRemoving] = useState<Source | null>(null);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null);
  // only the newest request's list lands: an older answer would undo a newer change
  const listSeq = useRef(0);
  const gone = useRef(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const replaceSources = (list: Source[]) => {
    setSources(list);
    setLoadFailed(false);
  };

  const load = () => {
    const seq = ++listSeq.current;
    const pending = readImportDraft().pending;
    const list = () => api("/api/about-you");
    setLoadFailed(false);
    void (pending ? pending.then(list, list) : list()).then((body) => {
      if (gone.current || seq !== listSeq.current) return;
      if (Array.isArray(body?.sources)) replaceSources(body.sources);
      else setLoadFailed(true);
    }).catch(() => {
      if (!gone.current && seq === listSeq.current) setLoadFailed(true);
    });
  };

  const connected = useConnected();
  useWhenBack(connected, () => { if (loadFailed) load(); });
  useEffect(() => {
    gone.current = false;
    load();
    return () => {
      gone.current = true;
    };
  }, []);

  const remove = async (source: string) => {
    const seq = ++listSeq.current;
    try {
      const body = await api(`/api/about-you/sources/${encodeURIComponent(source)}`, { method: "DELETE" });
      if (seq === listSeq.current && Array.isArray(body?.sources)) replaceSources(body.sources);
      setOpen((current) => current === source ? null : current);
      setNote(null);
    } catch {
      setNote({ text: t("aboutYou.failed"), ok: false });
    }
  };

  const named = (source: string) => source === UNNAMED_SOURCE ? t("importCard.anotherAi") : source;
  const removeTitle = (each: Source) => {
    const count = each.facts.length;
    if (!each.source) return t(count === 1 ? "aboutYou.removeHandOne" : "aboutYou.removeHand", { count });
    return t(count === 1 ? "aboutYou.removeOne" : "aboutYou.removeAll", { count, source: named(each.source) });
  };

  const known = sources && sources.length > 0;
  const day = new Intl.DateTimeFormat(localeTag(locale), { month: "short", day: "numeric" });
  const memories =
    known || (loadFailed && connected) || note ? (
      <Card>
        {loadFailed && !known && connected && (
          <div role="status" className="mb-3 flex items-center justify-between gap-3 text-[13px] text-ink">
            <span>{t("aboutYou.loadFailed")}</span>
            <button onClick={load} className={cn(ROW_BUTTON, "text-ink")}>{t("viewer.retry")}</button>
          </div>
        )}
        {note && <div role="status" className={cn("text-[13px]", note.ok ? "mb-5 text-success" : "mb-3 text-ink")}>{note.text}</div>}
        {known && (
          <Section title={t("aboutYou.importedHeading")}>
            <div className="divide-y divide-hairline/40">
              {sources.map((each) => { const { source, facts, date } = each; return (
                <div key={source} ref={open === source ? revealOnOpen : undefined} data-about-you-source={source} className="py-2.5 first:pt-0">
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-ink">{source ? t("aboutYou.from", { source: named(source) }) : t("aboutYou.byHand")}</div>
                      <div className="text-[12px] text-ink-secondary">
                        {date ? t("aboutYou.imported", { date: day.format(new Date(`${date}T00:00`)) }) : facts.length === 1 ? t("aboutYou.factOne") : t("aboutYou.facts", { count: facts.length })}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <button onClick={() => setOpen(open === source ? null : source)} aria-expanded={open === source} className={cn(ROW_BUTTON, "text-ink")}>
                        {open === source ? t("aboutYou.hide") : t("aboutYou.view")}
                      </button>
                      <button onClick={() => { setRemoving(each); setAsking(true); }} className={cn(ROW_BUTTON, "text-ink")}>{t("aboutYou.remove")}</button>
                    </div>
                  </div>
                  <Fold open={open === source}>
                    <ul className="mt-2 flex flex-col gap-1 text-[13px] leading-relaxed text-ink">
                      {facts.map((fact, index) => <li key={index}>{fact}</li>)}
                    </ul>
                  </Fold>
                </div>
              ); })}
            </div>
          </Section>
        )}
      </Card>
    ) : null;

  return (
    <>
      <ImportMemoryCard
        settings={{
          draft,
          setDraft: (change) => {
            // the last result makes room for this one's
            if (change.pending) setNote(null);
            setImportDraft(change);
          },
          onSaved: (saved) => {
            ++listSeq.current;
            replaceSources(saved.sources);
            setNote(saved.note);
          },
          reload: load,
          view: setOpen,
          sources,
        }}
      />
      {memories}
      <Presence open={asking}>
        {(closing) => <ConfirmDialog closing={closing} title={removing ? removeTitle(removing) : ""} body={t("aboutYou.removeBody")}
          confirmLabel={t("aboutYou.remove")} onCancel={() => setAsking(false)}
          onConfirm={() => { setAsking(false); if (removing) void remove(removing.source); }} />}
      </Presence>
    </>
  );
}
