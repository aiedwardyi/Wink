import { Component, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  Bot, Check, ChevronRight, CircleCheck, Ellipsis, FileText, Globe, Image as ImageIcon, MessageCircleQuestion, MessagesSquare, Monitor, Pencil, Play, Search, SquareTerminal, type LucideIcon,
} from "lucide-react";
import type { ToolStep } from "../../shared/tool-step";
import { updateActivity } from "@/lib/activity-pages";
import { localLinks } from "@/lib/chat-media";
import { cn } from "@/lib/cn";
import { groupJobs, type GroupJob, type GroupJobsInput, type GroupJobsSource, type JobFile, type JobLine, type JobPage } from "@/lib/group-jobs";
import { localeTag, useI18n, type Translate } from "@/lib/i18n";
import { formatTime } from "@/state/store";
import { firstSentence, groupTasks, stepOf, type TaskRow } from "@/lib/group-tasks";
import { PLAN_DRAW_EASE, PLAN_EASE } from "@/lib/motion-character";
import { reducedMotion } from "@/lib/phone-swipe";
import type { KeptTab } from "@/lib/show-pane";
import { InitialsAvatar, RoomBotAvatar } from "./Avatar";
import { dayLabel } from "./DaySeparator";
import "./GroupActivity.css";
import { checksDrawn, movePlan, planShot, type PlanShot } from "./GroupActivityMotion";
import { useStage } from "./MemoryMapStage";
import { Segmented } from "./Segmented";
import { BADGE, useSeen } from "./ShowCard";
import { AttachmentMediaThumb, MediaThumb } from "./ShowMedia";

const PAGE = 60;
// more than the tallest pane shows at once: these rows paint first
const SCREEN = 24;
// older rows join while the reader scrolls, so few at a time
const OLDER = 40;
// two lines of the widest pane
const SAID_MAX = 480;

// Stands around what a sentence leaves out: a file's name, or nothing for a picture, a table or code.
const CUT = "\uE000";
const CUTS = `${CUT}[^${CUT}]*${CUT}(?:[\\s,]*${CUT}[^${CUT}]*${CUT})*`;
const CUTS_END = `${CUTS}[ \\t,.]*(?=\\n|$)`;
const AFTER_COLON = new RegExp(`(?:[ \\t]*[:：]|[ \\t]+[—–-])\\s*${CUTS_END}`, "g");
const OWN_LINE = new RegExp(`^[ \\t]*${CUTS_END}`, "gm");
const IN_FRONT = new RegExp(`^[ \\t]*${CUTS}[ \\t]*[:：—–-][ \\t]+`, "gm");
const ENDED = /[.!?…:;,。！？、]["'”’)\]]*$|\p{Extended_Pictographic}\uFE0F?$/u;

/** A message as plain sentences. When its row shows the files (`shown`), their names stay only inside a sentence. */
function sentences(raw: string, shown: boolean) {
  const blocks = raw.slice(0, 4096)
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, `\n${CUT + CUT}\n`)
    .replace(/^(?: {4}|\t).*$/gm, "")
    .replace(/(!?)\[([^\]]*)\]\((?:<[^>]*>|[^()]*(?:\([^()]*\)[^()]*)*)\)/g, (link: string, picture: string, name: string) =>
      picture ? CUT + CUT : shown && localLinks(link).some(path => /\.\w+$/.test(path)) ? CUT + name + CUT : name)
    .replace(/<\/?[a-z!][^>]*>/gi, " ")
    .replace(/^[ \t]*\|.*$/gm, CUT + CUT)
    .replace(/^[ \t]*([-*_=])[ \t]*(?:\1[ \t]*){2,}$/gm, "")
    .replace(/^[ \t]*(?:#{1,6}[ \t]+(.*)|(\*\*[^*\n]+\*\*:?))[ \t]*$/gm, (_line, heading?: string, bold?: string) => `\n\n${heading ?? bold}\n\n`)
    .replace(/^[ \t]*(?:>[ \t]?)*(?:[-+*•]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "\n\n")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/`+|\*{2,}|~~|(?<!\w)__+|__+(?!\w)/g, "")
    .replace(/[*_](?<!\w[*_](?=\w))(?<!\s[*_](?=\s))/g, "")
    .replace(/\\(?=[^\w\s])/g, "")
    .replace(AFTER_COLON, ".").replace(OWN_LINE, "\n\n").replace(IN_FRONT, "")
    .replaceAll(CUT, "").split(/\n[ \t]*\n/);
  let text = "";
  for (const block of blocks) {
    const part = block.replace(/\s+/g, " ").trim();
    if (part) text += !text ? part : `${ENDED.test(text) ? "" : /^\p{Ll}/u.test(part) ? "," : "."} ${part}`;
    if (text.length > SAID_MAX) break;
  }
  text = text.replace(/^(?:@\S+\s*)+/, "");
  return text.length > SAID_MAX ? `${text.slice(0, SAID_MAX).replace(/\s\S{0,30}$/, "")}…` : text;
}

function action(job: GroupJob, t: Translate) {
  const name = job.asker;
  switch (job.state) {
    case "working": return name === null ? t("groupJobs.forYou") : name ? t("groupJobs.for", { name }) : t("groupJobs.working");
    case "queued": return t("groupJobs.queued");
    case "failed": return t("groupJobs.couldntFinish");
    case "cancelled": return t("groupJobs.cancelled");
    case "waiting": return t("groupJobs.needsSomeone");
    case "unreachable": return t("groupJobs.offline");
    case "done": return name === null ? t("groupJobs.answeredYou") : name ? t("groupJobs.answered", { name }) : t(job.askId ? "groupJobs.reply" : "groupJobs.posted");
  }
}

/** A picture a bot put up on the way to a text answer belongs to that answer: one event, one row. */
function joinPictures(jobs: readonly GroupJob[], lines: readonly JobLine[]) {
  const place = new Map(lines.map((line, at) => [line.id, at]));
  const nextAnswer = new Map<string, GroupJob>();
  const pictures = new Map<string, JobLine[]>();
  const rows = jobs.filter(job => {
    const at = place.get(job.id);
    if (at === undefined || !job.answerId) return true;
    const line = lines[at]!;
    const answer = nextAnswer.get(job.botId);
    // In a group on this PC the picture names no ask: it belongs to the turn it was made in.
    if (answer?.askId && line.picture && (line.tie ? line.tie === answer.askId : (place.get(answer.askId) ?? -1) < at)) {
      pictures.set(answer.id, [line, ...pictures.get(answer.id) ?? []]);
      return false;
    }
    if (job.askId && !line.picture) nextAnswer.set(job.botId, job);
    return true;
  });
  return { rows, pictures };
}

function activityRows(input: GroupJobsInput, lines: readonly JobLine[], limit: number, t: Translate) {
  const byId = new Map(lines.map(line => [line.id, line]));
  const bots = new Map(input.bots.map(bot => [bot.id, bot]));
  const { rows: jobs, pictures } = joinPictures(groupJobs({ ...input, lines }), lines);
  const count = jobs.filter(job => !byId.has(job.id)).length + limit;
  const rows = jobs.slice(0, count).map(job => {
    const post = byId.get(job.id);
    const work = !post && input.working.find(bot => bot.id === job.botId);
    const askId = job.askId;
    const ask = askId ? byId.get(askId) : undefined;
    const target = job.answerId ?? askId ?? post?.id;
    const step = work && job.state === "working"
      ? work.label || t(work.step ? `activity.${work.step}` : "activity.preparing")
      : undefined;
    const line = post?.end || !post ? ask : post;
    const posted = (pictures.get(job.id) ?? []).flatMap(row => row.files?.() ?? []);
    const own = (!step && line?.files?.()) || [];
    // As in the chat: once a turn has put up a picture, its answer does not show the ones it links.
    const files = posted.length ? [...posted, ...own.filter(file => !file.image)] : own;
    const { color, mascotStyle, avatarUrl, avatarCrop, portrait } = bots.get(job.botId) ?? {};
    // Room paging replaces the source objects even when a reply has not changed.
    return {
      ...job, live: !post, target, words: action(job, t), step, tool: step && work ? stepOf(work, step, t) : undefined, color, mascotStyle, avatarUrl, avatarCrop, portrait,
      hasLine: Boolean(line), text: line?.text, file: line?.file, picture: line?.picture, files,
    };
  });
  return { rows, more: jobs.length > count };
}

function walk(event: KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (!step && event.key !== "Home" && event.key !== "End") return;
  const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const at = items.indexOf(event.target as HTMLButtonElement);
  if (at < 0) return;
  event.preventDefault();
  items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : at + step]?.focus();
}

function extend(page: JobPage, older: JobPage): JobPage {
  const seen = new Set(page.lines.map(line => line.id));
  return { ...page, lines: [...older.lines.filter(line => !seen.has(line.id)), ...page.lines], older: older.older };
}

type Props = { source: GroupJobsSource; maximized: boolean; kept?: KeptTab; onClose: () => void };

export function GroupActivity(props: Props) {
  const { t } = useI18n();
  const { source, maximized, onClose } = props;
  const input = useMemo(() => source.read(), [source.read]);
  const tasks = useMemo(() => groupTasks(input, t), [input, t]);
  const [selected, select] = useState("");
  const [choice, setChoice] = useState<"plan" | "replies">();
  const view = choice ?? (tasks?.saved ? "plan" : "replies");
  return (
    <div className="verify-watch-frame show-workers" data-maximized={maximized || undefined} data-kept={props.kept} inert={props.kept ? true : undefined} role="tabpanel" aria-label={t("show.activity")}>
      <div className="shrink-0 px-4 pt-3">
        <Segmented label={t("show.activity")} value={view} onChange={setChoice}
          options={[{ id: "plan", label: t("groupJobs.plan") }, { id: "replies", label: t("groupJobs.replies") }]} />
      </div>
      {view === "replies" ? <Replies {...props} input={input} /> : !tasks ? (
        <div className="activity-empty">{t("groupJobs.noPlan")}</div>
      ) : (
        <Plan tasks={tasks} source={source} onClose={onClose} selected={selected} onSelect={select} />
      )}
    </div>
  );
}

type Tasks = NonNullable<ReturnType<typeof groupTasks>>;

interface PlanView {
  tasks: Tasks;
  pile: readonly TaskRow[];
  cards: readonly TaskRow[];
  rest: readonly TaskRow[];
  /** Steps that ended in view and still draw their check. */
  ended: readonly string[];
}

const onCard = (row: TaskRow) => row.state === "run" || row.state === "ask" || row.state === "queued";

/** Finished steps in the pile, steps at work or asking on cards, the rest below. With nothing left to do, the last one stays out. */
function layPlan(tasks: Tasks): PlanView {
  const open = [...tasks.current, ...tasks.next].sort((a, b) => a.place - b.place);
  return {
    tasks, ended: [],
    pile: open.length ? tasks.done : tasks.done.slice(1),
    cards: open.length ? open.filter(onCard) : tasks.done.slice(0, 1),
    rest: open.filter(row => !onCard(row)),
  };
}

/** A step that ends in view keeps its place until its check is drawn, and what comes after it waits for that. */
function nextPlan(held: PlanView, tasks: Tasks): PlanView {
  const done = new Set(tasks.done.map(row => row.key));
  const ended = [...held.cards, ...held.rest].filter(row => done.has(row.key) && (row.state !== "done" || held.ended.includes(row.key))).map(row => row.key);
  if (!ended.length) return layPlan(tasks);
  const fresh = new Map([...tasks.current, ...tasks.next, ...tasks.done].map(row => [row.key, row]));
  const update = (row: TaskRow) => fresh.get(row.key) ?? row;
  return {
    tasks, pile: held.pile, cards: held.cards.map(update), rest: held.rest.map(row => done.has(row.key) ? update(row) : row),
    ended: ended.join() === held.ended.join() ? held.ended : ended,
  };
}

/** Shows the page to the motion as it was, just before React changes it. */
class PlanMoves extends Component<{ list: RefObject<HTMLDivElement | null>; rows: string; words: string; open: boolean; children: ReactNode }> {
  getSnapshotBeforeUpdate(prev: PlanMoves["props"]) {
    const { list, rows, words } = this.props;
    return prev.rows !== rows || prev.words !== words ? planShot(list.current!, prev.rows !== rows) : null;
  }
  componentDidUpdate(prev: PlanMoves["props"], _state: PlanMoves["state"], before: PlanShot | null) {
    if (before) movePlan(this.props.list.current!, before, prev.open !== this.props.open);
  }
  render() { return this.props.children; }
}

/** What it holds rolls over when `value` changes; the old one leaves from the slot beside it. */
function Swap({ name, value, className, children = value }: { name: string; value: string; className?: string; children?: ReactNode }) {
  return <span className={cn("plan-swap", className)}><span key={value} data-swap={name} data-roll>{children}</span><i aria-hidden /></span>;
}

// SAFETY: React sets custom properties as they are; its style type leaves them out.
const CURVES = { "--plan-ease": PLAN_EASE, "--plan-draw": PLAN_DRAW_EASE } as CSSProperties;

function Plan({ tasks, source, onClose, selected, onSelect }: Omit<Props, "maximized"> & { tasks: Tasks; selected: string; onSelect: (key: string) => void }) {
  const { t, locale } = useI18n();
  const [held, hold] = useState(() => layPlan(tasks));
  if (held.tasks !== tasks) hold(reducedMotion() ? layPlan(tasks) : nextPlan(held, tasks));
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const { pile, cards, rest, ended } = held;
  useLayoutEffect(() => {
    if (!ended.length) return;
    let current = true;
    void checksDrawn(list.current!, ended).then(() => { if (current) hold(plan => layPlan(plan.tasks)); });
    return () => { current = false; };
  }, [ended]);

  const total = pile.length + cards.length + rest.length;
  const busy = cards.filter(row => row.state === "run" || ended.includes(row.key)).length;
  const done = pile.length + cards.filter(row => row.state === "done" && !ended.includes(row.key)).length;
  const mode = cards.some(row => row.state === "ask") ? "ask" : busy ? "run" : done === total ? "done" : "rest";
  const at = pile.length + 1;
  const steps = busy > 1 ? `${at}–${at + busy - 1}` : `${at}`;
  const [before, after] = t(busy > 1 ? "groupJobs.steps" : "groupJobs.step", { total }).split("{at}");
  const [countBefore, countAfter] = t("groupJobs.pile").split("{count}");
  const rows = [
    ...(open ? pile.toReversed().map(row => ({ row, kind: "old" as const })) : []),
    ...cards.map(row => ({ row, kind: "card" as const })), ...rest.map(row => ({ row, kind: "row" as const })),
  ];
  const lastRun = cards.findLast(row => row.state === "run");
  const pick = (row: TaskRow) => { onSelect(row.key); source.onJump(row.target!); onClose(); };
  const now = Date.now();
  const when = (row: TaskRow) => {
    if (row.doneAt) return formatTime(row.doneAt, localeTag(locale));
    if (!row.since) return row.when;
    const minutes = Math.floor((now - row.since) / 60_000);
    return minutes > 0 ? t("groupJobs.minutes", { count: minutes }) : t("groupJobs.new");
  };

  return (
    <div ref={list} className="group-activity" data-activity-list onKeyDown={walk} style={CURVES}>
      <PlanMoves list={list} open={open} rows={[open, ...rows.map(({ row, kind }) => `${kind} ${row.state === "ask"} ${row.key}`)].join("\n")} words={[mode, steps, ...cards.map(row => row.state + row.detail)].join("\n")}>
        <div className="activity-head">
          <h2 title={tasks.goal} className="line-clamp-2 min-w-0">{tasks.goal}</h2>
          <span className="activity-pills">
            {(tasks.saved || mode === "ask") && <span key={mode} className="activity-pill" data-state={mode} data-swap="pill">
              {mode === "done" && <Check size={12} strokeWidth={2.5} aria-hidden />}
              {mode === "run" ? <span>{before}<Swap name="at" value={steps} /><span className="opacity-80">{after}</span></span>
                : mode === "rest" ? t("groupJobs.progress", { done, total }) : t(mode === "ask" ? "groupJobs.needsYou" : "groupJobs.allDone")}
            </span>}
            <i aria-hidden />
          </span>
        </div>
        <div className="plan-list">
          <ul>
            {pile.length > 0 && (
              <li key="" data-plan-row="" data-kind="pile" data-state="done">
                <StepCircle kind="pile" state="done" line={rows.length > 0} near={rows[0] && far(rows[0], ended)} />
                <button type="button" aria-expanded={open} className="plan-pile hover:bg-raised/50" onClick={() => setOpen(!open)}>
                  <span>{countBefore}<Swap name="count" value={String(pile.length)} />{countAfter}</span><ChevronRight size={14} aria-hidden />
                </button>
              </li>
            )}
            {rows.map(({ row, kind }, i) => {
              const fresh = ended.includes(row.key);
              const next = rows[i + 1];
              return (
                <li key={row.key} data-plan-row={row.key} data-kind={kind} data-state={row.state}>
                  <StepCircle kind={kind} state={row.state} fresh={fresh} flow={row === lastRun} line={Boolean(next)} near={next && far(next, ended)} />
                  <PlanStep key={kind} row={row} kind={kind} when={when(row)} selected={selected === row.key} onPick={pick} />
                </li>
              );
            })}
          </ul>
          <div className="plan-ghosts" aria-hidden />
        </div>
      </PlanMoves>
    </div>
  );
}

type StepKind = "old" | "card" | "row";

/** A circle with no halo leaves more of the line above it. */
const far = ({ row, kind }: { row: TaskRow; kind: StepKind }, ended: readonly string[]) => kind === "card" && !ended.includes(row.key) && (row.state === "done" || row.state === "queued");

const CHECK = <path className="plan-check" pathLength={100} d="M-5.7 .5-1.9 4.2 5.8-3.9" />;
const ASK = <path d="M-3.7-3.4C-3.4-5.7-1.6-6.9.2-6.9 2.4-6.9 4-5.5 4-3.5 4-.7.2-.6.2 2.3M.2 6.3V6.4" />;

const StepCircle = memo(function StepCircle({ kind, state, fresh, flow, line, near }: {
  kind: StepKind | "pile"; state: TaskRow["state"]; fresh?: boolean; flow?: boolean; line: boolean; near?: boolean;
}) {
  const moves = kind === "card" || kind === "row";
  return (
    <>
      {line && <span aria-hidden className="plan-line" data-state={state} data-fresh={fresh || undefined} data-far={near || undefined}><i />{moves && <i className="plan-flow" data-idle-hide data-flow={flow || undefined} />}</span>}
      <span aria-hidden className="plan-dot" data-kind={kind} data-state={state} data-fresh={fresh || undefined}>
        <span>
          {moves && <><i className="plan-glow" /><i className="plan-glow plan-ok" /><i className="plan-halo" /><i className="plan-halo plan-ok" /></>}
          <i className="plan-disc" />{moves && <i className="plan-disc plan-on" />}<i className="plan-disc plan-ok" />
          <svg viewBox="-28 -28 56 56">{CHECK}</svg>
          {moves && <span className="plan-turn" data-idle-hide><svg viewBox="-28 -28 56 56"><circle r={14.5} pathLength={100} /><circle r={14.5} pathLength={100} className="plan-ok" /></svg></span>}
          {moves && <i className={cn("plan-ask", state === "ask" && "needs-you-glow")}><svg viewBox="-28 -28 56 56">{ASK}</svg></i>}
        </span>
      </span>
    </>
  );
});

/** The icons the chat gives these steps. */
const STEP_ICONS = {
  runningCommand: SquareTerminal, readingFile: FileText, writingFile: Pencil, editingFile: Pencil, searchingWeb: Globe, readingPage: Globe, searching: Search,
  lookingAtScreen: Monitor, usingComputer: Monitor, openingPage: Globe, checkingWho: Bot, askingTeammate: Bot,
} satisfies Record<ToolStep, LucideIcon>;

/** With `mark`, the step's circle stands small on the face's corner. */
function Face({ owner, size, live, mark }: { owner: TaskRow["owner"]; size: number; live?: boolean; mark?: "ask" | "done" }) {
  return (
    <span aria-hidden className="activity-face">
      {owner.bot ? <RoomBotAvatar bot={owner.bot} size={size} state="happy" animated={false} orbitRing={live} /> : <InitialsAvatar initials={owner.name.slice(0, 1)} size={size} />}
      {mark && <svg viewBox="-13.75 -13.75 27.5 27.5" className={cn("plan-dot", mark === "ask" ? "plan-ask" : "plan-disc plan-ok")} data-kind="mark" data-state={mark}>{mark === "ask" ? ASK : CHECK}</svg>}
    </span>
  );
}

function FileChip({ name }: { name: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1 rounded-md bg-raised px-1.5 text-[12px] leading-5 text-accent-text">
      <FileText className="shrink-0" size={13} aria-hidden /><span className="truncate">{name}</span>
    </span>
  );
}

function PlanStep({ row, kind, when, selected, onPick }: { row: TaskRow; kind: StepKind; when?: string; selected: boolean; onPick: (row: TaskRow) => void }) {
  const { t } = useI18n();
  const { owner, target } = row;
  const state = kind === "row" && row.state !== "done" ? "todo" : row.state;
  const said = state === "run" ? t("groupJobs.current") : state === "ask" ? t("groupJobs.needsYou") : state === "done" ? t("groupJobs.done")
    : state === "queued" ? row.detail! : t("groupJobs.next");
  const words = state === "done" ? said : row.detail;
  const title = firstSentence(row.title ?? row.text);
  const Tag = target ? "button" : "div";
  const lines = kind === "card" ? "line-clamp-3" : kind === "old" ? "truncate" : "line-clamp-2";
  const Icon = state === "done" ? CircleCheck : state === "ask" ? MessageCircleQuestion : row.step ? STEP_ICONS[row.step] : Ellipsis;
  const name = kind === "card" && state === "run"
    ? <strong className="activity-title thinking-shimmer"><span className={lines}>{title}</span><span className="thinking-sheen" data-idle-hide aria-hidden><span><span className={lines}>{title}</span></span></span></strong>
    : <strong className={cn("activity-title", lines)}>{title}</strong>;
  return (
    <Tag data-activity-row={row.id} data-target={target} title={row.text}
      {...(target ? {
        type: "button" as const, "aria-current": selected || undefined, "aria-label": `${row.title ?? row.text}, ${said}`,
        "aria-description": [owner.name, kind === "card" && words !== said && words, row.file, when].filter(Boolean).join(", "), onClick: () => onPick(row),
      } : {})}
      className={cn(kind === "card" ? "activity-card" : "activity-row", kind === "old" && "plan-old", target && kind !== "card" && "hover:bg-raised/50", state === "ask" && "relative needs-you-glow")}>
      {kind === "card" ? <>
        <Face owner={owner} size={32} live={state === "run"} />
        <span className="min-w-0">{name}<span className="activity-who">{owner.name}</span></span>
        <span className="activity-time">{state === "ask" ? <><b>{said}</b>{when}</> : when}</span>
        <Swap name={`words ${row.key}`} value={`${state} ${words}`} className="activity-line">
          <span className="activity-words" data-state={state}>
            {words && <><Icon size={15} aria-hidden /><span className={state === "ask" ? "line-clamp-2" : "truncate"}>{words}</span></>}{row.file && <FileChip name={row.file} />}
          </span>
        </Swap>
      </> : kind === "old" ? <>
        <Face owner={owner} size={16} />{name}{row.file && <FileChip name={row.file} />}<span className="activity-time">{when}</span>
      </> : <>
        <span className="min-w-0 flex-1">{name}<span className="activity-who"><Face owner={owner} size={16} />{owner.name}</span></span>
        <span className="activity-time">{when}</span>
      </>}
      {!target && words !== said && <span className="sr-only">{said}</span>}
    </Tag>
  );
}

function Replies({ input, source, onClose }: Props & { input: GroupJobsInput }) {
  const { t, locale } = useI18n();
  const [held, setHeld] = useState<{ input: GroupJobsInput; page: JobPage; limit: number; failed?: boolean }>({ input, page: input, limit: PAGE });
  const { page, limit, failed } = held;
  const first = useStage(1) === 0;
  const { rows, more: remaining } = useMemo(() => activityRows(held.input, page.lines, first ? SCREEN : limit, t), [held.input, page.lines, limit, first, t]);
  const now = rows.filter(row => row.live);
  const history = rows.slice(now.length);
  const [selected, select] = useState<{ id: string; askId?: string; botId: string }>();
  const [loading, setLoading] = useState(false);
  const fetching = useRef(false);
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ id: string; y: number } | null>(null);
  const [time, setTime] = useState(Date.now);
  const ticking = now.some(row => row.since);
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setTime(Date.now()), 15_000);
    return () => clearInterval(id);
  }, [ticking]);

  if (held.input !== input) {
    const next = updateActivity(page, input);
    const posted = (line: JobLine) => line.author.kind === "bot" && !line.progress;
    const added = next.lines.filter(posted).length - page.lines.filter(posted).length;
    setHeld({ input, page: next, limit: next === input ? PAGE : limit + Math.max(added, 0), failed: next !== input && failed });
  }

  const more = remaining || Boolean(page.older);
  const older = useCallback(async () => {
    if (fetching.current) return;
    if (remaining) {
      setHeld(current => ({ ...current, limit: current.limit + OLDER }));
      return;
    }
    if (!page.older) return;
    fetching.current = true;
    setLoading(true);
    try {
      const previous = await page.older();
      setHeld(current => current.page.older === page.older
        ? { ...current, page: extend(current.page, previous), limit: current.limit + OLDER, failed: false } : current);
    } catch {
      setHeld(current => current.page.older === page.older ? { ...current, failed: true } : current);
    } finally {
      fetching.current = false;
      setLoading(false);
    }
  }, [remaining, page.older]);

  useEffect(() => {
    const el = list.current;
    if (!el || !more || loading || failed || first) return;
    const fill = () => {
      if (el.clientHeight && el.scrollHeight <= el.clientHeight) void older();
    };
    fill();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fill);
    observer.observe(el);
    return () => observer.disconnect();
  }, [more, loading, failed, first, older, rows]);

  useLayoutEffect(() => {
    const el = list.current;
    const saved = anchor.current;
    if (!el || !saved || !el.scrollTop) return;
    const row = [...el.querySelectorAll<HTMLElement>("[data-activity-row]")].find(item => item.dataset.activityRow === saved.id);
    if (row) el.scrollTop += row.parentElement!.offsetTop - el.scrollTop - saved.y;
  }, [rows]);

  const actions = useRef({ source, onClose });
  useLayoutEffect(() => { actions.current = { source, onClose }; }, [source, onClose]);
  const pick = useCallback((job: GroupJob, target: string) => {
    const { source, onClose } = actions.current;
    select({ id: job.id, askId: job.askId, botId: job.botId });
    source.onJump(target);
    onClose();
  }, []);

  const selectedId = rows.find(row => row.id === selected?.id && row.askId === selected.askId)?.id ??
    (selected?.askId && rows.find(row => row.botId === selected.botId && row.askId === selected.askId)?.id);
  const sections = new Map<string, typeof rows>();
  if (now.length) sections.set(t("groupJobs.now"), now);
  let day = "";
  let label = "";
  for (const row of history) {
    const key = new Date(row.since).toDateString();
    if (key !== day) {
      day = key;
      label = dayLabel(row.since, t, locale);
      if (!sections.has(label)) sections.set(label, []);
    }
    sections.get(label)!.push(row);
  }

  return (
    <div ref={list} aria-busy={loading} data-activity-list className="group-activity" onKeyDown={walk}
      onScroll={({ currentTarget: el }) => {
        const row = el.scrollTop > 0 && [...el.querySelectorAll<HTMLElement>("[data-activity-row]")].find(item => item.parentElement!.offsetTop >= el.scrollTop);
        anchor.current = row ? { id: row.dataset.activityRow!, y: row.parentElement!.offsetTop - el.scrollTop } : null;
        if (el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight <= 1 && !failed) void older();
      }}>
      {!rows.length && !more && <div className="activity-empty"><MessagesSquare size={26} aria-hidden />{t("groupJobs.empty")}</div>}
      {[...sections].map(([heading, items]) => (
        <section key={heading} aria-label={heading}>
          <h3>{heading}</h3>
          <ul className="activity-log">
            {items.map(row => <ActivityItem key={row.id} {...row} selected={selectedId === row.id} time={row.live ? time : 0} onPick={pick} />)}
          </ul>
        </section>
      ))}
      {more && <button type="button" className="w-full py-3 text-[13px] text-accent-text hover:bg-raised/50" disabled={loading} onClick={() => void older()}>{t(failed ? "groupJobs.retry" : "groupJobs.older")}</button>}
    </div>
  );
}

type Item = ReturnType<typeof activityRows>["rows"][number] & { selected: boolean; time: number; onPick: (job: GroupJob, target: string) => void };

/** A page that is read again brings new file objects: a row changes only when they show something else. */
function sameItem({ files: had, ...before }: Item, { files, ...after }: Item) {
  const old = Object.values(before);
  return had.length === files.length && files.every((file, i) => file.src === had[i]!.src && file.name === had[i]!.name) && Object.values(after).every((value, i) => value === old[i]);
}

const ActivityItem = memo(function ActivityItem({ selected, time, onPick, ...job }: Item) {
  const { t, locale } = useI18n();
  const { live, target, words, step, tool, color, mascotStyle, avatarUrl, avatarCrop, portrait } = job;
  const said = step ?? (job.hasLine ? sentences(job.text ?? "", job.files.length > 0) : t("groupJobs.noAnswer"));
  // a picture without an address still shows as one
  const files = !job.files.length && !said && job.picture ? [{ name: "", image: true }] : job.files;
  const text = said || (files.length ? "" : job.file ?? t("groupJobs.code"));
  const brought = new Set(files.map(file => file.image ? t("viewer.picture") : file.name));
  const minutes = Math.floor((time - job.since) / 60_000);
  const when = !live ? formatTime(job.since, localeTag(locale)) : !job.since ? "" : minutes > 0 ? t("groupJobs.minutes", { count: minutes }) : t("groupJobs.new");
  // Green is for an answer, as it is for a step that ended; what a bot posts by itself is only news.
  const kind = job.state === "waiting" ? "ask" : job.state === "done" && !job.askId ? "post" : job.state;
  const Icon = tool ? STEP_ICONS[tool] : Ellipsis;
  return (
    <li>
      <button type="button" data-activity-row={job.id} data-job-state={job.state} data-target={target} aria-current={selected || undefined}
        aria-disabled={!target || undefined} aria-label={[`${job.bot} ${words}`, text, ...brought, when].filter(Boolean).join(", ")} title={[`${job.bot} ${words}`, text].filter(Boolean).join("\n")}
        className={cn("activity-row", target && "hover:bg-raised/50")}
        onClick={() => target && onPick(job, target)}>
        <Face owner={{ name: job.bot, bot: { id: job.botId, name: job.bot, color, mascotStyle, avatarUrl, avatarCrop, portrait } }} size={32} live={job.state === "working"} mark={kind === "ask" || kind === "done" ? kind : undefined} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1">
            <strong className="activity-title truncate">{job.bot}</strong>{" "}
            <span className="activity-did max-w-[65%] shrink-0 truncate" data-state={kind}>{words}</span>
            <span className="activity-time">{when}</span>
          </span>
          {step ? <span className="activity-who"><Icon size={15} aria-hidden /><span className="truncate">{step}</span></span> : text && <span className="activity-who line-clamp-2">{text}</span>}
          {files.length > 0 && <Shots files={files} />}
        </span>
      </button>
    </li>
  );
}, sameItem);

const NO_PICTURE = <ImageIcon size={18} aria-hidden />;

/** What a row brought: the first three, then how many more. */
function Shots({ files }: { files: readonly JobFile[] }) {
  const box = useRef<HTMLSpanElement>(null);
  const seen = useSeen(box, true);
  const first = files.slice(0, 3);
  return (
    <span ref={box} className="activity-shots">
      {first.map(({ name, src, image, video, retryPicture }, i) => !image && !video ? <FileChip key={i} name={name} /> : (
        <span key={i} className="activity-shot">
          {!src ? NO_PICTURE : seen && (retryPicture ? <AttachmentMediaThumb key={src} src={src} lost={NO_PICTURE} /> : <MediaThumb key={src} src={src} clip={video} lost={NO_PICTURE} />)}
          {video && <span className={BADGE}><Play size={9} aria-hidden className="ml-px fill-current" /></span>}
        </span>
      ))}
      {files.length > 3 && <span className={first.some(file => file.image || file.video) ? "activity-shot" : undefined}>+{files.length - 3}</span>}
    </span>
  );
}
