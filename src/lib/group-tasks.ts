import { roomWords } from "../../shared/room-routing";
import type { GroupPlan } from "../../shared/group-steps";
import { groupJobs, type GroupJobsInput, type JobBot } from "./group-jobs";
import type { Translate } from "./i18n";

export function firstSentence(text: string) {
  return text.trim().split(/(?<=[.!?])(?:\s+|$)|(?<=[。！？])|\r?\n/u, 1)[0]!;
}

type Owner = { name: string; bot?: JobBot };
type Item = GroupPlan["plan"][number] & { botId: string; owner: Owner };

export interface TaskRow {
  id: string;
  owner: Owner;
  text: string;
  detail?: string;
  when?: string;
  title?: string;
  target?: string;
  file?: string;
  waiting?: boolean;
  since?: number;
  doneAt?: number;
}

export function groupTasks(input: GroupJobsInput, t: Translate) {
  if (!input.plans?.length) return;
  const bots = new Map(input.bots.map(bot => [bot.id, bot]));
  const members: Owner[] = [
    ...input.bots.map(bot => ({ name: bot.name, bot })),
    ...input.people.map(person => ({ name: person.name })), { name: input.host },
  ].filter(member => member.name).sort((a, b) => b.name.length - a.name.length);
  function ownerOf(step: string, bot: JobBot) {
    const text = step.replace(/^@/, "").toLowerCase();
    return members.find(({ name }) => text.startsWith(name.toLowerCase()) &&
      (!text[name.length] || /^[\s,:.·—–-]/u.test(text[name.length]!))) ?? { name: bot.name, bot };
  }

  const items = new Map<string, Item>();
  let goal: string | undefined;
  let goalAt = -1;
  for (const plan of [...input.plans].sort((a, b) => a.updatedAt - b.updatedAt)) {
    const bot = bots.get(plan.botId);
    if (!bot) continue;
    if (plan.goal && (plan.goalAt ?? plan.updatedAt) >= goalAt) {
      goal = plan.goal;
      goalAt = plan.goalAt ?? plan.updatedAt;
    }
    for (const item of plan.plan) {
      const key = item.step.trim().replace(/\s+/g, " ").toLowerCase();
      if (item.status === "skipped") items.delete(key);
      else items.set(key, { ...item, botId: bot.id, owner: ownerOf(item.step, bot) });
    }
  }
  if (!items.size) return;

  const current: TaskRow[] = [], next: TaskRow[] = [], done: TaskRow[] = [];
  const lines = new Map(input.lines.map(line => [line.id, line]));
  const jobs = groupJobs(input);
  const waiting = new Set(input.answerable ?? input.needs);
  const steps = [...items.values()];
  const taken = new Set<Item>();
  for (const job of jobs) {
    if (lines.has(job.id)) break;
    if (job.state === "waiting" && !input.working.some(entry => entry.id === job.botId) && !input.queued?.includes(job.botId)) continue;
    const bot = bots.get(job.botId)!;
    const work = input.working.find(entry => entry.id === bot.id);
    const active = work && steps.find(item => item.status === "active" && item.owner.bot?.id === bot.id);
    if (active) taken.add(active);
    const label = job.state === "queued" ? t("groupJobs.queued") : job.state === "unreachable" ? t("groupJobs.offline")
      : work?.label || t(work?.step ? `activity.${work.step}` : "activity.preparing");
    const request = job.askId && lines.get(job.askId);
    const question = input.questions?.get(bot.id);
    const text = active?.step || (request && roomWords(request.text ?? "", members).replace(/^[,:\s]+/, "")) || label;
    current.push({
      id: job.id, text, owner: { name: bot.name, bot }, detail: question?.card?.title || label,
      since: question?.at ?? job.since, waiting: waiting.delete(bot.id), target: question?.id ?? job.askId,
    });
  }
  for (const item of steps) {
    if (taken.has(item)) continue;
    const { owner, lineId } = item;
    const row: TaskRow = { id: item.step, text: item.step, owner, target: lineId && lines.has(lineId) ? lineId : undefined };
    const prefix = owner.name + ":";
    if (item.step.startsWith(prefix)) row.title = item.step.slice(prefix.length).trim() || item.step;
    if (item.status === "done") {
      row.doneAt = item.doneAt;
      const answers = lineId && owner.bot?.id === item.botId ? input.lines.filter(line =>
        line.author.kind === "bot" && line.author.id === item.botId && line.tie === lineId && !line.progress && !line.end && !line.error) : [];
      if (answers.length === 1) {
        row.target = answers[0]!.id;
        row.file = answers[0]!.file;
      }
      done.push(row);
    } else {
      const id = owner.bot?.id;
      if (id && waiting.delete(id)) {
        const question = input.questions?.get(id);
        const job = jobs.find(j => j.botId === id && j.state === "waiting");
        row.waiting = true;
        row.since = question?.at ?? job?.since;
        row.target = question?.id ?? job?.answerId ?? row.target;
        row.detail = question?.card?.title ?? (job?.answerId ? lines.get(job.answerId)?.text : undefined);
      }
      // Keep an explicit time on the right. Never infer a deadline from chat.
      const title = row.title ?? row.text;
      const time = /\s+(?:by|at)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)$|\s+(?:오전|오후)\s*\d{1,2}(?::\d{2}|시(?:\s*\d+분)?)(?:까지|에)$/iu.exec(title);
      if (!row.waiting && time) {
        row.title = title.slice(0, time.index);
        row.when = time[0].trim().replace(/^[ab]/, c => c.toUpperCase());
      }
      next.push(row);
    }
  }
  done.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
  return { goal: goal ?? input.name, current, next, done, total: current.length + next.length + done.length };
}
