import { roomWords } from "../../shared/room-routing";
import type { GroupPlan } from "../../shared/group-steps";
import { TOOL_STEPS, type ToolStep } from "../../shared/tool-step";
import { ENDED, groupJobs, type GroupJobsInput, type JobBot, type JobQuestion } from "./group-jobs";
import type { Translate } from "./i18n";

export function firstSentence(text: string) {
  return text.trim().split(/(?<=[.!?])(?:\s+|$)|(?<=[。！？])|\r?\n/u, 1)[0]!;
}

type Owner = { name: string; bot?: JobBot };
type Item = GroupPlan["plan"][number] & { key: string; botId: string; owner: Owner };

export interface TaskRow {
  id: string;
  /** The step itself: the same before a bot starts it, while it works and after it ends. */
  key: string;
  /** Where the step stands in the list. */
  place: number;
  /** queued: its bot can't start yet. begun: started, but no bot is at work on it. */
  state: "todo" | "begun" | "queued" | "run" | "ask" | "done";
  /** What its bot does now, when the app has its own word for it. */
  step?: ToolStep;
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

const stepKey = (step: string) => step.trim().replace(/\s+/g, " ").toLowerCase();
/** The step without its owner's name in front: the row shows the name beside it. */
function titleOf({ step, owner }: Item) {
  const prefix = owner.name + ":";
  return step.startsWith(prefix) ? step.slice(prefix.length).trim() || undefined : undefined;
}
/** The step a bot's live words stand for, when the app has its own word for it. */
export const stepOf = (work: { step?: ToolStep } | undefined, label: string, t: Translate) => work?.step ?? TOOL_STEPS.find(step => t(`activity.${step}`) === label);
/** What a bot asked, or the title of another card that waits. */
const asked = (question?: JobQuestion) => question?.card?.askUser && question.card.subtitle || question?.card?.title;
const goalTime = (plan: GroupPlan) => plan.goal ? plan.goalAt ?? plan.updatedAt : -1;

export function groupTasks(input: GroupJobsInput, t: Translate) {
  const plans = input.plans ?? [];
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
  for (const plan of [...plans].sort((a, b) => a.updatedAt - b.updatedAt)) {
    const bot = bots.get(plan.botId);
    if (!bot) continue;
    if (plan.goal && goalTime(plan) >= goalAt) {
      goal = plan.goal;
      goalAt = goalTime(plan);
    }
    for (const item of plan.plan) {
      const key = stepKey(item.step);
      if (item.status === "skipped") items.delete(key);
      else items.set(key, { ...item, key, botId: bot.id, owner: ownerOf(item.step, bot) });
    }
  }
  // Bots save in turn: the list follows the plan with the goal, then each bot, not whoever saved last.
  const seat = (plan: GroupPlan) => input.bots.findIndex(bot => bot.id === plan.botId);
  const places = new Map<string, number>();
  for (const plan of [...plans].sort((a, b) => goalTime(b) - goalTime(a) || seat(a) - seat(b))) {
    for (const item of plan.plan) if (!places.has(stepKey(item.step))) places.set(stepKey(item.step), places.size);
  }
  const placeOf = (key: string) => places.get(key) ?? places.size;

  const current: TaskRow[] = [], next: TaskRow[] = [], done: TaskRow[] = [];
  const lines = new Map(input.lines.map(line => [line.id, line]));
  const jobs = groupJobs(input);
  const waiting = new Set(input.answerable ?? input.needs);
  const open = input.questions?.filter(question => waiting.has(question.botId)) ?? [];
  const newest = new Map(input.questions?.map(question => [question.botId, question]));
  const steps = [...items.values()].sort((a, b) => placeOf(a.key) - placeOf(b.key));
  const taken = new Set<Item>();
  for (const job of jobs) {
    const bot = bots.get(job.botId);
    if (!bot || ENDED.has(job.state)) continue;
    const work = input.working.find(entry => entry.id === bot.id);
    // With saved steps, a bot that only waits shows on its own step below.
    if (items.size && (lines.has(job.id) || (job.state === "waiting" && !work && !input.queued?.includes(bot.id)))) continue;
    const active = work && steps.find(item => item.status === "active" && item.owner.bot?.id === bot.id);
    if (active) taken.add(active);
    const label = job.state === "queued" ? t("groupJobs.queuedAlone") : job.state === "unreachable" ? t("chrome.deviceOffline")
      : work?.label || t(work?.step ? `activity.${work.step}` : job.state === "waiting" ? "workers.needsSomeone" : "activity.preparing");
    const request = job.askId && lines.get(job.askId);
    const question = newest.get(bot.id);
    const text = active?.step || (request && roomWords(request.text ?? "", members).replace(/^[,:\s]+/, "")) || label;
    const asks = waiting.delete(bot.id);
    const key = active?.key ?? job.id;
    current.push({
      id: job.id, key, place: placeOf(key), state: asks ? "ask" : job.state === "working" ? "run" : "queued",
      text, title: active && titleOf(active), owner: { name: bot.name, bot }, detail: asked(question) || label,
      step: stepOf(work || undefined, label, t),
      // an older host names no question: its bot's newest line is not one
      since: question?.at ?? (asks ? undefined : job.since), waiting: asks, target: question?.id ?? (asks ? undefined : job.answerId ?? job.askId),
    });
  }
  for (const item of steps) {
    if (taken.has(item)) continue;
    const { owner, lineId } = item;
    const row: TaskRow = {
      id: item.step, key: item.key, place: placeOf(item.key), state: item.status === "done" ? "done" : item.status === "active" ? "begun" : "todo",
      text: item.step, title: titleOf(item), owner, target: lineId && lines.has(lineId) ? lineId : undefined,
    };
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
        const question = newest.get(id);
        row.waiting = true;
        row.state = "ask";
        row.since = question?.at;
        row.target = question?.id ?? row.target;
        row.detail = asked(question);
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
  const shown = new Set([...current, ...next].map(row => row.target));
  for (const question of open) {
    const bot = bots.get(question.botId);
    if (!bot || shown.has(question.id)) continue;
    const key = `question:${question.id}`;
    current.push({
      id: key, key, place: placeOf(key), state: "ask", text: t("workers.needsSomeone"), owner: { name: bot.name, bot },
      detail: asked(question), since: question.at, waiting: true, target: question.id,
    });
  }
  if (!items.size && !current.length) return;
  done.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || b.place - a.place);
  return { goal: goal ?? input.name, saved: items.size > 0, current, next, done, total: current.length + next.length + done.length };
}
