import { RESUME_FAILED_RE } from "./worker-resume.mjs";

// What each program prints when it may not open a conversation from another sign-in.
const REFUSED_RE = /^\s*(?:[^\w\s+-]\s+)?(?:Error: )?(?:Nothing was sent: this session |This conversation ran under |This session (?:does not run under|wasn['’]t opened)|This thread was created with a different ChatGPT account)/m;
// It refuses as it opens, so the same words later are the worker's own output.
const OPENING_MS = 120_000;
// Engines whose conversation does not carry over, so a move starts them again on their task.
const RESTARTS = { grok: "Grok", agy: "Gemini" };

/** Keeps a moved pane where it was: same row, same place, same open views. */
export function takeOver(session, { label, spawnedAt, seq, viewers, desktopSize, launchProject, respawn, line, program, personTyped, operation }) {
  Object.assign(session, { label, spawnedAt, seq, viewers, desktopSize, launchProject, respawn, line, program, personTyped, operation });
}

/** Moves a worker at its usage limit to the next sign-in of the same AI, in its own pane. */
export function createWorkerMoves({ launch, record, environment, platform, checkMs, readyMs, retire, timeout, start, typeCommand, drain, rejectPending, fail, note }) {
  const carried = new WeakSet();
  const restarting = new WeakSet();
  const ask = (session, move) => Promise.resolve()
    .then(() => launch({ botId: session.botId, label: session.label, command: session.engine, environment: environment(), move: { ...record(session.id), ...move } }))
    .catch(() => null);
  // The check sees a new screen up to one round late.
  const touched = (session) => (session.personTyped && RESTARTS[session.engine]) || session.userInputAt >= session.stallChangedAt - checkMs || session.stallArmedAt >= session.stallChangedAt;

  const end = async (session, pty) => {
    const ended = { ...session, pty, key: null, retired: true, closing: true, viewers: new Set() };
    await retire(ended, true);
    if (pty.exited) await timeout(pty.exited, readyMs, "Terminal worker did not exit");
    // A lost worker host may still run the old program.
    if (pty.released?.()) throw new Error("Terminal worker did not exit");
    await ended.swept;
  };
  const replace = async (session, worker) => {
    const kept = Boolean(worker.session.forkOf || (worker.session.engine === "codex" && worker.session.nativeId));
    // Only Windows confirms a session, so only there can a restart pick up one that had not confirmed yet.
    if (kept && platform === "win32") worker.session.source = "resume";
    const { pty } = session;
    // The old program's last output and exit are not the pane's any more; closing the pane still ends it.
    session.pty = Object.create(pty, { write: { value() {} }, resize: { value() {} } });
    session.respawn = [];
    session.shellExecuting = false;
    // What was sent to the old conversation is not for a new one.
    if (!kept) session.program = {};
    session.wake?.();
    let current = session;
    try {
      await end(session, pty);
      if (session.retired) return;
      current = await start({ key: session.key, event: { sender: session.owner }, input: { botId: session.botId, label: session.label, cols: session.cols, rows: session.rows },
        folder: { teacher: session.teacher }, cwd: session.cwd, cancelPromise: new Promise(() => {}), botPane: true, worker, moved: session });
      session.retired = true;
      if (current.retired) return;
      if (kept) carried.add(current);
      await typeCommand(current, worker);
      await drain(current);
      return true;
    } catch (cause) {
      rejectPending(current, cause);
      fail(current, cause);
    }
  };
  const refused = (session) => {
    if (!carried.has(session) || session.personTyped || session.userInputAt !== -Infinity || session.stallScreenAt - session.startedAt >= OPENING_MS) return false;
    const text = session.screen.text();
    return REFUSED_RE.test(text) || RESUME_FAILED_RE.test(text);
  };
  const again = async (session) => {
    carried.delete(session);
    const worker = await ask(session, { fresh: true });
    if (session.retired || session.exitCode !== null) return true;
    if (worker?.kind !== "managed" || session.userInputAt !== -Infinity) return false;
    await replace(session, worker);
    return true;
  };

  return {
    /** Settles a still screen: null when the worker goes on, else the sign-in its note should name, if any. */
    async settle(session, limit, limitKey) {
      if (!limit) return refused(session) && await again(session) ? null : undefined;
      if (limit.model || limit.resumes || session.permissions?.pending.length || touched(session) || !record(session.id)?.movable) return undefined;
      const { stallChangedAt } = session;
      const worker = await ask(session);
      if (session.retired || session.exitCode !== null || session.workerFinished || session.reportAt >= session.stallArmedAt) return null;
      if (session.stallChangedAt !== stallChangedAt) {
        session.limitsNoted.delete(limitKey);
        session.stallFired = false;
        return null;
      }
      if (worker?.kind !== "managed" || touched(session)) return worker?.next;
      const restarted = RESTARTS[worker.session.engine];
      if (!await replace(session, worker)) return null;
      if (limit.planModel) note(session, `LIMIT: ${limit.engine}’s plan does not include this model. Switched to ${worker.moved} in the same pane.`);
      else if (restarted) note(session, `LIMIT: ${restarted} hit its usage limit and started again on ${worker.moved} in the same pane. Its conversation did not carry over, so it reads its task again and goes on from the work in ${session.cwd}.`);
      return null;
    },
    /** Whether a worker that could not open its conversation is starting again on its card, so its end is no news. */
    restarts(session) {
      if (session.workerFinished && refused(session)) {
        restarting.add(session);
        void again(session).finally(() => restarting.delete(session));
      }
      return restarting.has(session);
    },
  };
}
