import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, GitBranch, GitCommitHorizontal, GitPullRequest, GitPullRequestDraft, X } from "lucide-react";
import { auditPrompt } from "../../shared/github-prompt";
import type { MapPrChecks, MapPrRow, MapPrRun, MapPrs } from "../../shared/map-flow";
import { agoText } from "@/lib/ago";
import { request } from "@/lib/api-request";
import { CARD_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { botDraftId } from "@/lib/drafts";
import { useI18n } from "@/lib/i18n";
import { fresh, Kept, stale, type Answer } from "@/lib/kept";
import { closePane } from "@/lib/verify-watch";
import { useStoreDispatch } from "@/state/store";
import { holdToOpen } from "./MessageMenu";
import { Segmented } from "./Segmented";

export type CodePage = "changes" | "prs";
/** The chat beside the list: Audit writes there. */
export interface PrChat { botId: string; threadId?: string; botName: string; phone: boolean }
type T = ReturnType<typeof useI18n>["t"];

const LIST_POLL = 60_000;
const RUN_POLL = 30_000;
const COUNT_POLL = 300_000;

/** at: when GitHub said it. here: the server has answered during this visit. */
interface Got { prs: MapPrs | null; threadId?: string; at?: number; here?: boolean }
const lists = new Kept<Got>();

/** The open pull requests of the project the pane looks at: the last list at once, then GitHub's answer. Null without a GitHub project. */
export function usePrs(base: string, threadId: string | undefined, worker: string, active: boolean, listed: boolean, project?: string | null) {
  const key = [base, project, threadId, worker].join("\0");
  const [got, setGot] = useState<Answer<Got>>(() => lists.get(key) ?? { shown: { prs: null } });
  const left = Boolean(got.shown.prs?.away) && got.shown.threadId !== threadId;
  const [tries, setTries] = useState(0);
  const shown = useRef<string>(undefined);
  useEffect(() => {
    if (left) shown.current = undefined;
    setGot(stale);
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asking = false;
    const hidden = () => document.visibilityState === "hidden";
    const ask = (cached?: boolean) => request(`${base}/prs?${new URLSearchParams({ worker, ...threadId && { thread: threadId }, ...cached && { cached: "1" } })}`, { signal: controller.signal }).then((data: MapPrs | null) => data);
    const read = async () => {
      clearTimeout(timer);
      if (asking || hidden()) return;
      asking = true;
      let wait = listed ? LIST_POLL : COUNT_POLL;
      try {
        if (shown.current !== worker) {
          const last = await ask(true);
          if (controller.signal.aborted) return;
          const first = shown.current === undefined;
          shown.current = worker;
          // The saved list has no minutes: the same project's list on screen is the better one.
          setGot(({ shown: old }) => ({ shown: first && !last ? old : { ...old, threadId, here: true, prs: last && old.prs?.url === last.url ? { ...old.prs, away: last.away } : last } }));
          if (hidden()) { asking = false; return; }
        }
        const data = await ask();
        if (controller.signal.aborted) return;
        const next: Got = { threadId, prs: data, at: data?.failed ?? Date.now(), here: true };
        if (data) lists.set(key, { ...next, here: false });
        else lists.delete(key);
        setGot(data?.failed ? { shown: next } : fresh(next));
        if (!data) wait = COUNT_POLL;
        else if (listed && data.rows.some(row => row.run)) wait = RUN_POLL;
      } catch {
        // The list on screen stays and says how old it is.
        if (!controller.signal.aborted) setGot(({ shown: old }) => ({ shown: old.prs && old.at ? { ...old, prs: { ...old.prs, failed: old.at } } : old }));
      }
      asking = false;
      if (!controller.signal.aborted) timer = setTimeout(read, wait);
    };
    const back = () => { if (hidden()) setGot(stale); else void read(); };
    void read();
    document.addEventListener("visibilitychange", back);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", back); };
  }, [base, threadId, worker, active, listed, tries, key]);
  const list: Answer<MapPrs> | null = left || !got.shown.prs ? null : { shown: got.shown.prs, confirmed: got.confirmed?.prs ?? undefined };
  return { list, here: got.shown.here, retry: () => setTries(tries + 1) };
}

/** "5 min ago", "2 hours ago", "40 days ago": always days, never weeks. */
function lastText(at: number, t: T) {
  const minutes = Math.floor((Date.now() - at) / 60_000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (minutes < 60) return t("code.prs.minAgo", { count: Math.max(1, minutes) });
  if (hours < 24) return t(hours === 1 ? "code.prs.hourAgo" : "code.prs.hoursAgo", { count: hours });
  return t(days === 1 ? "code.prs.dayAgo" : "code.prs.daysAgo", { count: days });
}

function runText(run: MapPrRun, t: T) {
  if (run.late) return t("code.prs.late");
  if (run.left !== undefined) return t("code.prs.left", { count: run.left });
  const since = run.since ?? 1;
  return since < 100 ? t("code.prs.since", { count: since }) : t("code.prs.sinceHours", { count: Math.round(since / 60) });
}

/** The whole title on hover, only where the row cuts it. */
function titleWhenCut(list: HTMLElement) {
  const watch = new ResizeObserver(() => {
    for (const link of list.querySelectorAll<HTMLElement>(".pr-title")) {
      if (link.scrollWidth > link.clientWidth) link.title = link.textContent ?? "";
      else link.removeAttribute("title");
    }
  });
  watch.observe(list);
  return () => watch.disconnect();
}

const mark = (state: MapPrChecks["state"]) => state === "pass" ? <Check size={14} aria-hidden /> : state === "fail" ? <X size={14} aria-hidden /> : <i aria-hidden />;

// The ring has room for two digits: from 100 minutes on the words at the right say it.
const ringMinutes = (run?: MapPrRun) => run?.left !== undefined && run.left < 100 ? run.left : undefined;

/** With minutes it is the row's link once more, so the mouse can ask it: "about 4 min left". */
function RunRing({ run, state, url }: { run: MapPrRun; state?: MapPrChecks["state"]; url: string }) {
  const { t } = useI18n();
  const minutes = ringMinutes(run), round = 2 * Math.PI * 13, words = runText(run, t);
  const ring = <svg viewBox="0 0 28 28" aria-hidden><circle cx="14" cy="14" r="13" />{minutes && <circle className="pr-arc" cx="14" cy="14" r="13" strokeDasharray={`${round * (run.part ?? 0)} ${round}`} transform="rotate(-90 14 14)" />}</svg>;
  if (!minutes) return <span className="pr-ring" data-ci={state} aria-hidden>{ring}<i /></span>;
  return <a className="pr-ring" data-ci={state} href={url} target="_blank" rel="noopener noreferrer" tabIndex={-1} aria-label={words} data-tooltip={words}>{ring}<b>{t("usage.limits.compactM", { minutes })}</b></a>;
}

function Rows({ list: { shown: prs, confirmed }, chat }: { list: Answer<MapPrs>; chat: PrChat }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const [asked, setAsked] = useState<number | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const list = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => titleWhenCut(list.current!), [prs]);
  useEffect(() => {
    if (held === null) return;
    const away = (event: PointerEvent) => { if (!(event.target instanceof Element && event.target.closest(".pr-row[data-held]"))) setHeld(null); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [held]);
  const audit = ({ number }: MapPrRow, url: string) => {
    const row = confirmed?.rows.find(each => each.number === number);
    // A double press asks once: the button rests until the mouse or the keyboard leaves it.
    if (!row || asked === number) return;
    const { title, red } = row;
    setAsked(number);
    setHeld(null);
    const text = auditPrompt(t("code.prs.auditSay"), { number, title, url, red: red?.join(", ") });
    dispatch({ type: "send", botId: chat.botId, threadId: chat.threadId, text, keep: { draftId: botDraftId(chat.botId, chat.threadId ?? ""), text, pasted: [[0, text.length]] } });
    if (chat.phone) closePane();
  };
  return (
    <ul ref={list} className="pr-rows" inert={!confirmed || undefined}>
      {prs.rows.map(row => {
        const { checks, run } = row;
        const Icon = row.draft ? GitPullRequestDraft : GitPullRequest;
        const url = `${prs.url}/pull/${row.number}`;
        const minutes = ringMinutes(run);
        return (
          <li key={row.number} className="pr-row" data-draft={row.draft} data-run={run && (minutes ? "minutes" : "dot")} data-held={held === row.number || undefined} onMouseLeave={() => setAsked(null)} {...holdToOpen(() => setHeld(row.number), true)}>
            {run ? <RunRing run={run} state={checks?.state} url={url} /> : <Icon size={15} aria-hidden />}
            <span className="pr-name"><a className="pr-title" href={url} target="_blank" rel="noopener noreferrer">{row.title}</a>{row.other && <small>{row.by}</small>}</span>
            <button type="button" className={cn("pr-audit", CARD_BUTTON)} aria-disabled={asked === row.number || undefined} aria-label={`${t("code.prs.audit")}: ${row.title}`} title={t("code.prs.auditAsk", { name: chat.botName })} onBlur={() => setAsked(null)} onClick={() => audit(row, url)}>{t("code.prs.audit")}</button>
            {!minutes && <span className="pr-time">{run ? runText(run, t) : lastText(row.last, t)}</span>}
            {checks && <a className={cn("pr-checks", CARD_BUTTON)} data-ci={checks.state} href={`${url}/checks`} target="_blank" rel="noopener noreferrer" title={t("code.prs.checks", { ok: checks.ok, total: checks.total })}>{mark(checks.state)}<span>{checks.ok}/{checks.total}</span></a>}
          </li>
        );
      })}
    </ul>
  );
}

/** "Changes | Pull requests 12": in the pane's top bar, on a phone a row of its own. */
export function PrSwitch({ total, page, onPage, slot }: { total: number; page: CodePage; onPage: (page: CodePage) => void; slot: HTMLElement | null }) {
  const { t } = useI18n();
  const bar = <Segmented label={t("code.prs.view")} value={page} options={[{ id: "changes", label: t("code.prs.changes") }, { id: "prs", label: t("code.prs.count", { count: total }) }]} onChange={onPage} />;
  return slot ? createPortal(<span className="pr-switch">{bar}</span>, slot) : <div className="pr-switch-row">{bar}</div>;
}

export function PrPage({ list, chat, onRetry }: { list: Answer<MapPrs>; chat: PrChat; onRetry: () => void }) {
  const { t } = useI18n();
  const prs = list.shown;
  return (
    <>
      <header className="code-bar pr-bar">
        <span className="pr-repo" title={prs.repo}>{prs.repo}</span>
        <span className="pr-facts">
          <a className={CARD_BUTTON} href={`${prs.url}/branches`} target="_blank" rel="noopener noreferrer"><GitBranch size={14} aria-hidden />{t(prs.branches === 1 ? "code.prs.branchOne" : "code.prs.branches", { count: prs.branches })}</a>
          {prs.commit && <a className={CARD_BUTTON} href={`${prs.url}/commits`} target="_blank" rel="noopener noreferrer" title={prs.commit.title}><GitCommitHorizontal size={14} aria-hidden />{t("code.prs.lastCommit", { when: agoText(prs.commit.at, Date.now(), t) })}</a>}
        </span>
      </header>
      <div className="code-stream pr-page">
        {prs.failed && <p className="pr-old" role="status">{t("code.prs.offline", { when: lastText(prs.failed, t) })} <button type="button" onClick={onRetry}>{t("code.retry")}</button></p>}
        {prs.rows.length ? <div className="pr-card"><Rows list={list} chat={chat} /></div> : <p className="code-empty">{t("code.prs.none")}</p>}
        {prs.total > prs.rows.length && <p className="pr-more"><a href={`${prs.url}/pulls`} target="_blank" rel="noopener noreferrer">{t("code.prs.all", { count: prs.total })}</a></p>}
      </div>
    </>
  );
}
