import { randomUUID } from "node:crypto";
import { dispatch } from "../../lab/t3/live/bind-consent.mjs";
import { observe } from "../../lab/t3/runtime/projection.mjs";
import { paneNoteText } from "../context-compaction.ts";

// Use the page's targeted steer command. A normal send can silently queue
// behind the run, where the fallback wake would deliver the same note again.
export function liveNotes({ host, store, current, target, input, notes }) {
  const pending = new Map();
  function clear(key) {
    for (const [id, entry] of pending) if (!key || entry.key === key) pending.delete(id);
  }
  async function send(row) {
    const bot = current();
    const run = target();
    const engine = host();
    if (!run?.activeAttemptId || !engine?.control || !engine.prepareTurn || !row.text || !row.workerSessionId) return;
    // With this driver the engine can add a message only by stopping the reply. The wake brings the report instead.
    const driver = engine.providers.find(provider => provider.instanceId === run.modelSelection.instanceId)?.driverKind;
    if (!driver || driver === "acpRegistry") return;
    const { id, threadId } = bot;
    const key = input(run);
    const eligible = () => {
      const active = target();
      const owner = store.bot(id);
      return active?.id === run.id && active.activeAttemptId === run.activeAttemptId &&
        ["running", "waiting"].includes(active.status) && active.userMessageId === run.userMessageId &&
        owner?.threadId === threadId && !owner.paneWakePaused && owner.shareTerminalWithChat !== false &&
        store.taskByThread(id, threadId)?.paneNotesPendingIds?.includes(row.id) &&
        !notes?.taken.get(JSON.stringify([threadId, key]))?.ids.includes(row.id);
    };
    if (!key || !eligible() || pending.has(row.id)) return;
    const messageId = randomUUID();
    const state = { threadId: run.threadId, runId: run.id, messageId, owner: run.userMessageId,
      attemptId: run.activeAttemptId, delivery: "steered" };
    const delivered = () => {
      store.markPaneNotesDelivered(id, threadId, row.id, [row.id]);
      store.flushSaves();
      pending.delete(row.id);
    };
    pending.set(row.id, { key, state, delivered });
    const liveNote = () => {
      if (pending.get(row.id)?.state !== state) return false;
      // The engine completes a withdrawn steer as well. That must not count as delivered.
      if (!eligible()) pending.delete(row.id);
      return pending.has(row.id);
    };
    // Muse never publishes a pending steer. Only a successful pickup distinguishes it from a withdrawal.
    const pickedUp = driver === "muse" ? delivered : undefined;
    const { text } = engine.prepareTurn(bot, paneNoteText(row.text), undefined, true, "", undefined, { turnKey: key, liveNote, pickedUp });
    try {
      await engine.control(socket => dispatch(socket, {
        type: "message.dispatch", commandId: randomUUID(), messageId, threadId: run.threadId,
        text, attachments: [], createdBy: "user", creationSource: "web", modelSelection: run.modelSelection,
        dispatchMode: { type: "steer_active", targetRunId: run.id },
      }, liveNote));
    } catch (error) {
      // A lost receipt can still be followed by confirmation on the thread feed.
      if (error?.refused) pending.delete(row.id);
    }
  }
  function projected(frames, projection) {
    if (!pending.size || !frames.some(frame => frame.kind === "snapshot" ||
      frame.event.type.startsWith("run.") || frame.event.payload?.type === "user_message")) return;
    // The command receipt and even the initial completed item precede provider pickup.
    for (const [noteId, { state, delivered }] of pending) {
      const snapshot = projection.read(state.runId);
      if (!snapshot || snapshot.run.activeAttemptId !== state.attemptId || snapshot.run.userMessageId !== state.owner) {
        pending.delete(noteId);
        continue;
      }
      if (observe(state, snapshot).some(event => event.type === "steer-confirmed")) delivered();
      else if (state.finished || !["running", "waiting"].includes(snapshot.run.status)) pending.delete(noteId);
    }
  }
  return { send, clear, projected };
}
