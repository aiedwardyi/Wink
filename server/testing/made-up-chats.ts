// Chats made up from a seed for cold-prompt.e2e.test.ts: the rows a turn's start looks for, on branches and in a file order sync may leave.
import { rowCompaction } from "../../shared/context-compaction.ts";
import { reactionMarkKeys } from "../../shared/reactions.ts";
import { routineRunCard, type RoutineRun } from "../routines.ts";
import type { Message, TaskRecord } from "../store.ts";

export type Start = "typed" | "quoted" | "resume" | "wake";
type Row = Partial<Message> & { webhook?: true };

function dice(seed: number) {
  let state = Math.imul(seed + 1, 0x9e3779b1) >>> 0;
  const roll = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const upTo = (count: number) => Math.floor(roll() * count);
  return { upTo, chance: (share: number) => roll() < share, pick: <T>(from: readonly T[]): T => from[upTo(from.length)]! };
}

const IRIS = { botId: "bot-1", name: "Iris", color: "blue" };
const OLAF = { botId: "bot-2", name: "Olaf", color: "green" };
const PANES = ["abc00001", "abc00002", "abc00003"];

export function madeUpChat(seed: number, start: Start, began: number, { instanceId, model }: { instanceId: string; model: string }, deviceId: string) {
  const { upTo, chance, pick } = dice(seed);
  const rows: Message[] = [];
  const did: Array<{ act: string; id: string }> = [];
  const left: Message[][] = [];
  const tasks: string[] = [];
  const runs: RoutineRun[] = [];
  let path: Message[] = [];
  let act = "";
  const add = (row: Row): Message => {
    const message: Message = { id: `m${seed}-${rows.length}`, at: began + rows.length * 60_000, parentId: path.at(-1)?.id ?? null, role: "bot", kind: "text", ...row };
    rows.push(message);
    path.push(message);
    did.push({ act, id: message.id });
    return message;
  };
  const words = (verb: string) => `${verb} the ${pick(["tulips", "roses", "ferns", "lilies"])}, line ${rows.length}`;
  const typed = (row: Row = {}) => add({ role: "user", text: words("Move"), ...row });
  const answer = (row: Row = {}) => add({ text: words("Moved"), replyTurnId: `turn-${rows.length}`, engine: pick(["claudeAgent", "codex"]), ...row });
  const line = (row?: Row, reply?: Row) => { typed(row); answer(reply); };
  const day = () => { for (let count = 5; count > 0; count--) line(); };
  const texts = () => path.filter((row) => row.kind === "text");
  const ids = (test: (row: Message) => unknown) => path.filter(test).map((row) => row.id);
  const chip = (peer: "message" | "reply", taskId: string) => ({ groupId: "crew", withBotId: IRIS.botId, withName: IRIS.name, withColor: IRIS.color, peer, taskId, ...(peer === "reply" && { mailKey: `${taskId}:reply`, state: "done" as const }) });
  const report = (pane: string) => `[pane ${pane}] ${pick(["DONE", "DONE", "FAIL"])} COUNT branch=shop sha=1a2b3c dirty=0\n${words("Counted")}`;
  const note = (row: Row = {}) => add({ kind: "note", text: report(pick(PANES)), origin: "other-pc", ...row });
  const turnBack = (text?: string) => {
    const was = pick(path.filter((row) => row.role === "user" && row.kind === "text" && !row.from).slice(-8));
    if (!was) return line();
    left.push(path);
    path = path.slice(0, path.indexOf(was));
    line({ text: text ?? was.text });
  };
  const summary = (back = upTo(14), leftOut = chance(0.02) ? pick(path).id : undefined) => {
    const last = path.findLast((row) => row.kind === "compaction");
    const read = last && rowCompaction(last);
    const low = read?.status === "valid" ? path.findIndex((row) => row.id === read.value.coveredThroughId) : 0;
    let covered = Math.max(low, path.length - 1 - back);
    while (path[covered]!.kind === "compaction") covered--;
    add({ kind: "compaction", compaction: {
      v: 1, summary: `Summary ${rows.length}: they run a flower shop.`, coveredThroughId: path[covered]!.id, firstKeptId: chance(0.7) ? path[covered + 1]?.id ?? null : null,
      ...(last && chance(0.8) && { previousCompactionId: last.id }), contextWindow: 200_000, estimatedTokensBefore: 90_000, sourceMessageCount: covered + 1,
      ...(leftOut && { uncoveredIds: [leftOut] }), ...(chance(0.02) && { deferredMail: [{ id: pick(path).id, upto: 0 }] }),
    } });
  };
  /** An alarm whose turn the model took for too long. */
  const refused = (minutes: number) => {
    const at = began + rows.length * 60_000;
    const run: RoutineRun = {
      id: `refused-${seed}-${rows.length}`, routineId: "water", routineName: "Water", prompt: words("Water"), botId: `bot-chat-${seed}`, sourceThreadId: `chat-${seed}`,
      runOn: "maus", manual: false, scheduledFor: at, createdAt: at, startedAt: at, finishedAt: at + minutes * 60_000, status: "failed", tooLong: true,
    };
    runs.push(run);
    add({ kind: "routine.run", routineRun: routineRunCard(run) });
  };
  const acts: Record<string, () => unknown> = {
    line,
    // too few since the summary to tell the chat from a new one
    "few typed lines": () => { summary(0); line(); for (let count = 4; count > 0; count--) answer(); },
    steps: () => {
      typed();
      for (let count = 1 + upTo(3); count > 0; count--) add({ kind: "activity", tool: { name: "npm test", verb: "Bash", ok: chance(0.8) } });
      const replyTurnId = `turn-${rows.length}`;
      answer({ replyTurnId, replySource: "commentary" });
      answer({ replyTurnId, replySource: "final_answer" });
    },
    files: () => {
      typed();
      const ref = `C:/shop/plan-${upTo(6)}.md`;
      add({ kind: "activity", tool: { name: "plan.md", verb: "Write", ok: true, writes: [ref] }, ...(chance(0.5) && { recorded: [{ ref: `C:/shop/list-${upTo(6)}.md`, label: "List" }] }) });
      answer();
    },
    picture: () => {
      const file = `shot-${rows.length}.png`;
      line({ text: `${words("Look at")}\n<attached-image path="C:/shop/${file}" />` }, { text: `![shop](${file})`, pictures: { [file]: `kept-${file}` } });
      if (chance(0.4)) add({ kind: "screen", image: file, shown: true, text: "Picture" });
    },
    quote: () => line({ replyToId: pick(rows.filter((row) => row.kind === "text"))?.id }),
    "taken back": () => typed({ takenBack: true }),
    "stopped unread": () => typed({ stopped: true }),
    stopped: () => line({}, { stopped: true }),
    steered: () => { typed(); typed({ steered: true }); answer(); },
    waited: () => line({ waited: true, actedAt: began }),
    reaction: () => { if (path.length) pick(path).reactions = [{ emoji: pick(["👍", "👎", "🔥"]), by: pick(["user", IRIS.botId]) }]; },
    note: () => note({ ...(chance(0.3) && { quiet: true }), ...(chance(0.5) && { workerSessionId: `${pick(PANES)}-first` }) }),
    launch: () => add({ kind: "launch", text: `Launched Count\nSession: ${pick(PANES)}-first` }),
    permission: () => {
      const pane = pick(PANES);
      note({ text: `[pane ${pane}] PERMISSION: Review the request.`, workerPermission: "open" });
      if (chance(0.6)) note({ text: `[pane ${pane}] PERMISSION CLOSED: It moved on.`, workerPermission: "closed", quiet: true });
      line();
    },
    "permission come late": () => {
      const pane = pick(PANES);
      const { at } = note({ text: report(pane), workerSessionId: `${pane}-first` });
      answer();
      summary(0);
      day();
      note({ at: at - 1, text: `[pane ${pane}] PERMISSION: Review the request.`, workerPermission: "open", workerSessionId: `${pane}-first` });
    },
    "permission held on the summary's last line": () => {
      const pane = pick(PANES);
      const { at } = note({ text: `[pane ${pane}] PERMISSION CLOSED: It moved on.`, workerPermission: "closed", quiet: true, workerSessionId: `${pane}-first` });
      note({ at: at - 1, text: `[pane ${pane}] PERMISSION: Review the request.`, workerPermission: "open", workerSessionId: `${pane}-first` });
      summary(0);
      day();
    },
    peer: () => line({ from: IRIS, text: words("Iris asks for") }),
    "only helpers write": () => { note(); answer(); summary(0); for (let count = 5; count > 0; count--) acts.peer!(); },
    "reaction of one gone quiet": () => { line({ from: OLAF }); summary(0); day(); path.at(-1)!.reactions = [{ emoji: "👍", by: OLAF.botId }]; },
    delegate: () => {
      const taskId = `task-${seed}-${rows.length}-x`;
      tasks.push(taskId);
      typed();
      add({ kind: "activity", tool: { name: "mcp__agents__delegate_bot", ok: true, ...(chance(0.6) && { detail: { output: [`Task id: ${taskId}`] } }) } });
      add({ kind: "activity", text: words("Count"), tool: { name: "message" }, comm: chip("message", taskId) });
      answer();
    },
    "task answered before": () => {
      const taskId = `task-${seed}-${rows.length}-x`;
      add({ kind: "activity", text: words("Counted"), tool: { name: "reply" }, comm: chip("reply", taskId) });
      summary(0);
      typed();
      add({ kind: "activity", tool: { name: "mcp__agents__delegate_bot", ok: true, detail: { output: [`Task id: ${taskId}`] } } });
      answer();
      day();
    },
    reply: () => { if (tasks.length) add({ kind: "activity", text: words("Counted"), tool: { name: "reply" }, comm: chip("reply", pick(tasks)) }); },
    routine: () => {
      const at = began + rows.length * 60_000;
      const cloud = chance(0.5);
      add({ kind: "routine.run", routineRun: {
        runId: `run-${rows.length}`, routineId: "water", routineName: words("Water"), status: pick(cloud ? ["completed", "failed"] : ["missed", "missed", "completed", "cancelled"]),
        scheduledFor: at, startedAt: at, finishedAt: at + upTo(90) * 60_000, ...(cloud && { runOn: "cloud" }), ...(chance(0.5) && { summary: words("Watered") }),
      } });
      if (chance(0.5)) answer();
    },
    "alarm refused": () => refused(upTo(90)),
    "alarm refused after the last answer": () => { refused(90); summary(0); day(); },
    "alarm refused, then quick answers": () => {
      refused(0);
      answer();
      summary(0);
      for (let count = 5; count > 0; count--) answer({ quick: { state: "answer", askId: typed().id } });
    },
    "ask refused": () => typed({ from: IRIS, text: words("Iris asks for") }),
    "notes too long for one turn": () => { for (const size of [600, 1_200]) note({ text: `${report(pick(PANES))}\n${`${words("Counted")}\n`.repeat(size)}` }); },
    echo: () => add({ kind: "note", quiet: true, text: `In "Crew"\nYou answered: "${words("Moved")}"`, roomEcho: { groupId: "crew", ...(chance(0.8) && { noted: true }), ...(chance(0.3) && { post: texts().at(-1 - upTo(3))?.id }) } }),
    quick: () => {
      const askId = typed({ quick: { state: "asked" } }).id;
      answer({ quick: { state: "answer", askId, ...(chance(0.4) && { covers: texts().slice(-4, -2).map((row) => row.id) }), ...(chance(0.4) && { noted: true }) } });
    },
    "late quick answer": () => {
      const asked = ids((row) => row.role === "user" && row.kind === "text").slice(chance(0.5) ? -3 : 0);
      const [askId, ...covers] = [1, 2].map(() => pick(asked));
      answer({ quick: { state: "answer", askId, ...(chance(0.5) && { covers }) } });
    },
    "quick handed on": () => {
      const queueId = chance(0.5) ? `queue-${rows.length}` : undefined;
      typed({ quick: { state: "handoff" }, ...(queueId ? { queueId } : { steered: true }) });
      if (queueId) typed({ queueId });
      answer();
    },
    question: () => {
      const options = chance(0.7) ? ["Red", "Yellow"] : [];
      const card = add({ kind: "options", card: { title: "Question", subtitle: `Which colour for line ${upTo(9)}?`, options, askUser: true, ...(chance(0.5) && { staysOpen: true }), ...(chance(0.15) && { dismissed: true }) } });
      if (chance(0.7)) typed({ text: pick(["Red", "Yellow", words("Paint")]), ...(chance(0.5) && { answersCard: card.id }) });
      if (chance(0.3)) card.card!.answered = "Red";
    },
    "question on another branch": () => {
      const before = [...path];
      typed();
      const { id } = add({ kind: "options", card: { title: "Question", subtitle: words("Which pot for"), options: ["Red", "Yellow"], askUser: true } });
      left.push(path);
      path = before;
      line({ text: "Red", answersCard: id });
    },
    "question a mark answered": () => {
      // each line answers the newest open one, the marked ones first: one without options is left for the line sent
      for (const card of [{ options: ["Red"] }, {}, {}, {}, {}, {}, { answered: "Red" }, { answered: "Red" }]) add({ kind: "options", card: { title: "Question", subtitle: words("Which pot for"), options: [], askUser: true, staysOpen: true, ...card } });
      line({ reactions: [{ emoji: "👍", by: "user" }] });
      summary(0);
      day();
    },
    approval: () => { typed(); add({ kind: "options", card: { title: "npm publish", subtitle: "npm publish", options: ["Allow", "Deny"], requestId: `ask-${rows.length}`, tool: "Bash", answered: pick(["allow", "deny"]) } }); answer(); },
    call: () => {
      const id = `call-${rows.length}`;
      add({ role: "user", text: words("Say"), call: { id, voice: true } });
      add({ text: words("Said"), call: { id, voice: true, ...(chance(0.3) && { unheard: true }) } });
      if (chance(0.4)) line({ call: { id, order: true } });
    },
    "call before one line": () => { acts.call!(); summary(0); typed(); for (let count = 5; count > 0; count--) answer(); },
    webhook: () => { add({ role: "user", text: words("Order for"), webhook: true }); answer({ webhook: true } as Row); },
    error: () => add({ kind: "activity", tool: { name: "error: the network is away", ok: false } }),
    edit: () => turnBack(words("Rather move")),
    retry: () => turnBack(),
    arrow: () => {
      const [other] = left.splice(upTo(left.length), 1);
      if (!other) return;
      left.push(path);
      path = other;
    },
    "two summaries": () => { summary(); summary(); },
    "a line a summary leaves out": () => { const { id } = typed(); answer(); summary(0, id); day(); if (chance(0.5)) { summary(3); day(); } },
    // another PC redoes an older summary before this one redoes its own
    "summaries redone": () => {
      const last = path.filter((row) => row.kind === "compaction").slice(-2);
      for (let turns = 3; turns > 0; turns--) {
        typed();
        for (let count = 18; count > 0; count--) add({ kind: "activity", tool: { name: "npm test", verb: "Bash", ok: true } });
        answer();
      }
      for (const { compaction } of last) add({ kind: "compaction", compaction });
    },
  };
  const names = [...Object.keys(acts), ...Array<string>(10).fill("line"), "reply", "reply"];
  const go = (name: string) => { act = name; acts[name]!(); };
  go("line");
  for (let count = 5 + upTo(25); count > 0; count--) go(pick(names));
  for (let parts = 1 + upTo(3); parts > 0; parts--) {
    act = "summary";
    summary();
    for (let count = 6 + upTo(16); count > 0; count--) go(pick(names));
  }
  for (let count = upTo(5); count > 0; count--) go("line");
  if (start === "typed" && chance(0.8)) go(pick([
    "reaction of one gone quiet", "question a mark answered", "a line a summary leaves out", "late quick answer", "summaries redone", "task answered before", "permission come late", "few typed lines", "only helpers write",
    "alarm refused after the last answer", "alarm refused, then quick answers", "ask refused", "notes too long for one turn", "question on another branch", "call before one line", "call before one line", "permission held on the summary's last line",
  ]));
  const turnedDown = act.includes("refused");
  const held = act.includes("held") && path.findLast((row) => row.workerPermission)!.id;
  act = "waiting note";
  if (start === "wake") note({ origin: deviceId });

  const summaries = ids((row) => row.kind === "compaction");
  const notes = ids((row) => row.kind === "note" && !row.roomEcho);
  const marks = reactionMarkKeys(path);
  // a refused turn ends the session, and one moved to another account left its session there
  const cursor = chance(turnedDown ? 0.1 : 0.7) ? `session-${seed}` : undefined;
  const account = chance(0.1) ? "other" : instanceId;
  const task: Partial<TaskRecord> = {
    lastInstanceId: chance(0.9) ? account : "other", lastModel: model,
    ...(cursor && {
      resumeCursors: { [account]: cursor },
      ...(chance(0.9) && { resumeSeed: { instanceId: account, cursor, compactionId: chance(0.7) ? summaries.at(-1) ?? null : pick([...summaries, null]), ...(chance(0.1) && { handoff: true as const }) } }),
      ...(chance(0.5) && { providerSessionBoundId: pick(ids((row) => row.role === "user")) }),
      ...(chance(0.4) && { nativePrompt: { cursor, first: 20_000, last: chance(0.3) ? 190_000 : 60_000, growth: 1_000, window: { model, tokens: 200_000 } } }),
      ...(chance(0.05) && { shortened: { [instanceId]: cursor } }),
    }),
    ...(chance(0.8) && { paneNotesDeliveredId: pick([...notes.slice(0, -1), null]), ...(chance(0.3) && { paneNotesPendingIds: notes.filter(() => chance(0.1)) }) }),
    ...(start === "wake" && { paneNotesDeliveredId: notes.at(-2) ?? null }),
    ...(held && { paneNotesPendingIds: [held] }),
    ...(chance(0.7) && { reactionsDelivered: marks.filter(() => chance(0.7)) }),
    ...(chance(0.3) && { mailUnread: ids((row) => row.comm?.peer === "reply").slice(-2) }),
  };
  const file = [...rows];
  for (const row of rows) {
    if (!chance(0.04)) continue;
    did.push({ act: "late", id: row.id });
    const from = file.indexOf(row);
    file.splice(from, 1);
    file.splice(from + 1 + upTo(60), 0, row);
  }
  const asked = ids((row) => row.role === "user" && row.kind === "text");
  // a line another PC sends once the rows are kept
  const last = chance(0.1) ? pick(path.slice(0, -1)).id : undefined;
  return { rows: file, last, path, task, runs, did, quoted: pick(texts()).id, typedId: asked.at(-1)!, settledId: chance(0.85) ? asked.at(-1)! : pick(asked) };
}
