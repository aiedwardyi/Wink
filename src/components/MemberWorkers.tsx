// Group workers rendered as compact sub-rows under the bot that started them (or in strays) in the Members tab.
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import type { GroupJob, GroupJobState } from "@/lib/group-jobs";
import { chipEffortShortLabel } from "@/lib/model-chip";
import { listedSessionId } from "@/lib/worker-runs";
import { JOB_LABEL, JOB_MARK, workerList, WorkerMark, WorkerName, WorkerStatus, type PeopleRoster, type ShownRun, type WorkerSource } from "./WorkerRows";

const ENDED_HELPER: ReadonlySet<GroupJobState> = new Set(["done", "failed", "cancelled"]);

export interface MemberWorkersData {
  runs: readonly ShownRun[];
  livePanes: Set<string> | null;
  helpers: readonly GroupJob[];
  onOpenTerminalPane?: (sessionId: string, workerOnly?: boolean) => void;
}

export type MemberWorkerItem = { kind: "helper"; job: GroupJob } | { kind: "run"; shown: ShownRun };

/** Open terminal runs and unfinished shared helpers for a group's Members tab; undefined when none are listed. */
export function activeMemberWorkers(source: WorkerSource | undefined): MemberWorkersData | undefined {
  if (!source) return undefined;
  const { runs, helpers: receipts } = workerList(source);
  const helpers = receipts.filter((job) => !ENDED_HELPER.has(job.state));
  if (!runs.length && !helpers.length) return undefined;
  return { runs, livePanes: source.livePanes ?? null, helpers, onOpenTerminalPane: source.onOpenTerminalPane };
}

export const hasActiveGroupWorkers = (source: WorkerSource | undefined) => Boolean(activeMemberWorkers(source));

/** Attach each listed worker to the bot that started it; unmatched workers land in the strays spot. */
export function groupMemberWorkers(roster: PeopleRoster, workers: MemberWorkersData | undefined) {
  const byBot = new Map<string, MemberWorkerItem[]>();
  const strays: MemberWorkerItem[] = [];
  if (!workers) return { byBot, strays };
  const listed = new Set<string>();
  for (const person of roster.people) for (const bot of person.bots) listed.add(bot.id);
  for (const bot of roster.strays ?? []) listed.add(bot.id);
  const place = (botId: string | null | undefined, item: MemberWorkerItem) => {
    if (botId && listed.has(botId)) {
      const group = byBot.get(botId);
      if (group) group.push(item);
      else byBot.set(botId, [item]);
    } else {
      strays.push(item);
    }
  };
  for (const job of workers.helpers) place(job.botId, { kind: "helper", job });
  for (const shown of workers.runs) place(shown.run.botId, { kind: "run", shown });
  return { byBot, strays };
}

export function MemberWorkerRows({
  items,
  stray = false,
  livePanes,
  onOpenTerminalPane,
  onClose,
}: {
  items: readonly MemberWorkerItem[] | undefined;
  stray?: boolean;
  livePanes: Set<string> | null;
  onOpenTerminalPane?: (sessionId: string, workerOnly?: boolean) => void;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  if (!items?.length) return null;
  const indent = stray ? "pl-16 pr-[13px]" : "pl-[93px] pr-[13px]";
  return (
    <>
      {items.map((item) => {
        if (item.kind === "helper") {
          const { job } = item;
          const label = job.nick ?? (job.id.startsWith("helper:") ? job.id.slice(7) : job.id);
          const title = job.since ? `${job.pc ? `${job.pc} · ` : ""}${new Date(job.since).toLocaleString()}` : job.pc ?? undefined;
          const open = job.sessionId && onOpenTerminalPane;
          const Row = open ? "button" : "div";
          return (
            <li key={job.id} data-member-worker={job.id}>
              <Row
                data-group-job={job.id}
                data-job-state={job.state}
                title={title}
                tabIndex={job.pc ? 0 : undefined}
                onClick={open ? () => { open(job.sessionId!, true); onClose?.(); } : undefined}
                className={cn("flex min-h-[32px] items-center gap-2 py-1 text-[12.5px] hover:bg-raised/50", open && "w-full text-left", indent)}
              >
                <WorkerMark provider={null} small />
                <WorkerName nick={stray && job.bot ? `${job.bot} · ${label}` : label} pc={job.pc} className="gap-1.5" />
                <WorkerStatus
                  state={job.state === "unreachable" ? "ended" : JOB_MARK[job.state]}
                  label={t(job.state === "unreachable" ? "groupJobs.unknown" : JOB_LABEL[job.state])}
                />
              </Row>
            </li>
          );
        }
        const { run, state } = item.shown;
        const sessionId = listedSessionId(run, livePanes);
        const workerKey = run.sessionId ?? run.id;
        const short = run.model && run.effort ? chipEffortShortLabel(run.effort, t) : "";
        const model = run.model && `${run.model}${short && ` · ${short}`}`;
        const content = (
          <>
            <WorkerMark provider={run.provider} small />
            <WorkerName nick={run.nick} pc={run.pc} model={model} className="gap-1.5">
              {model && <span className="min-w-0 shrink truncate text-[12px] text-ink-secondary">{model}</span>}
            </WorkerName>
            <WorkerStatus state={state} />
          </>
        );
        return (
          <li key={`run:${run.id}`} data-member-worker={workerKey} data-worker-session={sessionId ?? undefined}>
            {onOpenTerminalPane && sessionId ? (
              <button
                type="button"
                onClick={() => {
                  onOpenTerminalPane(sessionId, true);
                  onClose?.();
                }}
                className={cn("flex min-h-[32px] w-full items-center gap-2 py-1 text-left text-[12.5px] hover:bg-raised/50", indent)}
              >
                {content}
              </button>
            ) : (
              <div tabIndex={run.pc ? 0 : undefined} className={cn("flex min-h-[32px] items-center gap-2 py-1 text-[12.5px] hover:bg-raised/50", indent)}>
                {content}
              </div>
            )}
          </li>
        );
      })}
    </>
  );
}
