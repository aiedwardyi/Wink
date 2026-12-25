import fs from "node:fs";
import path from "node:path";

// Share mode 0 (UV_FS_O_EXLOCK): the kernel frees the lock only when the holder exits.
const LOCK_FLAGS = fs.constants.O_RDWR | fs.constants.O_CREAT | 0x10000000;

export const holdWorkerHostLock = (file) => fs.openSync(file, LOCK_FLAGS, 0o600);

export function workerHostLock(file) {
  try { fs.closeSync(holdWorkerHostLock(file)); return "dead"; }
  catch (error) { return error.code === "EBUSY" ? "alive" : "unknown"; }
}

const recordOf = (text) => {
  try {
    const record = JSON.parse(text);
    return record && !Array.isArray(record) && Object(record) === record ? record : null;
  } catch {
    return null;
  }
};

export function workerHostRecord(file) {
  try { return recordOf(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/**
 * Panes of a slot whose job ended: the shell's exit code (null when only its command ended), and the turn of the pane it ended.
 * A pane at work in a later turn than its end file has started again. A `filed` line leaves the word to that file.
 * An end file Windows does not let anyone read makes the exit "unknown"; `asked` names the panes to look for when the folder cannot be listed.
 */
export function endedPanes(slot, asked = []) {
  const saved = workerHostRecord(path.join(slot, "panes.json"))?.panes;
  const lines = new Map((Array.isArray(saved) ? saved : []).filter(Boolean).map((line) => [line.id, line]));
  const ended = new Map();
  let ids;
  // Only a missing folder holds no ends; one that cannot be listed still opens its files by name.
  try { ids = fs.readdirSync(path.join(slot, "ended")); } catch (error) { ids = error.code === "ENOENT" ? [] : new Set([...lines.keys(), ...asked]); }
  for (const id of new Set([...ids, ...asked])) {
    if (!/^[\w-]{1,64}$/.test(id)) continue;
    const line = lines.get(id);
    let text;
    try { text = fs.readFileSync(path.join(slot, "ended", String(id)), "utf8"); } catch (error) {
      if (error.code !== "ENOENT") ended.set(id, { exit: "unknown", line });
      continue;
    }
    // The file alone says the job is over; a power cut can leave it empty.
    const { exit, turn = 0 } = recordOf(text) ?? {};
    if (line?.exit !== null || !(turn < line.turn)) ended.set(id, { exit: Number.isInteger(exit) ? exit : null, turn });
  }
  for (const [id, { exit, open, turn = 0, filed }] of lines) if (Number.isInteger(exit) && !filed) ended.set(id, { exit: open ? null : exit, turn });
  return ended;
}

export function writeWorkerHostRecord(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporary, file);
}
