import {
  botDraftId, confirmUnconfirmedSend, failedComposerSends, forgetFailedComposerSend, getDraftAttachments, markDraftEdited,
  rememberFailedComposerSend, replyDraft, restoreComposerDraft, restoredSendId, SENDING_PREFIX, storedDraft, takeQueuedDraft,
} from "../../../src/lib/drafts.ts";
import { connectedDrafts } from "./storage.ts";

const thread = "trial-thread";
const key = botDraftId("trial-bot", thread);
const path = "/api/threads/trial-thread/drafts";
const claiming = new Set<string>();
type Draft = { id: string; sendId: string; text: string };

function valid(items: unknown): items is Draft[] {
  const ids = new Set<string>();
  const sends = new Set<string>();
  const id = (value: unknown) => typeof value === "string" && /^[\w.-]{1,128}$/.test(value);
  return Array.isArray(items) && items.every(item => {
    if (!item || Object.keys(item).length !== 3 || !id(item.id) || !id(item.sendId) ||
        typeof item.text !== "string" || !item.text.trim() || ids.has(item.id) || sends.has(item.sendId)) return false;
    ids.add(item.id);
    sends.add(item.sendId);
    return true;
  });
}

function restore({ sendId, text }: Draft) {
  // A cancelled ID replays the cancellation. Retry and Send both need a fresh ID.
  const prior = failedComposerSends(key).find(row => row.sendId === sendId);
  if (prior) forgetFailedComposerSend(key, prior.id);
  confirmUnconfirmedSend(key, sendId);
  takeQueuedDraft(sendId);
  if (restoredSendId(key) === sendId && storedDraft(key) === text) {
    markDraftEdited(key);
    return;
  }
  if (!storedDraft(key) && !getDraftAttachments(window.localStorage, key).length && !replyDraft(thread)) {
    markDraftEdited(key);
    restoreComposerDraft(key, { text, attachments: [] });
    if (storedDraft(key) !== text) throw new Error("Missing restored draft");
  } else {
    const row = rememberFailedComposerSend(key, { threadId: thread, text, requestText: text, sendId: crypto.randomUUID() });
    const saved = JSON.parse(window.localStorage.getItem(SENDING_PREFIX + row.id) ?? "{}");
    if (saved.draftId !== key || saved.send?.sendId !== row.sendId || saved.send.text !== text ||
        saved.send.requestText !== text || saved.send.sending) throw new Error("Missing unsent draft");
  }
}

export async function reclaim(pending: readonly { sendId?: string }[] = []) {
  if (!connectedDrafts || window.__winkT3Connected !== true) return;
  try {
    for (const row of failedComposerSends(key)) {
      if (pending.some(entry => entry.sendId === row.sendId)) forgetFailedComposerSend(key, row.id);
    }
    const response = await window.fetch(path);
    if (!response.ok) return;
    const body = await response.json();
    if (window.__winkT3Connected !== true || !body || Object.keys(body).length !== 1 ||
        !valid(body.drafts) || !body.drafts.length || !connectedDrafts.restore(body.drafts, restore)) return;
    const ids: string[] = body.drafts.map((draft: Draft) => draft.id).filter((id: string) => !claiming.has(id));
    if (!ids.length) return;
    for (const id of ids) claiming.add(id);
    try {
      await window.fetch(path + "/ack", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }),
      });
    } finally {
      for (const id of ids) claiming.delete(id);
    }
  } catch {
    // The bridge retains unacknowledged rows for the next connection.
  }
}

// The store otherwise restores both Stop's returned list and a racing DELETE's send.
export async function controlResponse(response: Response) {
  if (!connectedDrafts || window.__winkT3Connected !== true || !response.ok) return response;
  const body = await response.json();
  delete body.returned;
  delete body.send;
  void reclaim();
  return Response.json(body);
}
