import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Activity, Archive, BookOpen, Brain, ChevronDown, ChevronRight, FileText, Moon, Pencil, Repeat, Sparkle, X } from "lucide-react";
import type { AppState, Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { attachedFilePreview, linkWords } from "@/lib/composer-attachments";
import { localeTag, useI18n, type MessageKey } from "@/lib/i18n";
import { replySnippet } from "@/lib/replies";
import type { MovedOut, RestRow, RestRun } from "@/lib/memory-clean";
import { memoryMap, LEARNED_SHOWN, type MemoryFact } from "@/lib/memory-map";
import { memoryLineText } from "@/lib/memory-recent";
import { currentTask, LONG_SHOWN, MemoryFileLines, NotedLines, useShowAll, type MemoryTopic } from "./MemoryGroups";
import { paintsGlow, smoothGlow } from "./MemoryMapGlow";
import { AURA, fadePanel, moveRows, openFold, openMist, openPanel, playOpen, softwareRender, type OpenParts } from "./MemoryMapMotion";
import { MemoryAsks } from "./MemoryAsks";
import { MemoryUndoButton } from "./MemoryCleanRow";
import { TopicRows } from "./MemoryTopics";
import { liveHeight, STACK_BELOW, useStage } from "./MemoryMapStage";
import "./MemoryMap.css";

export { warmGlow } from "./MemoryMapGlow";

interface SleepReadout {
  sleptAt: number;
  /** what that night did */
  rest: RestRun;
  /** what rests now, whatever night put it there */
  resting: RestRow[];
  movedOut: MovedOut[];
  undone: boolean;
  /** missing once it cannot be undone */
  onUndo?: () => void;
  onUndoNight: (runId: string) => void;
}

type Kind = "long" | "knowledge" | "muscle" | "resting";

const DOTS = 40;

const UNITS = {
  long: ["bot.memoryFactsOne", "bot.memoryFacts"],
  knowledge: ["bot.memoryFilesOne", "bot.memoryFiles"],
  muscle: ["bot.memoryLessonsOne", "bot.memoryLessons"],
  resting: ["bot.memoryChoicesOne", "bot.memoryChoices"],
} satisfies Record<string, [MessageKey, MessageKey]>;

const KINDS = {
  long: { icon: Archive, name: "bot.memoryLongTerm", hint: "bot.memoryLongTermHint", slot: "mm-left", side: "left" },
  knowledge: { icon: BookOpen, name: "bot.memoryKnowledge", hint: "bot.memoryKnowledgeHint", slot: "mm-right", side: "right" },
  muscle: { icon: Repeat, name: "bot.memoryMuscle", hint: "bot.memoryMuscleHint", slot: "mm-bottom", side: "bottom" },
  resting: { icon: Moon, name: "bot.memoryResting", hint: "bot.memoryRestingHint", slot: "mm-core", side: "top" },
} as const satisfies Record<Kind, { icon: typeof Archive; name: MessageKey; hint: MessageKey; slot: string; side: OpenParts["side"] }>;
const BACK = { ...KINDS.resting, name: "bot.memoryBackInUse", hint: "bot.memoryBackInUseHint" } as const;
const MOVED = { ...KINDS.resting, name: "bot.memoryMovedOut", hint: "bot.memoryMovedOutHint" } as const;

// the map leaves with its tab, so a tap it has answered is remembered out here
const answered = new WeakSet<object>();

const REST_KINDS = { "go-ahead": "bot.restKindGoAhead", choice: "bot.restKindChoice", note: "bot.restKindNote" } as const;

// firstLine() in task-state-fold can cut an opening tag off before its closer
const RAW_TAG = /<\/?(?:attached-image|attached-file|pasted-text)\b[^>]*>?/g;
function workingText(raw: string, fallback = true): string {
  const plain = linkWords(attachedFilePreview(raw)).replace(RAW_TAG, "").trim();
  return plain || (fallback ? replySnippet(raw).replace(RAW_TAG, "").trim() : "");
}

let seed = 7;
const rnd = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
const SPECKS = Array.from({ length: 26 }, () => ({ left: `${rnd() * 100}%`, top: `${rnd() * 100}%`, opacity: 0.35 + rnd() * 0.5, scale: 0.6 + rnd() }));

// null is an unread count: a dash, never a 0 that reads as empty memory
function Count({ kind, count }: { kind: keyof typeof UNITS; count: number | null }) {
  const { t } = useI18n();
  return (
    <span className="mm-count">
      <b>{count ?? "–"}</b>
      {count !== null && <span>{t(UNITS[kind][count === 1 ? 0 : 1])}</span>}
    </span>
  );
}

/** "kept 24", the number in bold */
function SleepStat({ text, count }: { text: string; count: number }) {
  const [before, after] = text.split("{count}");
  return <span>{before}<b>{count}</b>{after}</span>;
}

function SleepLine({ sleep: { sleptAt, undone, onUndo }, children }: { sleep: SleepReadout; children: ReactNode }) {
  const { t, locale } = useI18n();
  const say = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(localeTag(locale), options).format(sleptAt);
  const time = say({ hour: "numeric", minute: "2-digit" });
  const today = new Date(sleptAt).toDateString() === new Date().toDateString();
  return (
    <div className="mm-sleep">
      <span className="mm-sleep-when"><Moon size={15} aria-hidden="true" />{today ? t("bot.memorySlept", { time }) : t("bot.memorySleptOn", { day: say({ month: "short", day: "numeric" }), time })}</span>
      <span className="mm-sleep-stats">{undone && <span>{t("bot.memorySleepUndone")}</span>}{children}</span>
      {onUndo && <MemoryUndoButton onUndo={onUndo} />}
    </div>
  );
}

function FactList({ facts, day, fresh, long = false, onUndo }: { facts: (MemoryFact & { tag?: string })[]; day: Intl.DateTimeFormat; fresh?: ReadonlySet<string>; long?: boolean; onUndo?: (line: string) => void }) {
  const { t } = useI18n();
  const last = facts.findLastIndex((each) => fresh?.has(each.line));
  const { shown, more } = useShowAll(facts, long ? Math.max(LONG_SHOWN, last + 1) : facts.length);
  return (
    <>
      <ul className="mm-list">
        {shown.map((each) => (
          <li key={each.line} data-fresh={fresh?.has(each.line) || undefined}>
            {each.from ? (
              <>
                <span className="mm-list-text [word-break:keep-all]">{each.fact}<span className="mt-0.5 block text-[12px] text-ink-secondary">{t("lesson.from", { person: each.from })}{each.at && ` · ${day.format(each.at)}`}</span></span>
                <MemoryUndoButton className="self-center" onUndo={() => onUndo?.(each.line)} />
              </>
            ) : (
              <>
                <span className="mm-list-text">{each.fact}</span>
                <span className="mm-date">{each.tag ?? (each.at ? day.format(each.at) : "")}</span>
              </>
            )}
          </li>
        ))}
      </ul>
      {more}
    </>
  );
}

export function MemoryMap({ bot, text, topics, target, active, loading = false, sleep = null, failed = false, onRetry, editor, saveState, fileAction, editing = false, onEditing, onStack, onUndoLesson }: {
  bot: Bot;
  text: string;
  topics: MemoryTopic[];
  target?: AppState["settingsMemoryTarget"];
  active: boolean;
  /** the first read is out: the map shows its frame and fills in when it lands */
  loading?: boolean;
  sleep?: SleepReadout | null;
  failed?: boolean;
  onRetry?: () => void;
  /** the memory file editor; on the wide map it opens over the three kinds */
  editor?: ReactNode;
  saveState?: ReactNode;
  fileAction?: ReactNode;
  editing?: boolean;
  onEditing?: (editing: boolean) => void;
  onStack?: (stacked: boolean) => void;
  onUndoLesson?: (line: string) => void;
}) {
  const { t, locale } = useI18n();
  const gradient = `mm${useId().replace(/[^\w-]/g, "")}`;
  const root = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLElement>(null);
  const sheets = { long: useRef<HTMLElement>(null), knowledge: useRef<HTMLElement>(null), muscle: useRef<HTMLElement>(null), resting: useRef<HTMLElement>(null) };
  const played = useRef<Partial<Record<Kind, Animation[]>>>({});
  const loose = useRef<Animation[]>([]);
  const moving = useRef<Animation[]>([]);
  const rows = useRef<Map<HTMLElement, number> | null>(null);
  const openNow = useRef<Kind | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const panels = { long: useRef<HTMLButtonElement>(null), knowledge: useRef<HTMLButtonElement>(null), muscle: useRef<HTMLButtonElement>(null), resting: useRef<HTMLButtonElement>(null) };
  // a viewport under the threshold is always stacked, so a phone never lays out the wide map first
  const [stacked, setStacked] = useState(() => typeof window !== "undefined" && window.innerWidth < STACK_BELOW);
  const [open, setOpen] = useState<Kind | null>(null);
  openNow.current = open;
  const [leaving, setLeaving] = useState<Kind[]>([]);
  const [mistOn, setMistOn] = useState(false);
  const [still, setStill] = useState(false);
  const [smooth, setSmooth] = useState(paintsGlow);
  const useSmooth = smooth && !stacked;
  // labels and counts, then icons and glow, then Live; an open editor shows at once
  const stage = useStage(loading ? 0 : 2, editing);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const before = useRef<string | null>(null);
  const quiet = useRef(false);
  const map = useMemo(() => memoryMap(text, bot.messages), [text, bot.messages]);
  const day = new Intl.DateTimeFormat(localeTag(locale), { month: "short", day: "numeric" });
  const task = currentTask(bot);
  const goal = task ? workingText(task.goal) : "";
  const nextAction = task ? workingText(task.nextAction, false) : "";
  const done = task?.plan.filter((step) => step.status === "done").length ?? 0;
  const total = task?.plan.length ?? 0, bars = Math.min(total, 12);
  const lit = done === total ? bars : done && Math.min(bars - 1, Math.max(1, Math.round((done / total) * bars)));
  const now = done < total && task?.plan.some((step) => step.status === "active") ? lit : -1;
  const biggest = Math.max(1, ...topics.map((each) => each.bytes));

  // the GPU probe makes a WebGL context, so it waits until the wide open has played; the glow's painter answers it instead while it paints
  useEffect(() => {
    if (smooth || stacked) return;
    const probe = setTimeout(() => setStill(softwareRender()), 600);
    return () => clearTimeout(probe);
  }, [smooth, stacked]);

  // the painter reads the CSS glow, which the first stage adds, and waits for the last, so it paints the final sizes once
  const painted = useSmooth && stage > 1;
  useLayoutEffect(() => {
    if (!painted || !root.current) return;
    return smoothGlow(root.current, () => setSmooth(false));
  }, [painted]);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const next = el.offsetWidth < STACK_BELOW;
      setStacked(next);
      onStack?.(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const stop = () => {
    for (const each of [...Object.values(played.current).flatMap((each) => each ?? []), ...loose.current, ...moving.current]) {
      each.finished.catch(() => undefined);
      each.cancel();
    }
    played.current = {};
    loose.current = [];
    moving.current = [];
    rows.current = null;
  };

  // the phone layout unmounts the sheets, so motion kept for them would play on detached nodes
  useLayoutEffect(() => {
    if (stacked) setLeaving([]);
    return stop;
  }, [stacked]);

  const parts = (kind: Kind): OpenParts | null => {
    const card = panels[kind].current, to = sheets[kind].current;
    if (!card || !to) return null;
    const content = [...to.querySelectorAll<HTMLElement>("[data-mm-content]")];
    const { side } = KINDS[kind];
    const from = side === "bottom" || side === "top" ? card.offsetHeight / to.offsetHeight : card.offsetWidth / to.offsetWidth;
    return { sheet: to, content, mist: to.querySelector(".mm-mist"), specks: to.querySelector(".mm-specks"), from, side };
  };

  const fade = (to = sheet.current) => (to ? fadePanel({ sheet: to, content: [...to.querySelectorAll<HTMLElement>("[data-mm-content]")] }) : []);

  useLayoutEffect(() => {
    if (!open || stacked) return;
    const running = played.current[open];
    if (running) void playOpen(running, true);
    else if (quiet.current) played.current[open] = fade(sheets[open].current);
    else { const from = parts(open); if (from) played.current[open] = openPanel(from, loose.current); }
    quiet.current = false;
    closeButton.current?.focus({ preventScroll: true });
    if (running) return;
    // scrolled inside the sheet only: scrollIntoView would move the whole tab too
    const body = sheets[open].current?.querySelector<HTMLElement>(".mm-sheet-body");
    const row = body?.querySelector<HTMLElement>("[data-fresh]");
    if (body && row) body.scrollTop = row.offsetTop - body.offsetTop - body.clientHeight / 2;
  }, [open, stacked]);

  useLayoutEffect(() => {
    if (!stacked) return;
    if (rows.current) {
      for (const each of moving.current) { each.finished.catch(() => undefined); each.cancel(); }
      moving.current = moveRows(rows.current, open !== null);
      rows.current = null;
    }
    if (!open) return;
    const running = played.current[open], fold = sheets[open].current;
    if (running) void playOpen(running, true);
    else if (fold) played.current[open] = openFold(fold);
  }, [open, stacked]);

  const rememberRows = () => {
    if (!stacked || !root.current) return;
    const below = [...root.current.querySelectorAll<HTMLElement>(".mm-core, .mm-live, .mm-slot")];
    for (let next = root.current.nextElementSibling; next instanceof HTMLElement; next = next.nextElementSibling) below.push(next);
    rows.current = new Map(below.map((each) => [each, each.getBoundingClientRect().top]));
  };

  const editingHere = editing && !stacked;
  useLayoutEffect(() => {
    if (editingHere) {
      before.current = text;
      setOpen(null);
      setLeaving([]);
      stop();
      root.current?.closest(".overflow-y-auto")?.scrollTo({ top: 0 });
      loose.current.push(...fade());
      sheet.current?.querySelector("textarea")?.focus({ preventScroll: true });
      return;
    }
    if (before.current === null) return;
    // the dated view shows what the edit changed
    const was = new Set(before.current.split("\n").map((line) => line.trimEnd()));
    before.current = null;
    const changed = new Set(text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() && !was.has(line)));
    setFresh(changed);
    // a change that landed in Just Learned or Muscle Memory shows on the map itself
    if (stacked || !map.longTerm.some((each) => changed.has(each.line))) return;
    quiet.current = true;
    setMistOn(false);
    setOpen("long");
  }, [editingHere]);

  const close = (next: Kind | null = null) => {
    if (!open) return;
    const kind = open;
    rememberRows();
    setOpen(next);
    setLeaving((was) => [...was.filter((each) => each !== kind), kind]);
    void playOpen(played.current[kind] ?? [], false).then((done) => {
      if (!done) return;
      delete played.current[kind];
      setLeaving((was) => was.filter((each) => each !== kind));
      if (!next && !openNow.current) panels[kind].current?.focus({ preventScroll: true });
    });
  };

  // another card, or the one now closing, opens from where its motion is
  const toggle = (kind: Kind) => {
    if (open === kind) { close(); return; }
    setLeaving((was) => was.filter((each) => each !== kind));
    if (!played.current[kind]) setMistOn(!stacked && openMist());
    if (open) close(kind);
    else { rememberRows(); setOpen(kind); }
  };

  const outside = ({ target }: { target: EventTarget }) => {
    if (open && !stacked && !(target as Element).closest(".mm-sheet, button.mm-panel, .mm-sleep-open")) close();
  };

  useEffect(() => {
    if (!(open || editingHere) || stacked) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (editingHere) onEditing?.(false);
      else close();
    };
    // capture, so Bot details' own Escape sees it handled and stays open
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  useEffect(() => { if (!active) { setOpen(null); setLeaving([]); stop(); setFresh(new Set()); } }, [active]);

  const rest = failed ? undefined : sleep?.rest;
  const { resting = [], movedOut = [], undone } = (rest && sleep) || {};
  const back = rest && !undone ? rest.back : 0;
  const moved = movedOut.reduce((sum, { items }) => sum + items.length, 0);
  const listed = resting.length + back + moved > 0;
  const kinds = { ...KINDS, resting: resting.length ? KINDS.resting : back ? BACK : MOVED };
  useEffect(() => { if (!listed && open === "resting") close(); }, [listed]);
  // the chat's line opens the list once, when its night has arrived
  useEffect(() => {
    if (!target || !("cleanup" in target.target) || answered.has(target) || !listed || editingHere) return;
    answered.add(target);
    root.current?.closest(".overflow-y-auto")?.scrollTo({ top: 0, behavior: "instant" });
    if (open !== "resting") toggle("resting");
  }, [target, listed]);

  const title = (kind: Kind) => { const { icon: Icon, name, hint } = kinds[kind]; return (
    <>
      <span className="mm-icon"><Icon size={16} aria-hidden="true" /></span>
      <span className="mm-label">
        <span className="mm-name">{t(name)}</span>
        <span className="mm-hint">{t(hint)}</span>
      </span>
    </>
  ); };
  const fold = (kind: Kind, body: ReactNode) => stacked && (open === kind || leaving.includes(kind)) && (
    <section ref={sheets[kind]} className="mm-fold" data-leaving={kind !== open || undefined} inert={kind !== open} aria-label={t(kinds[kind].name)}>{body}</section>
  );

  const panel = (kind: Kind, icon: ReactNode, name: string, hint: string, count: number | null, foot: ReactNode, viz: ReactNode, list: ReactNode) => (
    <div className={cn("mm-slot", KINDS[kind].slot)}>
      <button ref={panels[kind]} type="button" aria-expanded={open === kind} disabled={failed} className="mm-panel" data-kind={kind} onClick={() => toggle(kind)}>
        <span className="mm-panel-top">
          <span className="mm-icon">{stage > 0 && icon}</span>
          {stage > 0 && (stacked
            ? <ChevronDown size={16} aria-hidden="true" className={cn("mm-chev transition-transform motion-reduce:transition-none", open === kind && "rotate-180")} />
            : <ChevronRight size={16} aria-hidden="true" className="mm-chev" />)}
        </span>
        <span className="mm-label">
          <span className="mm-name">{name}</span>
          <span className="mm-hint">{hint}</span>
        </span>
        {!stacked && stage > 0 && viz}
        <span className="mm-newest">{foot}</span>
        <Count kind={kind} count={count} />
      </button>
      {fold(kind, <>
        {kind === "long" && onEditing && <button type="button" className="mm-action mm-fold-edit" onClick={() => onEditing(true)}><Pencil size={13} aria-hidden="true" />{t("bot.memoryEdit")}</button>}
        {list}
      </>)}
    </div>
  );

  const newest = (fact?: string) => (fact ? <><em>{t("bot.memoryNewest")}</em>{fact}</> : failed || loading ? null : t("bot.memoryNone"));
  const count = (value: number) => (failed || loading ? null : value);
  const longList = <FactList facts={map.longTerm} day={day} fresh={fresh} long />;
  const topicList = <TopicRows botId={bot.id} topics={topics} />;
  const muscleList = map.muscle.length ? <FactList facts={map.muscle} day={day} fresh={fresh} onUndo={onUndoLesson} /> : <div className="mm-empty">{t("bot.memoryNone")}</div>;
  const restFacts = (items: (RestRow & { back?: boolean })[]) => items.map(({ text, kind, back }, index) => ({
    line: String(index), fact: text === null ? t("bot.dreamHidden") : memoryLineText(text).replace(/([?？]): /, "$1 "), at: null,
    tag: [kind && t(REST_KINDS[kind]), back && t("bot.restKindBack")].filter(Boolean).join(" · "),
  }));
  const restList = listed && (
    <>
      {resting.length + back > 0 && <FactList facts={restFacts([...resting, ...(back ? rest!.items.filter((item) => item.back) : [])])} day={day} long />}
      {movedOut.map(({ runId, at, items, choices }) => (
        <section key={runId}>
          <div className="mm-moved">
            <span>{t("bot.memoryMovedOutOn", { date: day.format(at) })}{choices > 0 && ` ${t("bot.memoryMovedOutToo", { count: choices })}`}</span>
            <MemoryUndoButton onUndo={() => sleep!.onUndoNight(runId)} />
          </div>
          <FactList facts={restFacts(items)} day={day} long />
        </section>
      ))}
    </>
  );
  const lists = { long: longList, knowledge: topicList, muscle: muscleList, resting: restList };
  const counts = { long: map.longTerm.length, knowledge: topics.length, muscle: map.muscle.length, resting: resting.length };
  const shown = editingHere ? "file" : stacked ? null : open;

  return (
    <div ref={root} className="mm" data-stacked={stacked || undefined} data-open={shown ?? undefined} data-aura={AURA} data-still={still || undefined} data-smooth={useSmooth || undefined} data-filling={loading || undefined} onClick={outside}>
      {stage > 0 && (
        <>
          <svg width="0" height="0" className="absolute" aria-hidden="true">
            <defs>
              <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="#67e8f9" />
                <stop offset=".5" stopColor="#818cf8" />
                <stop offset="1" stopColor="#a78bfa" />
              </linearGradient>
            </defs>
          </svg>
          <div className="mm-glow" aria-hidden="true" />
          <div className="mm-ray" aria-hidden="true" />
        </>
      )}
      <header className="mm-core">
        <div className="mm-brain" aria-hidden="true">
          {stage > 0 && (
            <>
              <span className="mm-orbit mm-orbit-near" />
              <span className="mm-orbit mm-orbit-far" />
              <Brain size={28} strokeWidth={1.6} stroke={`url(#${gradient})`} />
            </>
          )}
        </div>
        {failed && (
          <div role="alert" className="mm-failed">
            {t("bot.memoryLoadFailed")}
            <button type="button" className="mm-retry" onClick={onRetry}>{t("bot.memoryRetry")}</button>
          </div>
        )}
        {sleep && rest && (
          <div className="mm-night">
            <SleepLine sleep={sleep}>
              {rest.kept !== undefined && <SleepStat text={t("bot.memorySleepKept")} count={rest.kept} />}
              {listed && (
                <button ref={panels.resting} type="button" aria-expanded={open === "resting"} disabled={editingHere} className="mm-sleep-open" onClick={() => toggle("resting")}>
                  {resting.length > 0 && <SleepStat text={t("bot.memorySleepResting")} count={resting.length} />}
                  {back > 0 && <SleepStat text={t("bot.memorySleepBack")} count={back} />}
                  {resting.length + back === 0 && <SleepStat text={t("bot.memorySleepMoved")} count={moved} />}
                  <ChevronDown size={14} aria-hidden="true" className={cn("transition-transform motion-reduce:transition-none", open === "resting" && "rotate-180")} />
                </button>
              )}
            </SleepLine>
            {fold("resting", <><div className="mm-sheet-head">{title("resting")}</div>{restList}</>)}
          </div>
        )}
      </header>
      {painted && <div className="mm-smooth" aria-hidden="true" />}
      <div className="mm-grid">
        {panel("long", <Archive size={16} aria-hidden="true" />, t("bot.memoryLongTerm"), t("bot.memoryLongTermHint"), count(map.longTerm.length), newest(map.longTerm[0]?.fact),
          <span className="mm-dots" aria-hidden="true">
            {map.longTerm.slice(0, DOTS).map((each, index) => <i key={each.line} data-glow={index < 3 ? 3 : index < 10 ? 2 : each.at ? 1 : 0} />)}
          </span>, longList)}
        {painted && <div className="mm-smooth-live" aria-hidden="true" />}
        <section className="mm-live" style={stage < 2 && stacked ? { minHeight: liveHeight(bot, Math.min(map.learned.length, LEARNED_SHOWN)) } : undefined}>
          {stage > 1 && (
            <>
              <div className="mm-live-tag"><span className="mm-live-dot" />{t("bot.memoryLive")}</div>
              <div>
                <div className="mm-sec-head"><Activity size={16} aria-hidden="true" /><span className="mm-sec-name">{t("bot.memoryWorking")}</span><span className="mm-sec-hint">{t("bot.memoryWorkingHint")}</span></div>
                {task ? (
                  <div className="mm-task">
                    <div className="mm-task-goal" title={goal}>{goal}</div>
                    {task.plan.length > 0 && (
                      <>
                        <div className="mm-steps" aria-hidden="true">{Array.from({ length: bars }, (_, index) => <i key={index} data-done={index < lit || undefined} data-now={index === now || undefined} />)}</div>
                        <div className="mm-task-meta">{t("bot.memoryTaskSteps", { done, total: task.plan.length })}</div>
                      </>
                    )}
                    {nextAction && <div className="mm-task-next">{t("bot.memoryTaskNext", { action: nextAction })}</div>}
                  </div>
                ) : <div className="mm-empty">{t("bot.memoryWorkingIdle")}</div>}
              </div>
              <MemoryAsks bot={bot} />
              <div className="mm-learned">
                <div className="mm-sec-head"><Sparkle size={16} aria-hidden="true" /><span className="mm-sec-name">{t("bot.memoryLearned")}</span><span className="mm-sec-hint">{t("bot.memoryLearnedHint")}</span></div>
                {failed ? null : map.learned.length
                  ? <NotedLines text={text} messages={bot.messages} target={target} botId={bot.id} active={active} limit={LEARNED_SHOWN} />
                  : <div className="mm-empty">{t("bot.memoryNone")}</div>}
              </div>
            </>
          )}
        </section>
        {panel("knowledge", <BookOpen size={16} aria-hidden="true" />, t("bot.memoryKnowledge"), t("bot.memoryKnowledgeHint"), count(topics.length), topics.length ? topics.map((each) => each.name.replace(/\.md$/, "")).join(" · ") : newest(),
          <span className="mm-bars" aria-hidden="true">
            {topics.slice(0, 12).map((each) => <i key={each.name} style={{ height: `${Math.max(14, Math.round((each.bytes / biggest) * 100))}%` }} />)}
          </span>, topicList)}
        {panel("muscle", <Repeat size={16} aria-hidden="true" />, t("bot.memoryMuscle"), t("bot.memoryMuscleHint"), count(map.muscle.length), newest(map.muscle[0]?.fact), null, muscleList)}
        {shown === "file" && (
          <section ref={sheet} className="mm-sheet" data-kind="file" aria-label={t("bot.memoryFile")}>
            <div className="mm-sheet-head" data-mm-content="">
              <span className="mm-icon"><FileText size={16} aria-hidden="true" /></span>
              <span className="mm-label">
                <span className="mm-name">{t("bot.memoryFile")}<MemoryFileLines text={text} /></span>
                <span className="mm-hint">{t("bot.memoryThisBotHelp")}</span>
              </span>
              {saveState}
              {fileAction}
              <button type="button" className="mm-close" onClick={() => onEditing?.(false)} aria-label={t("bot.memoryClosePanel", { name: t("bot.memoryFile") })}>
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="mm-sheet-body mm-edit" data-mm-content="">{editor}</div>
          </section>
        )}
        {!stacked && !editingHere && (Object.keys(KINDS) as Kind[]).filter((kind) => kind === open || leaving.includes(kind)).map((kind) => { const { name } = kinds[kind]; return (
          <section key={kind} ref={sheets[kind]} className="mm-sheet" data-kind={kind} data-leaving={kind !== open || undefined} inert={kind !== open} aria-label={t(name)}>
            <div className="mm-sheet-head" data-mm-content="">
              {title(kind)}
              {(kind !== "resting" || resting.length > 0) && <Count kind={kind} count={counts[kind]} />}
              {kind === "long" && onEditing && (
                <button type="button" className="mm-action" onClick={() => onEditing(true)}><Pencil size={13} aria-hidden="true" />{t("bot.memoryEdit")}</button>
              )}
              <button ref={kind === open ? closeButton : undefined} type="button" className="mm-close" onClick={() => close()} aria-label={t("bot.memoryClosePanel", { name: t(name) })}>
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="mm-sheet-body" data-mm-content="">{lists[kind]}</div>
            {mistOn && (
              <>
                <div className="mm-mist" aria-hidden="true" />
                <div className="mm-specks" aria-hidden="true">
                  {SPECKS.map((each, index) => <i key={index} style={{ left: each.left, top: each.top, opacity: each.opacity, transform: `scale(${each.scale})` }} />)}
                </div>
              </>
            )}
          </section>
        ); })}
      </div>
    </div>
  );
}
