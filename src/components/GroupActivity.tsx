import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { FileText, MessagesSquare } from "lucide-react";
import { updateActivity } from "@/lib/activity-pages";
import { cn } from "@/lib/cn";
import { groupJobs, type GroupJob, type GroupJobsInput, type GroupJobsSource, type JobLine, type JobPage } from "@/lib/group-jobs";
import { localeTag, useI18n, type Translate } from "@/lib/i18n";
import { formatTime } from "@/state/store";
import { firstSentence, groupTasks, type TaskRow } from "@/lib/group-tasks";
import "./MemoryMap.css";
import { InitialsAvatar, RoomBotAvatar } from "./Avatar";
import { dayLabel } from "./DaySeparator";
import { Segmented } from "./Segmented";

const PAGE = 60;

function preview(line: Pick<JobLine, "text" | "picture" | "file"> | undefined, t: Translate) {
  if (!line) return t("groupJobs.noAnswer");
  const raw = line.text?.slice(0, 4096) ?? "";
  const plain = raw
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
    .replace(/^(?: {4}|\t).*$/gm, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s*(?:#{1,6}|[-+*>]|\d+[.)])\s+/gm, "")
    .replace(/[*_~`|]/g, "")
    .replace(/\s+/g, " ").trim()
    .replace(/^(?:@\S+\s*)+/, "");
  return plain || (line.picture || raw.includes("![") ? t("viewer.picture") : line.file || t("groupJobs.code"));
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

function activityRows(input: GroupJobsInput, lines: readonly JobLine[], limit: number, t: Translate) {
  const byId = new Map(lines.map(line => [line.id, line]));
  const bots = new Map(input.bots.map(bot => [bot.id, bot]));
  const jobs = groupJobs({ ...input, lines });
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
    const { color, mascotStyle, avatarUrl, avatarCrop, portrait } = bots.get(job.botId) ?? {};
    // Room paging replaces the source objects even when a reply has not changed.
    return {
      ...job, live: !post, target, words: action(job, t), step, color, mascotStyle, avatarUrl, avatarCrop, portrait,
      hasLine: Boolean(line), text: line?.text, file: line?.file, picture: line?.picture,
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

type Props = { source: GroupJobsSource; maximized: boolean; onClose: () => void };

export function GroupActivity(props: Props) {
  const { t, locale } = useI18n();
  const { source, maximized, onClose } = props;
  const input = useMemo(() => source.read(), [source.read]);
  const tasks = useMemo(() => groupTasks(input, t), [input, t]);
  const [selected, select] = useState("");
  const [choice, setChoice] = useState<"plan" | "replies">();
  const view = choice ?? (tasks ? "plan" : "replies");
  const now = Date.now();
  function renderRow(row: TaskRow, live: boolean) {
    const { owner, waiting, target } = row;
    const minutes = row.since && Math.floor((now - row.since) / 60_000);
    const when = row.doneAt ? formatTime(row.doneAt, localeTag(locale)) : !row.since ? row.when :
      minutes && minutes > 0 ? t("groupJobs.minutes", { count: minutes }) : t("groupJobs.new");
    const Tag = target ? "button" : "div";
    return (
      <li key={row.id}>
        <Tag data-activity-row={row.id} data-target={target} title={row.text}
          {...(target ? { type: "button" as const, "aria-current": selected === row.id || undefined,
            onClick: () => { select(row.id); source.onJump(target); onClose(); } } : {})}
          className={cn("flex w-full items-center gap-3 px-4 py-2.5 text-left", target && "hover:bg-raised/50", waiting && "relative rounded-lg needs-you-glow")}>
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center">
            {owner.bot ? <RoomBotAvatar bot={owner.bot} size={32} state="happy" animated={false} orbitRing={live} />
              : <InitialsAvatar initials={owner.name.slice(0, 1)} />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-1 text-[14px] leading-5">
              <strong className="line-clamp-2 min-w-0 break-words font-semibold">{firstSentence(row.title ?? row.text)}</strong>
              <span className={cn("ml-auto shrink-0 pl-1 text-[12px] tabular-nums text-ink-secondary", waiting && "font-medium text-accent-text")}>
                {waiting ? t("groupJobs.needsYou") : when}
              </span>
            </span>
            <span className="flex items-center gap-2 text-[13px] leading-5 text-ink-secondary">
              <span className="truncate">{owner.name}{row.detail && <> &nbsp;·&nbsp; {row.detail}</>}</span>
              {waiting && <span className="ml-auto shrink-0 text-[12px] tabular-nums">{when}</span>}
              {row.file && <span className="inline-flex min-w-0 items-center gap-1 rounded-md bg-raised px-1.5 text-[12px] text-accent-text">
                <FileText className="shrink-0" size={13} aria-hidden /><span className="truncate">{row.file}</span>
              </span>}
            </span>
          </span>
        </Tag>
      </li>
    );
  }
  return (
    <div className="verify-watch-frame show-workers" data-maximized={maximized || undefined} role="tabpanel" aria-label={t("show.activity")}>
      <div className="shrink-0 px-4 pt-3">
        <Segmented label={t("show.activity")} value={view} onChange={setChoice}
          options={[{ id: "plan", label: t("groupJobs.plan") }, { id: "replies", label: t("groupJobs.replies") }]} />
      </div>
      {view === "replies" ? <Replies {...props} input={input} /> : !tasks ? (
        <div className="activity-empty">{t("groupJobs.noPlan")}</div>
      ) : (
        <div className="group-activity" data-activity-list onKeyDown={walk}>
          <div className="px-4 pt-4 pb-1">
            <div className="flex items-baseline justify-between gap-2">
              <h2 title={tasks.goal} className="truncate text-[16px] leading-6 font-semibold tracking-[-0.01em]">{tasks.goal}</h2>
              <span className="shrink-0 text-[13px] font-medium text-accent-text">{t("groupJobs.progress", { done: tasks.done.length, total: tasks.total })}</span>
            </div>
            <div className="mm-steps" aria-hidden>{Array.from({ length: tasks.total }, (_, i) => <i key={i} data-done={i < tasks.done.length || undefined} />)}</div>
          </div>
          {(["current", "next", "done"] as const).map(key => tasks[key].length ? (
            <section key={key} aria-label={t(`groupJobs.${key}`)}>
              <h3>{t(`groupJobs.${key}`)}</h3>
              <ul>{tasks[key].map(row => renderRow(row, key === "current"))}</ul>
            </section>
          ) : null)}
        </div>
      )}
    </div>
  );
}

function Replies({ input, source, onClose }: Props & { input: GroupJobsInput }) {
  const { t, locale } = useI18n();
  const [held, setHeld] = useState<{ input: GroupJobsInput; page: JobPage; limit: number; failed?: boolean }>({ input, page: input, limit: PAGE });
  const { page, limit, failed } = held;
  const { rows, more: remaining } = useMemo(() => activityRows(held.input, page.lines, limit, t), [held.input, page.lines, limit, t]);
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
      setHeld(current => ({ ...current, limit: current.limit + PAGE }));
      return;
    }
    if (!page.older) return;
    fetching.current = true;
    setLoading(true);
    try {
      const previous = await page.older();
      setHeld(current => current.page.older === page.older
        ? { ...current, page: extend(current.page, previous), limit: current.limit + PAGE, failed: false } : current);
    } catch {
      setHeld(current => current.page.older === page.older ? { ...current, failed: true } : current);
    } finally {
      fetching.current = false;
      setLoading(false);
    }
  }, [remaining, page.older]);

  useEffect(() => {
    const el = list.current;
    if (!el || !more || loading || failed) return;
    const fill = () => {
      if (el.clientHeight && el.scrollHeight <= el.clientHeight) void older();
    };
    fill();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fill);
    observer.observe(el);
    return () => observer.disconnect();
  }, [more, loading, failed, older, rows]);

  useLayoutEffect(() => {
    const el = list.current;
    const saved = anchor.current;
    if (!el || !saved || !el.scrollTop) return;
    const row = [...el.querySelectorAll<HTMLElement>("[data-activity-row]")].find(item => item.dataset.activityRow === saved.id);
    if (row) el.scrollTop += row.offsetTop - el.scrollTop - saved.y;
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
        const row = el.scrollTop > 0 && [...el.querySelectorAll<HTMLElement>("[data-activity-row]")].find(item => item.offsetTop >= el.scrollTop);
        anchor.current = row ? { id: row.dataset.activityRow!, y: row.offsetTop - el.scrollTop } : null;
        if (el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight <= 1 && !failed) void older();
      }}>
      {!rows.length && !more && <div className="activity-empty"><MessagesSquare size={26} aria-hidden />{t("groupJobs.empty")}</div>}
      {[...sections].map(([heading, items]) => (
        <section key={heading} aria-label={heading}>
          <h3>{heading}</h3>
          <ul>
            {items.map(row => <ActivityItem key={row.id} {...row} selected={selectedId === row.id} time={row.live ? time : 0} onPick={pick} />)}
          </ul>
        </section>
      ))}
      {more && <button type="button" className="w-full py-3 text-[13px] text-accent-text hover:bg-raised/50" disabled={loading} onClick={() => void older()}>{t(failed ? "groupJobs.retry" : "groupJobs.older")}</button>}
    </div>
  );
}

const ActivityItem = memo(function ActivityItem({ selected, time, onPick, ...job }: ReturnType<typeof activityRows>["rows"][number] & {
  selected: boolean;
  time: number;
  onPick: (job: GroupJob, target: string) => void;
}) {
  const { t, locale } = useI18n();
  const { live, target, words, color, mascotStyle, avatarUrl, avatarCrop, portrait } = job;
  const bot = { name: job.bot, color, mascotStyle, avatarUrl, avatarCrop, portrait };
  const extra = job.step ?? preview(job.hasLine ? job : undefined, t);
  const minutes = Math.floor((time - job.since) / 60_000);
  const when = !live ? formatTime(job.since, localeTag(locale)) : !job.since ? "" : minutes > 0 ? t("groupJobs.minutes", { count: minutes }) : t("groupJobs.new");
  const exceptional = ["failed", "cancelled", "waiting", "unreachable"].includes(job.state);
  return (
    <li>
      <button type="button" data-activity-row={job.id} data-job-state={job.state} data-target={target} aria-current={selected || undefined}
        aria-disabled={!target || undefined} aria-label={[`${job.bot} ${words}`, extra, when].filter(Boolean).join(", ")} title={`${job.bot} ${words}\n${extra}`}
        className={cn("flex w-full items-center gap-3 px-4 py-2.5 text-left", target && "hover:bg-raised/50")}
        onClick={() => target && onPick(job, target)}>
        <span aria-hidden className="flex size-8 shrink-0 items-center justify-center">
          <RoomBotAvatar bot={bot} size={32} state="happy" animated={false} orbitRing={job.state === "working"} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1 text-[14px] leading-5">
            <strong className="truncate font-semibold">{job.bot}</strong>{" "}
            <span className={cn("max-w-[65%] shrink-0 truncate", exceptional && "text-accent-text")}>{words}</span>
            <span className="ml-auto shrink-0 pl-1 text-[12px] tabular-nums text-ink-secondary">{when}</span>
          </span>
          <span className="block truncate text-[13px] leading-5 text-ink-secondary">{extra}</span>
        </span>
      </button>
    </li>
  );
});
