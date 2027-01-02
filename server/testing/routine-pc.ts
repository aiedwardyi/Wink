import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { keepRoutinesOnce } from "../routine-once.ts";
import { RoutineRequestService, type ResolveRoutineRequestResult } from "../routine-requests.ts";
import { RoutineManager, routineRunCard, type Routine, type RoutineRun } from "../routines.ts";
import { Store } from "../store.ts";

/** What pressing a routine card did, and the owners of the routines this PC now holds. */
export interface RoutinePress {
  result: ResolveRoutineRequestResult;
  owners: string[];
}

export interface PcRoutines {
  routines: Routine[];
  runs: RoutineRun[];
}

interface RoutineArgs {
  threadId?: string;
  id?: string;
  text?: string;
  title?: string;
  at?: number;
  value?: boolean;
}

// A PC fixture keeps its store to itself, so its routines are served beside it, on the store it opened.
let store: Store | undefined;
const listen = Store.prototype.setSyncWriter;
Store.prototype.setSyncWriter = function (...args) {
  store = this;
  return listen.apply(this, args);
};

type Failing = "card" | "file" | "";
let failing: Failing = "";
const patch = Store.prototype.patchMessage;
Store.prototype.patchMessage = function (...args) {
  if (failing === "card") throw new Error("the card cannot be written");
  return patch.apply(this, args);
};
const save = RoutineManager.prototype["save"];
RoutineManager.prototype["save"] = function () {
  if (failing === "file") throw new Error("the routines file cannot be written");
  save.call(this);
};

function start(opened: Store) {
  let now: number | undefined;
  let bot: "ready" | "busy" = "busy";
  let older = false;
  const clock = () => now ?? Date.now();
  const routines: RoutineManager = new RoutineManager({
    file: join(workerData.dataDir, "routines.json"), now: clock, botState: () => bot, createTask: () => null,
    startTurn: async () => {}, startChatTurn: async () => {},
    onRunChanged: (run) => {
      const threadId = run.sourceThreadId;
      if (!threadId) return null;
      const shown = opened.routineRunRow(threadId, run.id);
      const card = { text: `Routine "${run.routineName}" ${run.status}`, routineRun: routineRunCard(run) };
      const row = shown ? opened.patchMessage(threadId, shown.id, card) : opened.appendMessage(threadId, { role: "bot", kind: "routine.run", ...card });
      return row && { threadId, messageId: row.id };
    },
    onRemoved: (routine) => { if (!older) once.removed(routine); },
  });
  const service = new RoutineRequestService({ store: opened, routines, now: clock });
  const once = keepRoutinesOnce({
    row: (...args) => older ? undefined : opened.row(...args),
    optionRows: (...args) => older ? [] : opened.optionRows(...args),
    patchMessage: (...args) => opened.patchMessage(...args),
    onChange: (listener) => opened.onChange(listener),
    get importingSync() { return opened.importingSync; },
  }, routines);
  once.check(false);
  once.check();

  return {
    async card(args: RoutineArgs): Promise<string | RoutinePress> {
      const threadId = args.threadId ?? "thread";
      const owner = { botId: opened.botByThread(threadId)!.id, threadId };
      if (args.id) {
        const result = service.resolve({ ...owner, requestId: args.id, behavior: args.text });
        return { result, owners: routines.listRoutines().map((item) => item.botId) };
      }
      const schedule = args.value ? { type: "github", repo: "org/app", event: "opened" } : args.at ? { type: "once", at: new Date(args.at).toISOString() } : { type: "weekly", time: "18:00", weekdays: ["monday"] };
      return (await service.propose({ ...owner, proposal: { action: "create", routine: {
        name: "Install check", instructions: "Check the install.", schedule,
      } } })).requestId;
    },
    async act({ text: action, id = "", ...args }: RoutineArgs): Promise<PcRoutines> {
      switch (action) {
        case undefined: break;
        // Wink 1.0.351: it never looks at what the other PC answered.
        case "older": older = true; break;
        // SAFETY: Tests name one of the steps above.
        case "failing": failing = (args.title ?? "") as Failing; break;
        case "make": {
          const { name, prompt, botId, schedule } = routines.listRoutines().find((routine) => routine.id === id)!;
          routines.create({ name, prompt, botId, schedule });
          break;
        }
        case "change": routines.update(id, { name: args.title }); break;
        case "delete": routines.remove(id); break;
        case "due": now = args.at; await routines.tick(); break;
        case "ready": bot = "ready"; await routines.tick(); break;
        case "ends": {
          const run = routines.getRun(id)!;
          // SAFETY: The end of a run reads only these fields.
          routines.handleRuntimeEvent({ type: "turn.completed", threadId: run.sourceThreadId!, ok: true } as Parameters<RoutineManager["handleRuntimeEvent"]>[0], run.botId);
          break;
        }
        default: throw new Error(`Unknown routine step: ${action}`);
      }
      return { routines: routines.listRoutines(), runs: routines.listRuns() };
    },
  };
}

let served: ReturnType<typeof start> | undefined;
/** The routines of this PC, open from the moment its chats are. */
export const openRoutines = () => (served ??= start(store!));

const port = parentPort!;
const on = port.on.bind(port);
// SAFETY: The PC fixtures pass an event name and one listener, and use no other overload.
port.on = ((event: string, listener: (message: { id: number; method: string; args?: RoutineArgs }) => void) => on(event, (message) => {
  if (event !== "message" || (message.method !== "routine" && message.method !== "routines")) return listener(message);
  const args: RoutineArgs = message.args ?? {};
  const answer = message.method === "routine" ? openRoutines().card(args) : openRoutines().act(args);
  answer.then((value) => port.postMessage({ id: message.id, value }), (error: Error) => port.postMessage({ id: message.id, error: error.message }));
})) as typeof port.on;
