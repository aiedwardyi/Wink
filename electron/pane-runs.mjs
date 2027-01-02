import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { CARD_NEXT } from "./worker-selector.mjs";
import { capturedSession, resumeSessionReason, workerSessionAuthorized } from "./worker-session.mjs";

const RETRY_MS = 15_000;
const TRIES = 20;
const MISSES = 3;
// As long as Claude and Codex keep the conversation behind it by default.
const CLOSED_MS = 30 * 24 * 60 * 60_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function blockedQuestion(text) {
  const blocked = /^\s*BLOCKED\b\s*([\s\S]*)/.exec(text ?? "");
  return blocked ? blocked[1].trim().slice(0, 2000) || "your last report" : null;
}

// Null is a list that cannot be opened right now; a broken one keeps the rows it still has.
function readRows(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? { rows: [] } : null;
  }
  try {
    const saved = JSON.parse(text);
    const rows = saved.filter((run) => run?.id && run.botId);
    return { rows, broken: rows.length < saved.length };
  } catch {
    return { rows: [], broken: true };
  }
}

const flushedFile = (file) => `${file}.flushed`;

function readRuns(file) {
  const list = readRows(file);
  if (!list?.broken || list.rows.length) return list;
  const flushed = readRows(flushedFile(file));
  return flushed && { rows: flushed.rows, broken: true };
}

/** Copies a broken list beside itself; the next save replaces it. Named by its own time, so another try writes no second copy. */
function setAside(file) {
  const { dir, name, ext } = path.parse(file);
  try {
    fs.copyFileSync(file, path.join(dir, `${name}.bad-${Math.trunc(fs.statSync(file).mtimeMs)}${ext}`));
    return true;
  } catch {
    return false;
  }
}

// A closed run opens again under the same checks as one a restart cut off.
const reopening = (run) => run?.state === "closed" || run?.state === "reported" || run?.state === "ended"
  ? { ...run, state: "running", session: run.session && { ...run.session, lifecycle: "running" } } : run;

function readPaneRuns(file, closedFile) {
  const live = readRuns(file);
  const closed = readRuns(closedFile);
  if (!live || !closed) return null;
  if ((live.broken && !setAside(file)) || (closed.broken && !setAside(closedFile))) return null;
  const shelf = new Map(closed.rows.map((run) => [run.id, run]));
  // A run in both files closed just before a crash, so its closed copy counts.
  const found = [...live.rows.filter((run) => !shelf.has(run.id)), ...shelf.values()];
  const openedAgain = new Set(found.map((run) => run?.session?.recoveredFrom));
  // `kept` marks a pane the last quit left in the worker host, whatever its state. A report does not end the command, so a crash can leave a reported pane running there too.
  const runs = new Map(found.filter((run) => (run?.state === "running" || run?.state === "reported" || run?.kept || run?.closing || run?.notice || (run?.state === "closed" && Date.now() - run.closedAt < CLOSED_MS && !openedAgain.has(run.id))) && !run.recovery?.replacement).map((run) => [run.id, run]));
  return { runs, shelf, broken: closed.broken };
}

/** Each bot's spawned panes, written on every change so a crash still leaves the record. */
export function createPaneRuns(file) {
  // Closed runs wait in a file of their own, so the saves a live pane makes all day stay small.
  const closedFile = path.join(path.dirname(file), `closed-${path.basename(file)}`);
  let runs = new Map();
  let readable = false;
  let apart = false;
  const isClosed = (id) => runs.get(id)?.state === "closed";
  const closedRuns = () => [...runs.values()].filter((run) => run.state === "closed");
  const prior = new Set();
  const waiting = new Set();
  let fenced = false;
  const flushing = new Map();
  // A crash of Windows can empty a list it has not flushed. A flush takes too long for the window's thread, so a flushed copy follows each save.
  const flush = async (target, json) => {
    const busy = flushing.has(target);
    flushing.set(target, json);
    if (busy) return;
    const temporary = `${target}.${process.pid}.flushing`;
    for (let written; written !== flushing.get(target) && !fenced;) {
      written = flushing.get(target);
      try {
        await fs.promises.writeFile(temporary, written, { flush: true });
        if (!fenced) await fs.promises.rename(temporary, flushedFile(target));
      } catch {}
      await fs.promises.rm(temporary, { force: true }).catch(() => {});
    }
    flushing.delete(target);
  };
  const put = (target, rows) => {
    if (fenced || !readable) return false;
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      const json = JSON.stringify(rows);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(temporary, json);
      fs.renameSync(temporary, target);
      void flush(target, json);
      return true;
    } catch {
      try { fs.unlinkSync(temporary); } catch {}
      return false;
    }
  };
  let saved = false;
  let adoption = null;
  const save = () => saved = put(file, [...runs.values()].filter((run) => !apart || run.state !== "closed"));
  const saveClosed = () => put(closedFile, closedRuns()) && (apart = true);
  const saveOne = (run) => run.state === "closed" ? saveClosed() : save();
  const mark = (id, state, doneReported = false, done = false) => {
    const run = runs.get(id);
    if (!run || isClosed(id)) return readable && !fenced;
    if (prior.has(id)) return false;
    if (run.state === state && !!run.doneReported === doneReported && !!run.done === done) return saved;
    if (doneReported) run.doneReported = true;
    else delete run.doneReported;
    if (done) run.done = true;
    else delete run.done;
    run.state = state;
    if (run.session) run.session.lifecycle = state;
    if (run.helperSession) run.helperSession.lifecycle = state;
    return save();
  };
  const load = () => {
    if (fenced) return false;
    if (readable) return true;
    const saved = readPaneRuns(file, closedFile);
    if (!saved) return false;
    runs = saved.runs;
    readable = true;
    for (const run of runs.values()) {
      // An opening the last quit cut off left no pane behind, so the conversation can be opened again.
      if (isClosed(run.id)) delete run.recovery;
      else prior.add(run.id);
    }
    // Closed runs an older version left in the first file stay there until the second one holds them.
    apart = !saved.broken && closedRuns().length === saved.shelf.size && closedRuns().every((run) => saved.shelf.has(run.id));
    if (!apart) saveClosed();
    save();
    return true;
  };
  load();
  return {
    load,
    get readable() { return readable; },
    get fenced() { return fenced; },
    fence() { fenced = true; },
    claim(id) {
      const run = runs.get(id);
      if (!(prior.has(id) || isClosed(id)) || resumeSessionReason(isClosed(id) ? reopening(run) : run)) return false;
      run.recovery = { claimedAt: Date.now() };
      if (saveOne(run)) return true;
      delete run.recovery;
      return false;
    },
    releaseClaim(id) {
      const run = runs.get(id);
      if (!(prior.has(id) || isClosed(id)) || !run?.recovery || run.recovery.replacement) return false;
      const claim = run.recovery;
      delete run.recovery;
      if (saveOne(run)) return true;
      run.recovery = claim;
      return false;
    },
    started({ id, botId, teacher, label, cwd, baseHead, spawnedAt, session, worker, card }) {
      if (!load()) throw new Error("Could not save the worker pane");
      const run = { id, botId, teacher, label: label ?? null, cwd, spawnedAt, state: "running", ...(session ? { session: { ...session } } : {}) };
      if (baseHead) run.baseHead = baseHead;
      // What a kept pane's session is rebuilt from; each value keeps its identity between calls.
      for (const [key, value] of Object.entries(worker ?? {})) if (value !== null && value !== undefined) run[key] = value;
      const stored = runs.get(id);
      if (stored?.personTyped) run.personTyped = true;
      if (stored?.session && session?.launchGeneration === stored.session.launchGeneration) run.session = { ...stored.session, lifecycle: "running" };
      const template = run.session?.template;
      if (card && template) run.session.template = { ...template, args: template.args.map((arg) => arg.includes(CARD_NEXT) ? card : arg) };
      if (stored?.helperSession && !session && stored.state !== "ended") run.helperSession = { ...stored.helperSession, lifecycle: "running" };
      // A send after a BLOCKED report is the answer, so it clears the question.
      if (stored && !stored.blocked && !stored.nudges?.limit && Object.keys(run).every((key) => stored[key] === run[key])) return;
      const original = runs.get(session?.recoveredFrom);
      if (!stored && original?.blocked) run.blocked = original.blocked;
      if (!stored && original?.personTyped) run.personTyped = true;
      runs.set(id, run);
      const reopens = original?.recovery && isClosed(original.id) && original.recovery.replacement !== id;
      if (original?.recovery && (prior.has(original.id) || isClosed(original.id))) original.recovery.replacement = id;
      // The new pane's record first: until it is saved, the closed one is the only way back.
      if (!save()) {
        if (stored) runs.set(id, stored);
        else runs.delete(id);
        if (original?.recovery?.replacement === id) delete original.recovery.replacement;
        throw new Error("Could not save the worker pane");
      }
      if (reopens) saveClosed();
    },
    // The registry owns helper recovery. Bind its hook before the command is
    // written to the PTY, without making a resumable session.
    registerHelperHook(id, session) {
      const run = runs.get(id);
      if (!run || run.session || run.helperSession || run.state !== "running") return;
      run.helperSession = { ...session, template: undefined };
      save();
    },
    capture(input, authorization) {
      const run = runs.get(input?.pane);
      const field = run?.helperSession ? "helperSession" : "session";
      if (prior.has(input?.pane) && (run?.recovery || !workerSessionAuthorized(run?.[field]?.authHash, authorization))) return false;
      const session = capturedSession(run, input);
      if (!session) return false;
      const previous = run[field];
      run[field] = session;
      if (save()) return true;
      run[field] = previous;
      return false;
    },
    hookTarget(input, authorization) {
      const run = runs.get(input?.pane);
      const session = run?.session ?? run?.helperSession;
      if (session?.engine !== "codex" || run.recovery || !["running", "reported"].includes(run.state)
        || input.launchGeneration !== session.launchGeneration || !workerSessionAuthorized(session.authHash, authorization)) return null;
      return session.hookTarget;
    },
    permission(input, authorization) {
      const run = runs.get(input.pane);
      const session = run?.session ?? run?.helperSession;
      if (session?.engine !== "codex" || !session.source || !session.nativeId || run.recovery
        || !workerSessionAuthorized(session.authHash, authorization)
        || !capturedSession(run, { ...input, source: session.source, transcript_path: null }, true)) return null;
      const { source, turn, operation, eventId, started } = input;
      const end = source === "Stop" || source === "Interrupt";
      const opening = source === "PermissionRequest";
      if (typeof turn !== "string" || !/^[\w-]{1,128}$/.test(turn)
        || typeof eventId !== "string" || !/^[\w-]{1,128}$/.test(eventId)
        || !Number.isSafeInteger(started) || started < run.spawnedAt
        || (!end && !opening && source !== "PreModelRequest")
        || (opening && (typeof operation !== "string" || !/^[a-f0-9]{64}$/.test(operation)))) return null;
      const previous = session.permissions;
      const state = previous ?? { pending: [], seen: [], outbox: [] };
      const key = turn + ":" + source + ":" + eventId;
      if (state.seen.includes(turn) || state.seen.includes(key)) return state;
      // Background model hooks can overtake either side of a batch. Keep a boundary
      // even when the corresponding open hasn't reached this host yet.
      const boundaries = new Map(state.boundaries ?? []);
      const boundary = boundaries.get(turn);
      if (!end && boundary !== undefined && (opening ? started < boundary : started <= boundary)) return state;
      if (end) boundaries.delete(turn);
      else if (!opening) boundaries.set(turn, started);
      const pending = opening ? [...state.pending, { turn, operation, eventId, started }]
        : state.pending.filter(item => item.turn !== turn || (!end && item.started >= started));
      const seen = end ? [...state.seen.filter(item => !item.startsWith(turn + ":")), turn] : opening ? [...state.seen, key] : state.seen;
      // A later batch can already be pending when the previous batch settles.
      // An overlapping wait still covered by the first notification stays folded.
      const nextBatch = !opening && !end && pending.length < state.pending.length
        && pending.length > 0 && pending.every(item => item.started >= started)
        && (state.announcedAt ?? 0) < started;
      const changed = nextBatch || Boolean(pending.length) !== Boolean(state.pending.length);
      // Supersede unsent events. A quiet close also covers an open whose acknowledgement was lost.
      const outbox = changed ? [{ messageId: randomUUID(), waiting: pending.length > 0 }] : state.outbox;
      const announcedAt = changed ? pending.reduce((first, item) => Math.min(first, item.started), pending[0]?.started) : state.announcedAt;
      session.permissions = { pending, seen, outbox, announcedAt, boundaries: [...boundaries] };
      if (save()) return session.permissions;
      session.permissions = previous;
      return null;
    },
    permissionSent(id, messageId) {
      const run = runs.get(id);
      const outbox = (run?.session ?? run?.helperSession)?.permissions?.outbox;
      if (outbox?.[0]?.messageId !== messageId) return;
      outbox.shift();
      save();
    },
    nudged(id, changes) {
      const run = runs.get(id);
      if (!run || prior.has(id) || isClosed(id)) return;
      run.nudges = { ...run.nudges, ...changes };
      save();
    },
    reported: (id, doneReported, done) => mark(id, "reported", doneReported, done),
    /** Someone wrote to the pane after its DONE; `person` marks it theirs for good. */
    written(id, person) {
      const run = runs.get(id);
      if (!run || (!run.done && (!person || run.personTyped))) return;
      delete run.done;
      if (person) run.personTyped = true;
      save();
    },
    /** Whether the conversation of a finished pane could be opened again. */
    reopens: (id) => runs.has(id) && !prior.has(id) && !resumeSessionReason(reopening(runs.get(id))) && runs.get(id).session.reopens !== false,
    /** The pane closes but its record stays, so its conversation can be opened again. */
    shelve(id) {
      const run = runs.get(id);
      const { state } = run;
      Object.assign(run, { state: "closed", closedAt: Date.now() });
      if (!saveClosed()) {
        run.state = state;
        delete run.closedAt;
        return false;
      }
      save();
      return true;
    },
    /** One bot's closed panes whose conversation can be opened again. */
    shelved: (botId) => closedRuns().filter((run) => run.botId === botId),
    /** Runs with no open pane whose conversation can still be opened, so their folder has to stay. */
    reopenable: () => [...runs.values()].filter((run) => !run.recovery?.replacement && (waiting.has(run.id)
      || prior.has(run.id) && !resumeSessionReason(run)
      || isClosed(run.id) && Date.now() - run.closedAt < CLOSED_MS && !resumeSessionReason(reopening(run)))),
    /** A deleted bot takes its closed panes along. */
    unshelve(botId) {
      const gone = closedRuns().filter((run) => run.botId === botId);
      for (const run of gone) runs.delete(run.id);
      if (gone.length) saveClosed();
    },
    resumed: (id) => mark(id, "running"),
    blocked(id, question) {
      const run = runs.get(id);
      if (!run || isClosed(id)) return false;
      if (run.blocked === question && saved) return true;
      run.blocked = question;
      return save();
    },
    ended: (id) => mark(id, "ended"),
    respawned(id, local, root, generation) {
      const run = runs.get(id);
      if (!run || prior.has(id)) return !generation;
      const session = run.session ?? run.helperSession;
      if (session?.hookTarget) {
        if (session.launchGeneration !== generation || !Number.isSafeInteger(root) || root <= 0) return false;
        session.hookTarget = { ...session.hookTarget, root };
      } else {
        if (generation) return false;
        if (Boolean(run.local) === local) return true;
      }
      if (local) run.local = true;
      else delete run.local;
      return save() || !session?.hookTarget;
    },
    closed(id) {
      if (!load()) return false;
      const run = runs.get(id);
      if (!run) return true;
      runs.delete(id);
      if (saveOne(run)) {
        waiting.delete(id);
        prior.delete(id);
        return true;
      }
      runs.set(id, run);
      return false;
    },
    /** A pane left running in the worker host at quit. */
    kept(id) {
      const run = runs.get(id);
      if (!run || run.kept) return;
      run.kept = true;
      save();
    },
    /** Every record a previous run left, whether its pane still runs in a worker host or not. */
    left: () => [...prior].map((id) => runs.get(id)).filter(Boolean),
    /** Panes of a previous run that this start has not settled yet. */
    unsettled: () => [...prior, ...waiting],
    live: (id) => runs.has(id) && !prior.has(id) && !waiting.has(id) && !isClosed(id),
    /** A kept pane is live again: its record follows the pane from here on. */
    adopted(id, generation) {
      const run = runs.get(id);
      if (!run || !(prior.delete(id) || waiting.delete(id))) return;
      if (generation) run.generation = generation;
      delete run.kept;
      if (run.state === "ended") return save();
      saved = false;
      // Panes replayed together share a save before their new generations go to the page.
      return adoption ??= Promise.resolve().then(() => {
        adoption = null;
        return saved || save();
      });
    },
    /** A worker host this start cannot reach may still run the pane: nothing resumes or drops it meanwhile. */
    held(id) {
      prior.delete(id);
      if (runs.has(id)) waiting.add(id);
    },
    detached: (ids) => ids.filter(id => waiting.has(id)).map(id => runs.get(id)).filter(Boolean),
    requestClose(id) {
      if (!load()) return false;
      const run = runs.get(id);
      if (!run) return false;
      run.closing = true;
      if (save()) return true;
      delete run.closing;
      return false;
    },
    /** One bot's records a worker host this start cannot reach may still run. */
    heldBy: (botId) => [...waiting].map((id) => runs.get(id)).filter((run) => run?.botId === botId),
    launched(botId, operation) {
      if (!load()) throw new Error("Could not read the worker panes");
      return [...runs.values()].find(run => run.botId === botId && run.operation === operation);
    },
    has: (id) => runs.has(id),
    session: (id) => runs.get(id)?.session,
    /** That host is gone after all, so the pane takes the restart path. */
    released(id) {
      if (waiting.delete(id)) prior.add(id);
    },
    /** Panes a previous run left mid-run, by the bot that spawned them. */
    restarted(excluded = new Set()) {
      const bots = new Map();
      for (const id of prior) {
        const run = runs.get(id);
        if (run?.state === "running" && !run.closing && !excluded.has(id)) bots.set(run.botId, [...(bots.get(run.botId) ?? []), run]);
      }
      return bots;
    },
    receipt(run, text) {
      if (run.notice?.text === text) return run.notice.messageId;
      const previous = run.notice;
      run.notice = { text, messageId: randomUUID() };
      if (save()) return run.notice.messageId;
      run.notice = previous;
      return null;
    },
    delivered(run) {
      if (prior.has(run.id)) return this.closed(run.id);
      delete run.notice;
      save();
    },
    forget(botId, excluded = new Set()) {
      for (const id of prior) {
        if (runs.get(id)?.botId !== botId || excluded.has(id)) continue;
        runs.delete(id);
        prior.delete(id);
      }
      save();
    },
    /** Counts a launch whose note never landed; returns how many records that dropped. */
    missed(botId, excluded = new Set(), only) {
      let dropped = 0;
      for (const id of prior) {
        const run = runs.get(id);
        if (run?.botId !== botId || excluded.has(id) || (only && id !== only)) continue;
        run.missed = (run.missed ?? 0) + 1;
        if (run.missed < MISSES) continue;
        runs.delete(id);
        prior.delete(id);
        dropped++;
      }
      save();
      return dropped;
    },
  };
}

export function restartNoteText(panes) {
  const lines = panes.map((pane) => `- ${pane.label ? `${pane.label} ` : ""}[pane ${pane.id.slice(0, 8)}] in ${pane.cwd}, spawned ${new Date(pane.spawnedAt).toISOString()}`);
  return `RESTARTED: Wink restarted, so these panes you spawned closed mid-run:\n${lines.join("\n")}\nEdits in their folders are still there. Spawn a FRESH worker to continue, or tell the user.`;
}

// The mailbox resolves chat and authority from the pane, even when several panes share a bot.
export async function notifyRestartedPanes({ runs, mailbox, notePane, retryMs = RETRY_MS, tries = TRIES, warn = () => {}, noteText = restartNoteText, kept = new Map() }) {
  const notices = [...kept.values()];
  for (const panes of runs.restarted().values()) {
    for (const pane of panes) notices.push({ pane, text: noteText([pane]) });
  }
  if (!notices.length) return;
  const mail = await Promise.resolve().then(mailbox).catch(() => null);
  await Promise.all(notices.map(async ({ pane, text, delivered }) => {
    const { botId, id } = pane;
    const scope = { pane: id, bot: botId, teacher: pane.teacher ?? botId };
    const messageId = runs.receipt(pane, text);
    if (!messageId) return warn(`could not save restart notice for ${botId}`);
    let reason = "no mailbox";
    for (let attempt = 1; mail && attempt <= tries; attempt++) {
      try {
        await notePane(mail, scope, text, undefined, { messageId });
        delivered?.();
        if (runs.has(id)) runs.delivered(pane);
        return;
      } catch (error) {
        reason = error?.message ?? error;
        if (attempt < tries) await sleep(retryMs);
      }
    }
    const dropped = runs.missed(botId, undefined, id);
    warn(`restart note for ${botId} not delivered: ${reason}`);
    if (dropped) warn(`restart note for ${botId} dropped ${dropped} pane(s) after ${MISSES} launches`);
  }));
}
