import { useSyncExternalStore } from "react";
import { VERIFY_ROUTES, verifyCardStale, type VerifyCardData, type VerifyCounts, type VerifyIssue, type VerifyTile } from "../../shared/live-verify";
import type { ThreadFacts } from "../../shared/thread-facts";
import { factOr } from "./thread-facts";
import { request } from "@/lib/api-request";
import { checkThread, closeShow, followPane, onTab, parkShow, peopleThread, showCheck, showMap, showMedia, showTerminal, showTimeline, showWorkers, unparkShow, type PaneTool } from "@/lib/show-pane";
import type { Message } from "@/state/store";
import { trackFeature, trackScreen } from "./usage-stats";

export interface VerifyWatchOpen {
  threadId: string;
  owner: string;
  messageId?: string;
  /** The card that opened a historical replay, even when its row is off-page. */
  card?: VerifyCardData;
  /** opened from Watch live, so the panel closes 3 s after the end */
  live: boolean;
}

let open: VerifyWatchOpen | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function openVerifyWatch(next: VerifyWatchOpen) {
  trackScreen("watch");
  trackFeature("watch.open");
  open = next;
  showCheck(next.threadId);
  emit();
}

export function closeVerifyWatch() {
  if (!open) return;
  open = null;
  emit();
}

/** The header's checker button: fronts the Check tab, or shuts the checker from there. */
export function toggleVerifyWatch(next: VerifyWatchOpen) {
  if (open?.threadId !== next.threadId) openVerifyWatch(next);
  else if (checkThread() === next.threadId) closeVerifyWatch();
  else showCheck(next.threadId);
}

let parked: VerifyWatchOpen | null = null;

/** The right pane's close: the checker goes with the file. */
export function closePane() {
  parked = null;
  closeVerifyWatch();
  closeShow();
}

/** Bot Details takes the slot: the pane shuts, keeping its tab and checker to come back on. */
export function parkPane() {
  const watching = open;
  closeVerifyWatch();
  parkShow();
  parked = watching;
}

/** Brings back the pane Bot Details parked when it was this chat's; forgets it either way. */
export function unparkPane(threadId?: string) {
  const watching = parked;
  parked = null;
  if (!unparkShow(threadId) || !watching) return;
  open = watching;
  emit();
}

/** A tool from the pane's tabs, its tool list or its Alt key. Check fronts the checker open in this chat, else opens the chat's last check when it can show one. */
export function openPaneTool(tool: PaneTool, threadId: string, card: VerifyCardData | undefined, phone = false) {
  if (tool === "workers") showWorkers(threadId);
  else if (tool === "media") showMedia(threadId);
  else if (tool === "map") showMap(threadId);
  else if (tool === "timeline") showTimeline(threadId);
  else if (tool === "terminal") {
    trackScreen("terminal");
    trackFeature("terminal.open");
    showTerminal(threadId);
  } else if (open?.threadId === threadId) showCheck(threadId);
  else if (card && canWatch(card, phone)) openVerifyWatch({ threadId, owner: card.owner, live: verifyCardAction(card, phone && !card.doc) === "live" });
}

/** Every tab's Alt key: shuts the pane from that tab, else opens or fronts it. */
export function togglePaneTool(tool: PaneTool, threadId: string, card: VerifyCardData | undefined) {
  // From People the pane is on no tool, so the key opens that tool instead of shutting the pane.
  if (peopleThread() === threadId) return openPaneTool(tool, threadId, card);
  // A checker that shut itself leaves its tab picked with no pane on screen.
  if (onTab(threadId) !== tool || tool === "check" && open?.threadId !== threadId) return openPaneTool(tool, threadId, card);
  window.dispatchEvent(new Event("orbit:pane-key-close"));
  closePane();
}

/** Whether the Check tab can open this check: live while it runs, its replay once done. A phone watches a doc check live; only a site check waits for the end. */
export function canWatch(card: VerifyCardData | undefined, phone = false) {
  const action = card && verifyCardAction(card, phone && !card.doc);
  return action === "live" || action === "watch";
}

/** A desktop chat switch: the checker stays with its chat while the pane goes along to the next one, and reopens the next chat's own check when Check is where it lands. */
export function followChat(threadId: string, map: boolean, card: VerifyCardData | undefined) {
  closeVerifyWatch();
  if (followPane(threadId, map, canWatch(card)) === "check") openPaneTool("check", threadId, card);
}

export function useVerifyWatch(): VerifyWatchOpen | null {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => open, () => null);
}

export interface VerifyShowing {
  runId: string;
  checks: number;
  by: NonNullable<VerifyCounts["by"]>;
}

let showing: VerifyShowing | null = null;

export function setVerifyShowing(next: VerifyShowing | null) {
  if (!showing && !next) return;
  showing = next;
  emit();
}

/** The replay of this run while it plays, so the chat card can show its lanes for the same time. */
export function useVerifyShowing(runId: string): VerifyShowing | null {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => showing?.runId === runId ? showing : null, () => null);
}

let chosenTab: { runId: string; tile: VerifyTile } | null = null;

export function chooseVerifyTab(runId: string, tile: VerifyTile) {
  chosenTab = { runId, tile };
}

export function verifyChosenTab(runId: string): VerifyTile | null {
  return chosenTab?.runId === runId ? chosenTab.tile : null;
}

export function verifyCardIn(messages: readonly Message[], owner?: string, messageId?: string): VerifyCardData | undefined {
  return messages.findLast(message => message.kind === "note" && message.verify && (owner === undefined || message.verify.owner === owner) && (messageId === undefined || message.id === messageId))?.verify;
}

export function verifyCardForChat(messages: readonly Message[], facts?: ThreadFacts<Message>, owner?: string, messageId?: string): VerifyCardData | undefined {
  return factOr({ facts }, ({ check }) => {
    if (owner === undefined && messageId === undefined) return check?.verify;
    return verifyCardIn(messages, owner, messageId) ?? (check ? verifyCardIn([check], owner, messageId) : undefined);
  }, () => verifyCardIn(messages, owner, messageId));
}

export function verifyCardForWatch(messages: readonly Message[], facts: ThreadFacts<Message> | undefined, watch: VerifyWatchOpen): VerifyCardData | undefined {
  return verifyCardForChat(messages, facts, watch.owner, watch.messageId) ?? watch.card;
}

export function rerunVerify(card: VerifyCardData, threadId: string): Promise<unknown> {
  return request(VERIFY_ROUTES.decision.replace(":runId", encodeURIComponent(card.runId)), { method: "POST", body: JSON.stringify({ action: "rerun", nonce: card.decisionNonce, owner: card.owner, threadId }) });
}

export type VerifyCardAction = "live" | "watch" | "rerun" | null;

/** The card's one button. A phone gets Watch only after the end. */
export function verifyCardAction(card: VerifyCardData, phone: boolean, now = Date.now()): VerifyCardAction {
  const stale = verifyCardStale(card, now);
  const running = !stale && (card.status === "preparing" || card.status === "running");
  if (running) return card.live && !phone ? "live" : null;
  if (card.status === "waiting" && !stale) return null;
  return card.replay?.length ? "watch" : "rerun";
}

/** Live view only while the panel is open, its chat is shown and the window is on screen. */
export function verifyLiveGate(panelOpen: boolean, chatHidden: boolean, visibility: DocumentVisibilityState): boolean {
  return panelOpen && !chatHidden && visibility === "visible";
}

export const VERIFY_REEL_MAX = 5;

export function verifyReel(issues: readonly VerifyIssue[]): VerifyIssue[] {
  return issues.slice(0, VERIFY_REEL_MAX);
}

/** At the end the panel turns to the tab with problems, desktop first. */
export function verifyEndTab(issues: readonly VerifyIssue[]): VerifyTile {
  return issues.length && !issues.some(issue => issue.tile === "desktop") ? "phone" : "desktop";
}
