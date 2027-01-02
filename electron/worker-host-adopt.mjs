const SLICE_MS = 8;
const PIECE = 16 * 1024;
const RETRY_MS = 30_000;
const UNKNOWN_BOT_MS = 10 * 60_000;
const REPLAY_MS = 60_000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
const paneName = (run) => `${run.label ? `${run.label} ` : ""}[pane ${run.id.slice(0, 8)}]`;

function* pieces(text, size) {
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + size);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && end - start > 1 && last >= 0xd800 && last <= 0xdbff) end--;
    yield text.slice(start, end);
    start = end;
  }
}

/** Hands kept panes' old output on in slices of 8 ms or less, one queue for every pane, so taking back 20 panes never freezes the app. */
export function createReplayPacer({ sliceMs = SLICE_MS, clock = () => performance.now(), defer = setImmediate } = {}) {
  let queue = [];
  let head = 0;
  let scheduled = false;
  const drain = () => {
    const began = clock();
    while (head < queue.length) {
      const run = queue[head];
      queue[head++] = undefined;
      try { run(); } catch (error) { queueMicrotask(() => { throw error; }); }
      if (clock() - began >= sliceMs) break;
    }
    if (head < queue.length) return void defer(drain);
    queue = [];
    head = 0;
    scheduled = false;
  };
  const push = (run) => {
    queue.push(run);
    if (scheduled) return;
    scheduled = true;
    defer(drain);
  };
  return {
    /** Wraps what the client's `attach()` returned. Once the old output is in, live output goes straight through again. */
    wrap({ pty, replayed }) {
      let pacing = true;
      let pending = 0;
      const hand = (run) => {
        if (!pacing && !pending) return run();
        pending++;
        push(() => {
          pending--;
          run();
        });
      };
      const paced = Object.create(pty, {
        onData: { value: (listener) => pty.onData((text) => { for (const piece of pieces(text, pacing ? PIECE : Infinity)) hand(() => listener(piece)); }) },
        onSize: { value: (listener) => pty.onSize?.((size) => hand(() => listener(size))) },
        onExit: { value: (listener) => pty.onExit((event) => hand(() => listener(event))) },
        onError: { value: (listener) => pty.onError((error) => hand(() => listener(error))) },
      });
      return { pty: paced, replayed: replayed.then(() => new Promise((resolve) => push(() => { pacing = false; resolve(); }))) };
    },
  };
}

/** The lines a bot reads about the panes the worker host held on to for it. */
export function keptNoteText({ running = [], finished = [], unreachable = [] }) {
  const lines = [];
  if (running.length) lines.push(`KEPT RUNNING: ${running.map((run) => `${paneName(run)} (${run.engine ?? "script"}) still ${run.engine ? "working" : "running"}`).join("; ")}.`);
  if (finished.length) lines.push(`FINISHED WHILE WINK WAS DOWN: ${finished.map(({ run, reported, exitCode, gone }) => `${paneName(run)} ${reported ? "reported (report above)" : `${exitCode === null ? "command ended" : `exit ${exitCode}`}, no report: ${gone ? "its pane closed with the worker host" : "read it, then close it"}`}`).join("; ")}.`);
  if (unreachable.length) lines.push(`WORKERS UNAVAILABLE: Wink cannot reach its background worker host, so it cannot tell whether these panes still run: ${unreachable.map(paneName).join("; ")}. It does not restart them, and checks again every ${RETRY_MS / 1000} s.`);
  return lines.join("\n");
}

const adoptions = new WeakMap();

/**
 * Takes back the panes a worker host kept through a quit, an update or a crash, then lets `recover` restart only the ones really gone.
 * A host this app cannot reach blocks both: its panes are neither stopped nor started a second time.
 */
export function adoptWorkers(options) {
  const { runs, detached } = options;
  const active = adoptions.get(runs);
  if (active) {
    for (const run of detached ?? []) active.pending.set(run.id, run);
    return active.done;
  }
  const pending = new Map();
  const done = Promise.resolve().then(async () => {
    try {
      await takeWorkers(options, pending);
      // A disconnect can also arrive while the last report is being delivered.
      while (pending.size && !runs.fenced) await takeWorkers({ ...options, detached: [] }, pending);
    } finally {
      adoptions.delete(runs);
    }
  });
  adoptions.set(runs, { pending, done });
  return done;
}

async function takeWorkers({ client, runs, host, detached, mailbox = async () => null, botNames = async () => null, recover = async () => {}, warn = () => {}, pacer = createReplayPacer(), wait = sleep, retryMs = RETRY_MS, unknownBotMs = UNKNOWN_BOT_MS, replayMs = REPLAY_MS }, pending) {
  if (runs.load?.() === false) {
    warn("worker pane records unreadable: panes left alone");
    do {
      if (runs.fenced) return;
      await wait(retryMs);
    } while (!runs.load());
  }
  const records = new Map();
  for (const run of detached ?? runs.left()) {
    // A pane that ran in the app ended with it: no worker host can hand it back, so it never waits for one.
    if (!run.local) records.set(run.id, run);
    else if (run.state !== "running") runs.closed(run.id);
  }
  const notices = new Map();
  const notice = (pane, lists, delivered) => notices.set(pane.id, {
    pane, delivered, finished: lists.finished?.[0],
    get text() { return keptNoteText(lists); },
  });
  const report = () => {
    const kept = new Map(notices);
    notices.clear();
    return recover(kept);
  };
  // Listeners go on in the same tick as `attach()`: the host sends the old output right behind its reply.
  const take = (run, pane, mail) => {
    if (runs.live?.(run.id)) return null;
    const attached = client.attach(pane.id, 0);
    const outcome = attached && host.adoptPane(run, pane, pacer.wrap(attached), mail);
    if (!outcome) {
      attached?.pty.detach();
      runs.held(run.id);
      records.set(run.id, run);
      warn(`worker host pane ${run.id.slice(0, 8)} not taken back`);
      return null;
    }
    return Promise.race([outcome, wait(replayMs).then(() => "late")]).then((result) => {
      if (result === "late" || !result) {
        if (runs.live?.(run.id)) return;
        if (result === "late") attached.pty.detach(new Error("Worker replay timed out"));
        runs.held(run.id);
        records.set(run.id, run);
        return warn(`worker host pane ${run.id.slice(0, 8)} did not finish its replay`);
      }
      // A quiet screen after a report is not an end: only the command's own end closes the pane.
      const finished = result.exitCode !== null || !result.running;
      if (!finished) return notice(run, { running: [run] });
      const end = { run, reported: result.reported, exitCode: result.exitCode };
      notice(run, { finished: [end] }, () => {
        if (end.reported) void Promise.resolve().then(() => result.stillFinished?.() && host.closeForBot(run.botId, run.id)).catch(warn);
      });
    });
  };
  const adopt = async (panes) => {
    const [mail, names] = await Promise.all([Promise.resolve().then(mailbox).catch(() => null), Promise.resolve().then(botNames).catch(() => null)]);
    const strangers = [];
    const taken = [];
    for (const pane of panes) {
      const run = records.get(pane.id);
      records.delete(pane.id);
      if (!run) {
        if (!detached && !runs.has(pane.id)) warn(`worker host pane ${pane.id.slice(0, 8)} has no verified owner`);
        continue;
      }
      if (pane.tag && pane.tag !== run.botId) {
        runs.held(run.id);
        warn(`worker host pane ${run.id.slice(0, 8)} has a different owner`);
      } else if (!runs.has(run.id) || run.closing) {
        runs.held(run.id);
        client.drop(pane.id, () => runs.closed(run.id));
      } else if (names && !Object.hasOwn(names, run.botId)) {
        runs.held(run.id);
        strangers.push([run, pane]);
      } else taken.push(take(run, pane, mail));
    }
    await Promise.all(taken);
    // The bot list may still be loading, so an unknown owner gets one more look before its pane is stopped.
    if (strangers.length) void wait(unknownBotMs).then(async () => {
      const [mail, names] = await Promise.all([Promise.resolve().then(mailbox).catch(() => null), Promise.resolve().then(botNames).catch(() => null)]);
      await Promise.all(strangers.map(([run, pane]) => {
        if (!runs.has(run.id) || run.closing) return client.drop(pane.id);
        if (!names || Object.hasOwn(names, run.botId)) return take(run, pane, mail);
        client.drop(run.id);
        return runs.closed(run.id);
      }));
      if (notices.size) await report();
    }).catch(warn);
  };
  for (let told = false; !runs.fenced; pending.size || await wait(retryMs)) {
    for (const [id, run] of pending) records.set(id, run);
    pending.clear();
    const left = client.left();
    const panes = left === "none" ? [] : left === "kept" && await client.prewarm() ? await client.panes().catch(() => null) : null;
    if (runs.fenced) return;
    for (const id of records.keys()) if (runs.live?.(id)) records.delete(id);
    if (!panes && records.size) {
      // No adopt, no stop and no restart while the host cannot be asked.
      for (const run of records.values()) runs.held(run.id);
      if (told) continue;
      told = true;
      warn(`worker host unreachable (${client.state().fault?.detail ?? left}): its panes are left alone`);
      for (const run of records.values()) notice(run, { unreachable: [run] });
      // Local rows resume in this report: the next pass must not release or recover rows while it runs.
      await report().catch(warn);
      continue;
    }
    if (!panes) return report();
    // The host that saw a job end may be gone, even when another one runs by now.
    const lists = new Set(panes.map((pane) => pane.id));
    let ended = left === "none" || [...records.keys()].some((id) => !lists.has(id)) ? client.ended([...records.keys()]) : new Map();
    if (left === "none") void client.prewarm();
    await adopt(panes);
    // What no host holds any more takes the restart path, or is over if its run had ended.
    for (let before = Infinity; ; ended = client.ended([...records.keys()])) {
      for (const run of records.values()) {
        if (lists.has(run.id)) continue;
        // It may have finished or been cut off: neither note nor restart until its end can be read.
        if (ended.get(run.id) === "unknown") {
          runs.held(run.id);
          continue;
        }
        records.delete(run.id);
        // Its bot closed it while it was held.
        if (!runs.has(run.id)) continue;
        if (run.closing) { runs.closed(run.id); continue; }
        if (ended.has(run.id)) {
          runs.held(run.id);
          notice(run, { finished: [{ run, reported: run.state === "reported", exitCode: ended.get(run.id), gone: true }] }, () => {
            if (runs.closed(run.id)) client.clearEnded(run.id);
          });
          continue;
        }
        runs.released(run.id);
        if (run.state !== "running") runs.closed(run.id);
      }
      if (!records.size) return report();
      if (pending.size || [...records.keys()].some(id => lists.has(id))) {
        if (notices.size) await report().catch(warn);
        break;
      }
      if (records.size < before) {
        warn(`worker host ends unreadable: ${records.size} pane(s) left alone`);
        await report().catch(warn);
      }
      before = records.size;
      if (!pending.size) await wait(retryMs);
      if (pending.size || runs.fenced) break;
    }
  }
}
