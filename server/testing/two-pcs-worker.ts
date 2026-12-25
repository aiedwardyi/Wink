import { Store } from "../store.ts";
import { openRoutines } from "./routine-pc.ts";

export type { PcRoutines, RoutinePress } from "./routine-pc.ts";

let store: Store | undefined;
const keep = (opened: Store) => { store = opened; };
const adopt = Store.prototype.adoptSyncedTask;
Store.prototype.adoptSyncedTask = function (...args) {
  const opening = !store;
  keep(this);
  // The PC fixture starts with an empty chat. A PC started on data it already has keeps its chat.
  const known = opening ? this.taskByThread(args[0], args[1].threadId) : null;
  return known ?? adopt.apply(this, args);
};
const create = Store.prototype.createBot;
Store.prototype.createBot = function (...args) {
  return (!store && this.bots[0]) || create.apply(this, args);
};

await import("./thread-sync-v2-pc.ts");
openRoutines();
