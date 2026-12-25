// The Timeline's Tries lane: each problem a bot worked on, as one card of what it expected and what it got, try by try.
import { memo } from "react";
import { ArrowUpRight, GitPullRequest, ListChecks, MonitorCheck, Terminal } from "lucide-react";
import { z } from "zod";

import { request } from "@/lib/api-request";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { pickStamp } from "../../shared/timeline-time";
import "./TimelineTries.css";

const RESULTS = ["HIT", "MISS", "NO-READING"] as const;
const step = z.object({
  ts: z.string(), runId: z.string(), try: z.number(), expected: z.union([z.literal(0), z.string()]), got: z.union([z.number(), z.string(), z.null()]),
  status: z.string(), files: z.array(z.string()), sha: z.string().optional(), result: z.enum(RESULTS), evidence: z.string().optional(),
});
const problem = z.object({ key: z.string(), kind: z.enum(["live-verify", "test", "pr", "step"]), check: z.string(), chat: z.string(), project: z.string().optional(), episode: z.string(), tries: z.array(step).min(1) });
const body = z.object({ project: z.string(), problems: z.array(z.unknown()) });

type Step = z.infer<typeof step> & { time: number };
type Result = (typeof RESULTS)[number];
export type Scope = "all" | "project";
export type Lane = "both" | "picks" | "tries";
/** One problem, its tries oldest first; day is the local day of its newest try. */
export interface Problem { id: string; kind: z.infer<typeof problem>["kind"]; check: string; project?: string; pr?: string; day: string; at: number; steps: Step[]; hay: string }
export interface Tried { project: string; problems: Problem[]; key: string }

export const NO_TRIES: Tried = { project: "", problems: [], key: "" };
const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
export const projectName = baseName;

function problemOf(raw: z.infer<typeof problem>): Problem | undefined {
  const steps = raw.tries.map((each) => ({ ...each, time: Date.parse(each.ts) })).filter((each) => Number.isFinite(each.time)).sort((a, b) => a.time - b.time || a.try - b.try);
  const latest = steps.at(-1);
  if (!latest) return undefined;
  let pr: string | undefined;
  try { pr = raw.kind === "pr" ? /#(\d+)$/.exec(String((JSON.parse(raw.episode) as unknown[])[0]))?.[1] : raw.kind === "step" ? /^https:\S+\/pull\/(\d+)$/.exec(latest.evidence ?? "")?.[1] : undefined; } catch { pr = undefined; }
  const hay = [raw.check, raw.project ? baseName(raw.project) : "", ...steps.flatMap((each) => [...each.files.map(baseName), each.evidence ?? ""])].join("\n").toLowerCase();
  return { id: raw.key, kind: raw.kind, check: raw.check, project: raw.project, pr, day: pickStamp(latest.time).slice(0, 10), at: latest.time, steps, hay };
}

/** The bot's tries and the open chat's project; any failed read is no tries, so the Timeline stays as it was. */
export async function readTries(botId: string, threadId: string): Promise<Tried> {
  try {
    const read = body.safeParse(await request(`/api/bots/${encodeURIComponent(botId)}/tries?chat=${encodeURIComponent(threadId)}`));
    if (!read.success) return NO_TRIES;
    const problems = read.data.problems.flatMap((each) => {
      const parsed = problem.safeParse(each);
      return (parsed.success && problemOf(parsed.data)) || [];
    });
    // a bot with no folder works in its own workspace, named by its id: not a project to name on a card
    const own = (path: string | undefined) => path !== undefined && projectName(path) === botId;
    const named = problems.map((each) => (own(each.project) ? { ...each, project: "" } : each));
    return named.length ? { project: own(read.data.project) ? "" : read.data.project, problems: named, key: JSON.stringify(read.data) } : NO_TRIES;
  } catch {
    return NO_TRIES;
  }
}

const CHIP: Record<Result, MessageKey> = { HIT: "timeline.hit", MISS: "timeline.miss", "NO-READING": "timeline.noReading" };

function CheckIcon({ kind }: { kind: Problem["kind"] }) {
  const Icon = kind === "live-verify" ? MonitorCheck : kind === "pr" ? GitPullRequest : kind === "step" ? ListChecks : Terminal;
  return <Icon size={12} aria-hidden="true" className="timeline-try-kind" />;
}

function useWords() {
  const { t } = useI18n();
  const issues = (count: number) => t(count === 1 ? "timeline.issueOne" : "timeline.issueMany", { count });
  return {
    t,
    expected: (each: Step) => (each.expected === 0 ? issues(0) : t("timeline.pass")),
    got: (each: Step) => typeof each.got === "number" ? issues(each.got)
      : each.got === null ? t(each.status === "timeout" ? "timeline.timedOut" : each.status === "cancelled" ? "timeline.cancelled" : "timeline.blocked")
        : each.result === "NO-READING" ? t("timeline.flipped") : t(each.got === "pass" ? "timeline.pass" : "timeline.fail"),
  };
}

function Chip({ result }: { result: Result }) {
  const { t } = useI18n();
  return <span className="try-chip" data-verdict={result}>{t(CHIP[result])}</span>;
}

/** What the check was, and a link out when it has one (a PR check's page). */
function Evidence({ problem: each, latest }: { problem: Problem; latest: Step }) {
  const { t } = useI18n();
  const label = each.pr ? t("timeline.pr", { number: each.pr }) : each.kind === "pr" ? "PR" : t(each.kind === "live-verify" ? "timeline.liveVerify" : each.kind === "step" ? "groupJobs.plan" : "timeline.test");
  const url = [latest.evidence, latest.runId].find((each) => each && /^https?:\/\/\S+$/i.test(each));
  return url
    ? <a className="try-card-link" href={url} target="_blank" rel="noreferrer">{label}<ArrowUpRight size={11} aria-hidden="true" /></a>
    : <span className="try-card-link" title={latest.evidence}>{label}</span>;
}

function Title({ problem: each }: { problem: Problem }) {
  return <span className="try-card-title" title={each.check}><CheckIcon kind={each.kind} /><span>{each.check}</span></span>;
}

const files = (each: Step) => each.files.map(baseName).join(", ");

/** One problem: a single try reads expected -> got; more tries fold into a #1 #2 #3 trail, with bars where the reading is a count. */
export const TryCard = memo(function TryCard({ problem: each, tag }: { problem: Problem; tag?: string }) {
  const words = useWords();
  const latest = each.steps.at(-1)!;
  const project = tag && <span className="try-proj-tag">{tag}</span>;
  // a plan step's title is what was expected, so only what it got is drawn under it
  const plan = each.kind === "step";
  const showed = (one: Step) => (one.got === null ? words.t("timeline.noProof") : String(one.got));
  if (each.steps.length > 1) {
    const most = Math.max(1, ...each.steps.map((one) => (typeof one.got === "number" ? one.got : 0)));
    return (
      <article className="try-card" data-kind={each.kind} data-try-card={each.id}>
        <div className="try-card-head">
          <Title problem={each} />
          <span className="try-card-side">{project}<Evidence problem={each} latest={latest} /></span>
        </div>
        <div className="try-steps">
          {each.steps.map((one, i) => (
            <div key={`${one.runId}:${one.try}:${i}`} className="try-step" data-latest={i === each.steps.length - 1 || undefined}>
              <span className="try-step-num">#{one.try}</span>
              <span className="try-step-file" title={plan ? showed(one) : one.files.join("\n")}>{plan ? showed(one) : files(one)}</span>
              {typeof one.got === "number"
                ? <span className="try-step-bar" aria-hidden="true"><i data-verdict={one.result} style={{ width: one.result === "HIT" ? "100%" : `${Math.max(12, Math.round((one.got / most) * 100))}%` }} /></span>
                : <span aria-hidden="true" />}
              <span className="try-step-got" data-verdict={one.result}>{plan ? null : words.got(one)}</span>
              <Chip result={one.result} />
            </div>
          ))}
        </div>
      </article>
    );
  }
  const changed = plan ? null : latest.files.length > 0 ? <code title={latest.files.join("\n")}>{files(latest)}</code>
    : each.kind === "test" ? <span>{words.t("timeline.noEdit")}</span>
      : latest.sha ? <code>{latest.sha.slice(0, 7)}</code> : null;
  return (
    <article className="try-card" data-kind={each.kind} data-try-card={each.id}>
      <div className="try-card-head">
        <Title problem={each} />
        <Chip result={latest.result} />
      </div>
      <div className="try-card-result">
        <span className="try-card-exp-got">
          {!plan && <span>{words.expected(latest)}</span>}
          <span aria-hidden="true">→</span>
          <strong data-verdict={latest.result} title={plan ? showed(latest) : undefined}>{plan ? showed(latest) : words.got(latest)}</strong>
        </span>
      </div>
      <div className="try-card-foot">
        <span>
          {pickStamp(latest.time).slice(11)}
          {changed && <>{" · "}{changed}</>}
          {project && <> {project}</>}
        </span>
        <Evidence problem={each} latest={latest} />
      </div>
    </article>
  );
});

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
export function LaneHead({ picks, tries }: { picks: number; tries: number }) {
  const { t } = useI18n();
  return (
    <div className="timeline-lane-head">
      <span className="timeline-lane-title"><b>{t("timeline.picks")}</b> <span className="timeline-lane-count">{picks}</span></span>
      <span className="timeline-lane-rule" aria-hidden="true" />
      <span className="timeline-lane-title"><b>{t("timeline.tries")}</b> <span className="timeline-lane-count">{tries}</span></span>
    </div>
  );
}

/** Phone: which lanes show, with their counts. */
export function LaneTabs({ lane, onChange, picks, tries }: { lane: Lane; onChange: (next: Lane) => void; picks: number; tries: number }) {
  const { t } = useI18n();
  const label = { both: t("timeline.both"), picks: `${t("timeline.picks")} · ${picks}`, tries: `${t("timeline.tries")} · ${tries}` };
  return (
    <div className="show-media-kinds timeline-b-tabs" role="tablist" aria-label={t("timeline.lanes")}>
      {(["both", "picks", "tries"] as const).map((each) => <button key={each} type="button" role="tab" aria-selected={lane === each} onClick={() => onChange(each)}>{label[each]}</button>)}
    </div>
  );
}
