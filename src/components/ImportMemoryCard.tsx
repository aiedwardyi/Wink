import { Check, ChevronDown, ChevronRight, ChevronUp, Copy, Import, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { aboutYouNote, UNNAMED_SOURCE } from "../../shared/about-you-note";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { isImportPrompt } from "@/lib/import-links";
import { t as translate, useI18n } from "@/lib/i18n";
import { ServerError } from "@/lib/server-error-text";
import { trackButton, trackFeature } from "@/lib/usage-stats";
import { api, useStoreDispatch } from "@/state/store";
import { DETAILS_INPUT, FitTextarea } from "./BotDetailsRows";
import { StepMark } from "./DeviceSetupParts";
import { Fold } from "./Fold";
import { ImportProviderButtons } from "./ImportProviderButtons";
import { LocalNotesRow, type LocalNotesSaved } from "./LocalNotesRow";
import { SegmentedRow } from "./Segmented";
import { NO_LONE_WORD, ROW_BUTTON } from "./SettingsPrimitives";

declare global {
  interface WindowEventMap {
    "orbit:start-card-closed": CustomEvent<string>;
  }
}

type Scope = "all" | "bot";
type Added = { source: string; added: number; found: number; hidden: number; flagged?: string[]; sources?: LocalNotesSaved["sources"] };
type Saved = Added & { scope: Scope; id: number };

export type ImportDraft = { text: string; pending: Promise<unknown> | null };
type ChatDraft = ImportDraft & { scope: Scope };
const emptyDraft: ChatDraft = { text: "", pending: null, scope: "all" };
const chatDrafts = new Map<string, ChatDraft>();
const draftWatchers = new Set<() => void>();
function watchDraft(watcher: () => void) {
  draftWatchers.add(watcher);
  return () => void draftWatchers.delete(watcher);
}

/** Settings shows the same card, always open and only for every bot; it owns the draft, so closing Settings keeps it. */
type ImportSettings = {
  draft: ImportDraft;
  setDraft: (change: Partial<ImportDraft>) => void;
  onSaved: (saved: LocalNotesSaved) => void;
  reload: () => void;
  view: (source: string) => void;
  sources: LocalNotesSaved["sources"] | null;
};
type ImportMemoryProps =
  | { botId: string; onClose: () => void; onFold?: () => void; settings?: never }
  | { botId?: never; onClose?: never; onFold?: never; settings: ImportSettings };

// phone hit areas reach 40 px; the look at rest stays the mock's
const LINK = "relative text-accent-text hover:underline focus-visible:underline focus-visible:outline-none [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-y-2.5 [@media(pointer:coarse)]:after:inset-x-0";
const ICON_BUTTON = "relative flex size-8 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-control hover:text-ink focus-visible:bg-control focus-visible:text-ink [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-1";
// the pills' group scrolls sideways, which would clip their hit area; two short pills never need to scroll here,
// and the thumb's shadow stays cut at the group's edge as the scroll clip cut it
const SCOPE_HIT = "[@media(pointer:coarse)]:[&_[role=radiogroup]]:overflow-visible [@media(pointer:coarse)]:[&_[data-segmented-thumb]]:[clip-path:inset(-3px_round_var(--radius-lg))] [@media(pointer:coarse)]:[&_[role=radio]]:after:absolute [@media(pointer:coarse)]:[&_[role=radio]]:after:inset-x-0 [@media(pointer:coarse)]:[&_[role=radio]]:after:-inset-y-[6.5px] [@media(pointer:coarse)]:[&_[role=radio]]:after:z-10";

// the last answers, so a chat opened after them paints the row without waiting
let offered: boolean | null = null;
const ownImport = new Set<string>();
// each dismissal, so a lookup that was already out when the row was dismissed cannot bring it back
let dismissals = 0;

type StartOffer = "show" | "closed" | "here";
let startOffered: boolean | null = null;
const closedThreads = new Set<string>();
// Heard without an empty chat on screen too: the next one paints from startOffered.
if (typeof window !== "undefined") window.addEventListener("orbit:start-card-closed", () => { startOffered = false; });

function take(body: { startCard?: StartOffer; sources?: unknown[]; declined?: boolean } | undefined, dismissed = false) {
  startOffered = !dismissed && body?.startCard === "show";
  offered = Array.isArray(body?.sources) && !body.sources.length && body.declined !== true;
  return startOffered;
}
/** Whether the first chat will greet, asked while there is none yet: that chat then opens with its start page standing. */
export async function askStartOffer(signal: AbortSignal) {
  const asked = dismissals;
  const body = await api("/api/about-you", { signal });
  return dismissals === asked && take(body);
}

export type ImportOffer = { offer: boolean | null; start: boolean; close: () => void; dismiss: () => void };

/** A chat with nothing in it yet offers the import while Import Memory is empty, this bot holds no import of its own and it was never dismissed; null until known. */
export function useImportOffer(botId: string, threadId: string, fresh: boolean): ImportOffer {
  const dispatch = useStoreDispatch();
  const [start, setStart] = useState(startOffered && !closedThreads.has(threadId));
  const [closed, setClosed] = useState(closedThreads.has(threadId));
  const [offer, setOffer] = useState(() => chatDrafts.has(botId) || (offered && !ownImport.has(botId)));
  useEffect(() => {
    if (!fresh) return;
    let gone = false;
    let dismissed = false;
    const closedElsewhere = ({ detail: id }: CustomEvent<string>) => {
      if (id) closedThreads.add(id);
      dismissed = true;
      startOffered = false;
      setStart(false);
      if (threadId === id) setClosed(true);
    };
    const asked = dismissals;
    window.addEventListener("orbit:start-card-closed", closedElsewhere);
    const refresh = () => {
      if (document.hidden) return;
      void api(`/api/about-you?bot=${encodeURIComponent(botId)}`).then((body) => {
        if (gone || dismissals !== asked) return;
        setStart(take(body, dismissed));
        if (body?.startCard === "here") closedThreads.add(threadId);
        setClosed(closedThreads.has(threadId));
        if (body?.imported === true) ownImport.add(botId);
        setOffer(chatDrafts.has(botId) || (offered && !ownImport.has(botId)));
      }).catch(() => {
        if (!gone) setOffer((current) => current ?? false);
      });
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      gone = true;
      window.removeEventListener("orbit:start-card-closed", closedElsewhere);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [botId, threadId, fresh]);
  const dismiss = () => {
    dismissals++;
    startOffered = false;
    setClosed(true);
    void api(`/api/about-you/start-card?bot=${encodeURIComponent(botId)}&thread=${encodeURIComponent(threadId)}`, { method: "POST" }).then(() => {
      closedThreads.add(threadId);
    }).catch(() => {
      if (closedThreads.has(threadId)) return;
      startOffered = true;
      setClosed(false);
      dispatch({ type: "error", message: translate("errors.request") });
    });
  };
  return {
    offer: fresh ? closed ? false : offer : false,
    start: fresh && !closed && !!start,
    close: () => setOffer(false),
    dismiss,
  };
}

function ImportBody({ open, children }: { open?: boolean; children: ReactNode }) {
  return open === undefined ? children : <Fold open={open}>{children}</Fold>;
}

function Step({ step, title, children }: { step: number; title: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2.5">
      <StepMark done={false} step={step} label={title} className="size-5 text-[11px]" />
      <div className="flex min-w-0 flex-col gap-2.5">
        <div className="break-keep text-[13px] font-semibold leading-5 text-ink">{title}</div>
        {children}
      </div>
    </div>
  );
}

/** The import prompt with its copy button. */
function ImportPromptBox() {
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
    <div className="flex items-start gap-1 rounded-lg border border-hairline/40 bg-raised p-1.5">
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
 * Keep saves one as written, to wherever the paste went, and it leaves the list; leaving keeps the rest out. */
function SkippedLines({ lines, keep, className }: { lines: string[]; keep: (line: string) => Promise<void>; className?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [kept, setKept] = useState<ReadonlySet<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const save = async (at: number) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await keep(lines[at]!);
      setKept((before) => new Set(before).add(at));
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
              <button type="button" onClick={() => void save(at)} disabled={busy} className={cn(ROW_BUTTON, "text-ink")}>
                {t("importCard.keep")}
              </button>
            </li>
          ))}
        </ul>
        {failed && <div role="status" className="mt-1.5 text-[12.5px] text-ink">{t("aboutYou.failed")}</div>}
      </Fold>
    </div>
  );
}

/** Settings > About You: what the user's other AI knew about them, read by every bot. */

/** Bring what another AI knows about the user: before a chat's first message, for every bot or only this one, and in Settings, for every bot. */
export function ImportMemoryCard({ botId, onClose, onFold, settings }: ImportMemoryProps) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const [open, setOpen] = useState(!!onFold);
  const [prompt, setPrompt] = useState(false);
  const chatDraft = useSyncExternalStore(watchDraft, () => (botId && chatDrafts.get(botId)) || emptyDraft, () => emptyDraft);
  const [scope, setScope] = useState(chatDraft.scope);
  const [note, setNote] = useState("");
  const [saved, setSaved] = useState<Saved | null>(null);
  const saves = useRef(0);
  const draft = settings?.draft ?? chatDraft;
  const { text, pending } = draft;
  const busy = pending !== null;
  const setDraft = (change: Partial<ChatDraft>) => {
    if (settings) return settings.setDraft(change);
    const next = { ...(chatDrafts.get(botId) ?? emptyDraft), scope, ...change };
    if (next.text) chatDrafts.set(botId, next);
    else chatDrafts.delete(botId);
    for (const watcher of draftWatchers) watcher();
  };
  const setText = (value: string) => setDraft({ text: value });
  // a slow clipboard read never lands on a draft that was edited, sent or left in the meantime
  const reads = useRef(0);
  useLayoutEffect(() => () => {
    reads.current++;
  }, [draft]);

  const dismiss = () => {
    setText("");
    offered = false;
    dismissals++;
    onClose?.();
    void api("/api/about-you/decline", { method: "POST" }).catch(() => {});
  };

  const paste = async () => {
    const read = ++reads.current;
    try {
      const clip = await navigator.clipboard.readText();
      if (clip && read === reads.current) setText(clip);
    } catch {
      /* clipboard read can be denied; the box still takes a paste */
    }
  };

  const route = (to: Scope) => (to === "all" ? "/api/about-you" : `/api/bots/${botId}/memory/import`);

  // the card stays gone once a paste put something in memory; flagged lines alone wait for Keep
  const imported = (body: Added, to: Scope) => {
    if (body.sources) settings?.onSaved({ sources: body.sources, note: null });
    if (!body.added) return;
    if (to === "all") offered = false;
    else if (botId) ownImport.add(botId);
  };

  const add = async () => {
    if (busy || !text.trim()) return;
    const result = trackButton("import-memory-add", scope === "all" ? "all" : botId);
    if (isImportPrompt(text.trim())) {
      result("error");
      return setNote(t("importCard.pasteReply"));
    }
    const adding: Promise<Added> = api(route(scope), { method: "POST", body: JSON.stringify({ text }) });
    setDraft({ pending: adding });
    setNote("");
    try {
      const body = await adding;
      result(body.added ? "ok" : "error");
      trackFeature("memory.import");
      imported(body, scope);
      if (botId && chatDrafts.get(botId)?.pending !== adding) return;
      // lines held back for Keep still open the saved box, where the user can bring them in
      if (!body.added && !body.flagged?.length) setNote(aboutYouNote(body, t));
      else {
        setSaved({ ...body, scope, id: ++saves.current });
        setText("");
        setPrompt(false);
      }
    } catch (error) {
      result("error");
      const status = error instanceof ServerError ? error.status : undefined;
      if (settings && status === undefined) {
        // no answer from Wink: the save may have landed, so the list is read again instead of claiming nothing changed
        setNote(t("aboutYou.unconfirmed"));
        settings.reload();
      } else setNote(status === 413 ? t("aboutYou.tooLarge") : t("aboutYou.failed"));
    } finally {
      if (settings || chatDrafts.get(botId)?.pending === adding) setDraft({ pending: null });
    }
  };

  // a kept line goes to the scope the paste went to, under the same source
  const keep = async (line: string) => {
    if (!saved) return;
    const body: Added = await api(route(saved.scope), { method: "POST", body: JSON.stringify({ keep: [line], source: saved.source }) });
    imported(body, saved.scope);
    // only the box this Keep started from counts it: another import may be on screen by now
    setSaved((before) => (before?.id === saved.id ? { ...before, added: before.added + body.added } : before));
  };

  // removed from the list below, so the box no longer says it was added
  if (saved?.added && settings?.sources && !settings.sources.some(({ source }) => source === saved.source)) setSaved(null);

  if (saved) {
    // Settings never calls a paste of only held-back lines a success
    const added = !settings || saved.added > 0;
    const view = () => {
      if (settings) settings.view(saved.source);
      else dispatch(saved.scope === "all" ? { type: "toggleAppSettings", open: true, section: "about-you" } : { type: "toggleSettings", open: true, memory: { line: "" } });
    };
    const source = saved.source === UNNAMED_SOURCE ? t("importCard.anotherAi") : saved.source;
    return (
      <section data-import-saved={added || undefined} role={settings ? undefined : "status"} className={cn("w-full rounded-xl border py-3 pl-[18px] pr-2 text-ink", settings ? "shrink-0" : "max-w-[560px]", added ? "border-success/30 bg-success/10" : "border-hairline bg-card")}>
        <div className="flex items-start gap-3">
          {added && <Check size={16} aria-hidden className="mt-0.5 shrink-0 text-success" />}
          <div className="min-w-0 flex-1 break-keep">
            <div role={settings ? "status" : undefined} className="text-[13.5px] leading-5">
              {added ? (
                <>
                  <span className="font-semibold">{saved.added === 1 ? t("importCard.addedOne", { source }) : t("importCard.added", { count: saved.added, source })}</span>
                  <span className="text-ink-secondary"> · {saved.scope === "all" ? t("importCard.allBots") : t("importCard.savedThisBot")}</span>
                </>
              ) : t(saved.found ? "aboutYou.nothingNew" : "aboutYou.noFacts")}
            </div>
            {saved.hidden > 0 && <div className="mt-0.5 text-[12.5px] text-ink-secondary">{t("aboutYou.hidden", { count: saved.hidden })}</div>}
            {Boolean(saved.flagged?.length) && <SkippedLines lines={saved.flagged!} keep={keep} className="mt-0.5" />}
            <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
              {added && <button type="button" className={LINK} onClick={view}>
                {t("importCard.viewSettings")}
              </button>}
              <button type="button" className={LINK} onClick={() => {
                setSaved(null);
                setOpen(true);
              }}>
                {t("importCard.another")}
              </button>
            </div>
          </div>
          <button type="button" onClick={onClose ?? (() => setSaved(null))} aria-label={t("importCard.close")} className={cn(ICON_BUTTON, "-mt-1.5")}>
            <X size={16} aria-hidden />
          </button>
        </div>
      </section>
    );
  }

  const heading = (
    <>
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary">
        <Import size={16} />
      </span>
      <span className="min-w-0 flex-1 break-keep">
        <span className="block text-[14px] font-semibold leading-5">{t("importCard.title")}</span>
        <span className="block text-[12.5px] leading-[18px] text-ink-secondary">{t("importCard.subtitle")}</span>
      </span>
    </>
  );

  return (
    <section data-import-card className={cn(NO_LONE_WORD, "w-full text-ink", onFold ? "start-memory" : "overflow-hidden rounded-xl border border-hairline bg-card", settings ? "shrink-0" : "max-w-[560px]")}>
      <div className="flex items-center gap-1 py-[11px] pl-[14px] pr-2">
        {settings ? <div className="flex min-w-0 flex-1 items-center gap-3">{heading}</div> : (
          <>
            <button type="button" onClick={onFold ?? (() => setOpen(!open))} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
              {heading}
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center text-ink-secondary">
                {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </span>
            </button>
            <button type="button" onClick={dismiss} aria-label={t("importCard.dismiss")} className={ICON_BUTTON}>
              <X size={16} aria-hidden />
            </button>
          </>
        )}
      </div>
      <ImportBody open={settings || onFold ? undefined : open}>
        <div className="flex flex-col gap-[22px] border-t border-hairline/60 px-[18px] pb-[18px] pt-4">
          {settings && <LocalNotesRow onSaved={settings.onSaved} />}
          <Step step={1} title={t("importCard.step1")}>
            <ImportProviderButtons prompt={t("aboutYou.prompt")} copy />
            {/* the chips' hit area takes the gap above, so this one grows down to 44 px, over the next row */}
            <button type="button" onClick={() => setPrompt(!prompt)} aria-expanded={prompt} className="relative flex w-fit items-center gap-1.5 text-[12.5px] text-ink-secondary hover:text-ink focus-visible:text-ink focus-visible:outline-none [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:inset-x-0 [@media(pointer:coarse)]:after:-top-0.5 [@media(pointer:coarse)]:after:-bottom-6 [@media(pointer:coarse)]:after:z-[1]">
              {prompt ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
              {prompt ? t("importCard.hidePrompt") : t("importCard.showPrompt")}
            </button>
            <Fold open={prompt}>
              <ImportPromptBox />
            </Fold>
          </Step>
          <Step step={2} title={t("importCard.step2")}>
            <FitTextarea
              className={cn(DETAILS_INPUT, "max-h-[240px] min-h-[76px] overflow-y-auto", onFold && "flex-auto")}
              value={text}
              placeholder={t("importCard.placeholder")}
              aria-label={t("importCard.step2")}
              disabled={busy}
              onChange={(event) => {
                setText(event.target.value);
                setNote("");
              }}
            />
            {!settings && text.trim() && (
              <div className={SCOPE_HIT}>
                <SegmentedRow
                  label={t("importCard.useFor")}
                  hint={t("importCard.useForHint")}
                  value={scope}
                  options={[{ id: "all", label: t("importCard.allBots") }, { id: "bot", label: t("importCard.thisBot") }]}
                  onChange={(next: Scope) => { setScope(next); setDraft({ scope: next }); }}
                />
              </div>
            )}
            {note && <div role="status" className="text-[13px] text-ink">{note}</div>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => void paste()} disabled={busy} className={cn(ROW_BUTTON, "h-8 px-3 text-ink")}>
                {t("importCard.paste")}
              </button>
              <button type="button" onClick={() => void add()} disabled={busy || !text.trim()} className={cn(ROW_BUTTON, PRIMARY_BUTTON, "h-8 border-transparent px-3 font-medium text-accent-ink not-disabled:hover:bg-accent")}>
                {t("importCard.add")}
              </button>
            </div>
          </Step>
        </div>
      </ImportBody>
    </section>
  );
}
