import { parentPort } from "node:worker_threads";

import { Store, type Message } from "../store.ts";
import type { PeerNodeCallArgs } from "../live-sync/testing/peer-node.ts";
import { openRoutines } from "./routine-pc.ts";

// "busyWhen": this PC's own turn begins in the instant a row with this text lands from the other PC.
let busyWhen: string | undefined;
let listener: ((message: { id: number; method: string; args?: PeerNodeCallArgs }) => void) | undefined;

const port = parentPort!;
const on = port.on.bind(port);
// SAFETY: The PC fixture passes an event name and one listener, and uses no other overload.
port.on = ((event: string, handle: NonNullable<typeof listener>) => {
  if (event !== "message") return on(event, handle);
  listener = handle;
  return on(event, (message) => {
    if (message.method !== "busyWhen") return handle(message);
    busyWhen = message.args.text;
    port.postMessage({ id: message.id, value: true });
  });
}) as typeof port.on;

const apply = Store.prototype.applySyncChanges;
Store.prototype.applySyncChanges = function (...args) {
  const result = apply.apply(this, args);
  // SAFETY: Row changes carry validated chat rows.
  const landed = args[2].flatMap((change) => change.kind === "row" ? [(change.value as Message).text] : []);
  if (busyWhen !== undefined && landed.includes(busyWhen)) {
    busyWhen = undefined;
    listener!({ id: -1, method: "setRunning", args: { running: true } });
  }
  return result;
};

await import("../live-sync/testing/peer-node.ts");
openRoutines();
