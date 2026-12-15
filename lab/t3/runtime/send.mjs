import { withCommands } from "./control.mjs";

const unstarted = ["queued", "preparing"];
const runs = thread => [...thread.runs.values()].map(state => thread.projection?.read(state.runId)?.run).filter(Boolean);

export const isQueued = run => run?.status === "queued";

export function hasQueued(thread) {
  return runs(thread).some(isQueued);
}

/** The model of the reply a steer would join. A waiting message can name another one. */
export function steered(thread) {
  return runs(thread).find(run => !unstarted.includes(run.status))?.modelSelection ?? thread.selection;
}

/**
 * Sends a message that names its own model, the way T3's web client does (packages/client-runtime/src/state/commands.ts,
 * startThreadTurn). A running reply keeps its model and the message waits its turn, so a switch is never refused as busy.
 */
export async function sendWithModel({ control }, thread, { key, text, mode, modelSelection }, ready) {
  const target = mode === "steer" && runs(thread).find(run => !unstarted.includes(run.status));
  const sequence = await control(socket => withCommands(socket, (command, dispatch) => dispatch({
    type: "message.dispatch", commandId: key, threadId: thread.id, messageId: key, text, attachments: [], modelSelection,
    dispatchMode: target ? { type: "steer_active", targetRunId: target.id } : { type: "queue_after_active" },
    ...(!target && { explicitQueue: true }), createdBy: "user", creationSource: "web",
  })));
  try {
    await thread.projection.through(sequence);
  } catch {
    // The connection dropped after the engine took the message. The reopened one has caught up.
    await ready();
    await thread.projection.through(sequence);
  }
  return { threadId: thread.id, messageId: key, ...thread.projection.sent(key) };
}
