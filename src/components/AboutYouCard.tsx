import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { localeTag, useI18n } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { trackFeature } from "@/lib/usage-stats";
import { Presence } from "@/lib/use-presence";
import { api } from "@/state/store";
import { UNNAMED_SOURCE } from "../../shared/about-you-note";
import { ConfirmDialog } from "./ConfirmDialog";
import { DETAILS_INPUT, FitTextarea } from "./BotDetailsRows";
import { Fold } from "./Fold";
import { LocalNotesRow } from "./LocalNotesRow";
import { Card, ROW_BUTTON, Section } from "./SettingsPrimitives";

type Source = { source: string; facts: string[]; date?: string };
type Added = { source: string; found: number; added: number; sources: Source[] };

let importDraft: { text: string; pending: Promise<Added> | null } = { text: "", pending: null };
const draftWatchers = new Set<() => void>();
const watchImportDraft = (watcher: () => void) => {
  draftWatchers.add(watcher);
  return () => void draftWatchers.delete(watcher);
};
const readImportDraft = () => importDraft;
function setImportDraft(next: typeof importDraft) {
  importDraft = next;
  for (const watcher of draftWatchers) watcher();
}
export const resetImportDraftForTest = () => setImportDraft({ text: "", pending: null });

const STEP = "flex items-center justify-between gap-4";
const STEP_TITLE = "text-[13px] font-medium text-ink";

/** The import prompt with its copy button, the same in Settings and a new chat's import card. */
export function ImportPromptBox({ className }: { className?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(t("aboutYou.prompt"));
      setCopied(true);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* clipboard permission can be denied; leave the button unchanged */
    }
  };

  return (
    <div className={cn("flex items-start gap-1 rounded-lg border border-hairline/40 bg-raised p-1.5", className)}>
      {/* the whole prompt shows, with no cap and no scrollbar (owner's pick); a height cap clips or scrolls it */}
      <div tabIndex={0} className="min-w-0 flex-1 whitespace-pre-wrap py-0.5 pl-1.5 text-[13px] leading-relaxed text-ink-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50">
        {t("aboutYou.prompt")}
      </div>
      <button
        onClick={() => void copy()}
        aria-label={copied ? t("aboutYou.copied") : t("aboutYou.copy")}
        className="relative shrink-0 rounded p-1.5 text-ink-secondary hover:bg-raised-hover hover:text-ink [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-[7px] [@media(pointer:coarse)]:after:content-['']"
      >
        {copied ? <Check size={14} className="text-success" /> : <Copy size={14} />}
      </button>
    </div>
  );
}

/** Lines of a paste that looked like passwords, left out of memory. They live only in this component:
 * Keep saves one as written, to wherever the paste went, and it leaves the list; Keep all saves the rest in one request;
 * leaving keeps the rest out. */
export function SkippedLines({ lines, keep, className }: { lines: string[]; keep: (lines: string[]) => Promise<void>; className?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [kept, setKept] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const save = async (ats: number[]) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await keep(ats.map((at) => lines[at]!));
      setKept((before) => new Set([...before, ...ats]));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  // a kept line is in memory now, so it no longer counts as skipped
  const left = lines.flatMap((line, at) => (kept.has(at) ? [] : [{ line, at }]));
  if (!left.length) return null;

  return (
    <div data-import-skipped className={className}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-fit items-center gap-1.5 text-left text-[12.5px] leading-5 text-ink-secondary hover:text-ink focus-visible:text-ink focus-visible:outline-none">
        {open ? <ChevronDown size={14} aria-hidden className="shrink-0" /> : <ChevronRight size={14} aria-hidden className="shrink-0" />}
        {left.length === 1 ? t("importCard.skippedOne") : t("importCard.skipped", { count: left.length })}
      </button>
      <Fold open={open}>
        <ul className="mt-1.5 flex flex-col gap-1.5">
          {left.map(({ line, at }) => (
            <li key={at} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink [overflow-wrap:anywhere]">{line}</span>
              <button type="button" onClick={() => void save([at])} disabled={busy} className={cn(ROW_BUTTON, "text-ink")}>
                {t("importCard.keep")}
              </button>
            </li>
          ))}
        </ul>
        {left.length > 1 && (
          <div className="mt-1.5 flex justify-end">
            <button type="button" onClick={() => void save(left.map(({ at }) => at))} disabled={busy} className={cn(ROW_BUTTON, "text-ink")}>
              {t("importCard.keepAll")}
            </button>
          </div>
        )}
        {failed && <div role="status" className="mt-1.5 text-[12.5px] text-ink">{t("aboutYou.failed")}</div>}
      </Fold>
    </div>
  );
}

/** Settings > About You: what the user's other AI knew about them, read by every bot. */
export function AboutYouCard() {
  const { t, locale } = useI18n();
  const [sources, setSources] = useState<Source[] | null>(null);
  const { text, pending } = useSyncExternalStore(watchImportDraft, readImportDraft);
  const busy = pending !== null;
  const [more, setMore] = useState(() => Boolean(text));
  const [open, setOpen] = useState<string | null>(null);
  // kept through the dialog's exit, so its title doesn't blank while it fades
  const [removing, setRemoving] = useState<Source | null>(null);
  const [asking, setAsking] = useState(false);
  // the line under the card after a paste: green when it was added, plain when it was not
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

  useEffect(() => {
    gone.current = false;
    load();
    return () => {
      gone.current = true;
    };
  }, []);

  const add = async () => {
    const { text, pending } = readImportDraft();
    if (pending || !text.trim()) return;
    const seq = ++listSeq.current;
    const adding: Promise<Added> = api("/api/about-you", { method: "POST", body: JSON.stringify({ text }) });
    setImportDraft({ text, pending: adding });
    try {
      const body = await adding;
      trackFeature("memory.import");
      if (seq === listSeq.current) replaceSources(body.sources);
      setImportDraft({ text: "", pending: null });
      setMore(false);
      setNote(body.added ? { text: t("aboutYou.success", { source: named(body.source || UNNAMED_SOURCE) }), ok: true } : { text: t(body.found ? "aboutYou.nothingNew" : "aboutYou.noFacts"), ok: false });
    } catch (error) {
      setImportDraft({ text, pending: null });
      const status = (error as { status?: number }).status;
      if (status === undefined) {
        // no answer from Wink: the save may have landed, so the list is read again instead of claiming nothing changed
        setNote({ text: t("aboutYou.unconfirmed"), ok: false });
        const reread = ++listSeq.current;
        void api("/api/about-you").then((body) => {
          if (reread === listSeq.current && Array.isArray(body?.sources)) replaceSources(body.sources);
        }).catch(() => {});
        return;
      }
      setNote({ text: status === 413 ? t("aboutYou.tooLarge") : t("aboutYou.failed"), ok: false });
    }
  };

  const remove = async (source: string) => {
    const seq = ++listSeq.current;
    try {
      const body = await api(`/api/about-you/sources/${encodeURIComponent(source)}`, { method: "DELETE" });
      if (seq === listSeq.current && Array.isArray(body?.sources)) replaceSources(body.sources);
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

  const known = Boolean(sources?.length);
  const day = new Intl.DateTimeFormat(localeTag(locale), { month: "short", day: "numeric" });
  const steps = (
    <div className="flex flex-col gap-6">
      <div>
        <div className={STEP_TITLE}>{t("aboutYou.step1")}</div>
        <ImportPromptBox className="mt-2" />
      </div>
      <div>
        <div className={STEP_TITLE}>{t("aboutYou.step2")}</div>
        <FitTextarea
          className={cn(DETAILS_INPUT, "mt-2 max-h-[240px] min-h-[76px] overflow-y-auto")}
          value={text}
          placeholder={t("aboutYou.placeholder")}
          aria-label={t("aboutYou.step2")}
          disabled={busy}
          onChange={(event) => setImportDraft({ text: event.target.value, pending: null })}
        />
        <div className="mt-6 flex justify-end">
          <button onClick={() => void add()} disabled={busy || !text.trim()} className={cn(ROW_BUTTON, "text-ink")}>
            {t("aboutYou.add")}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <Card subtitle={known || loadFailed ? undefined : t("aboutYou.empty")}>
      {loadFailed && !known && (
        <div role="status" className="mb-3 flex items-center justify-between gap-3 text-[13px] text-ink">
          <span>{t("aboutYou.loadFailed")}</span>
          <button onClick={load} className={cn(ROW_BUTTON, "text-ink")}>{t("viewer.retry")}</button>
        </div>
      )}
      {note && <div role="status" className={cn("text-[13px]", note.ok ? "mb-5 text-success" : "mb-3 text-ink")}>{note.text}</div>}
      <LocalNotesRow onSaved={(saved) => {
        ++listSeq.current;
        replaceSources(saved.sources);
        setNote(saved.note);
      }} />
      {known ? (
        <>
          <Section title={t("aboutYou.importedHeading")}>
            <div className="divide-y divide-hairline/40">
              {sources!.map((each) => { const { source, facts, date } = each; return (
                <div key={source} data-about-you-source={source} className="py-2.5 first:pt-0">
                  <div className={STEP}>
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
          <div className="mt-3 border-t border-hairline/40 pt-3">
            <button onClick={() => setMore(!more)} aria-expanded={more} className={cn(ROW_BUTTON, "text-ink")}>{t("aboutYou.addMore")}</button>
            <Fold open={more}>
              <div className="pt-3">{steps}</div>
            </Fold>
          </div>
        </>
      ) : (
        <div className="pt-2">{steps}</div>
      )}
      <Presence open={asking}>
        {(closing) => <ConfirmDialog closing={closing} title={removing ? removeTitle(removing) : ""} body={t("aboutYou.removeBody")}
          confirmLabel={t("aboutYou.remove")} onCancel={() => setAsking(false)}
          onConfirm={() => { setAsking(false); if (removing) void remove(removing.source); }} />}
      </Presence>
    </Card>
  );
}
