// Preloaded with --import into a harness boot: the process dies like a crash at the moment EXIT_AT names.
//   ended           an engine reports its turn over, before anyone hears it
//   said:<n>        the nth reply text of an engine has been handled
//   again:<n>       the nth event after an engine's last words has been handled: its turn goes on
//   record          the finished turn's own record is about to be written
//   dropped:<id>    the queue file has just let go of this send
import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { EventBus } from "../harness/bus.ts";
import { Store } from "../store.ts";

const [at, detail = ""] = process.env.EXIT_AT!.split(":");
const die = () => process.kill(process.pid, "SIGKILL");

let ended = false;
let said = 0;
let again = -1;
const publish = EventBus.prototype.publish;
EventBus.prototype.publish = function (event) {
  if (event.type === "turn.completed") {
    ended = true;
    if (at === "ended") die();
  }
  publish.call(this, event);
  if (at === "said" && event.type === "item.completed" && event.itemType === "assistant_text" && ++said === Number(detail)) die();
  if (again >= 0) again++;
  if (event.type === "item.completed" && event.itemType === "assistant_text" && event.last) again = 0;
  if (at === "again" && again === Number(detail)) die();
};

if (at === "record") {
  const { writeTaskPacket, endOwedTurn } = Store.prototype;
  Store.prototype.writeTaskPacket = function (packet, ...rest) {
    if (ended && packet.flushReason === "turn-end") die();
    return writeTaskPacket.call(this, packet, ...rest);
  };
  Store.prototype.endOwedTurn = function (...args) {
    if (ended) die();
    endOwedTurn.apply(this, args);
  };
}

if (at === "dropped") {
  const rename = fs.renameSync;
  let held = false;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (basename(String(to)) !== "queued-sends.json") return;
    const holds = readFileSync(to, "utf8").includes(detail);
    if (held && !holds) die();
    held = holds;
  };
  syncBuiltinESMExports();
}
