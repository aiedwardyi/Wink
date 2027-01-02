// How the composer should look while a turn is in flight, and what Enter
// does with the live box.
//
// A room's plain Enter posts at once like a 1:1: the working member steers it
// in, anyone else answers after the live turn. Only Ctrl+Enter holds a line
// client-side, flushed FIFO on settle.
// Lecturing the empty box about "the turn" made forever-chat feel like
// supervising an agent. Keep the queue; drop the gate-y chrome.
import type { Message, ModelSelection, TeamBot } from "@/state/store-types";
import { switchHeld } from "../../server/pending-model.ts";
import type { RoomPersonTag } from "../../shared/room-routing";
import { roomRespondersForComposer } from "./group-routing";
import type { MessageKey } from "./i18n";

export type ComposerBusySendAction = "block" | "dispatch" | "enqueue";

/** What Enter should do. `heldCount` is informational — a room that
 * already holds a line still enqueues the next Ctrl+Enter. */
export function composerBusySendAction(input: {
  locked: boolean;
  isRoom: boolean;
  busy: boolean;
  after?: boolean;
  heldCount?: number;
}): ComposerBusySendAction {
  if (input.locked) return "block";
  if (input.isRoom && input.busy && input.after) return "enqueue";
  return "dispatch";
}

/** The working member a line is for alone; an @ to anyone else keeps the room's routing. */
export function roomLineTaker<T extends { id: string; name: string; hidden?: boolean }>(
  text: string,
  members: T[],
  busyBotId: string | null | undefined,
  replyTo?: Pick<Message, "from" | "author"> | null,
  picked?: readonly string[],
  people?: readonly RoomPersonTag[],
  teamBots?: readonly TeamBot[],
  askerId?: string,
  beside: readonly { id: string }[] = [],
  mentionAt?: readonly number[],
): T | undefined {
  if (!busyBotId) return undefined;
  const responders = roomRespondersForComposer(text, members, { defaultResponder: { kind: "member", botId: askerId ?? busyBotId } }, replyTo, picked, people, teamBots, mentionAt);
  const [only, ...others] = responders;
  return only && !others.length && [busyBotId, ...beside.map((work) => work.id)].includes(only.id) ? members.find((member) => member.id === only.id) : undefined;
}

export const roomLineSteers = <T extends { id: string; name: string; hidden?: boolean }>(...line: Parameters<typeof roomLineTaker<T>>): boolean => Boolean(roomLineTaker(...line));

/** The model a 1:1 send runs on: a send that queues for the next turn runs on the held pick. */
export function modelForNextSend<T extends ModelSelection>(
  bot: { modelSelection: T; pendingModelSelection?: T | null },
  input: { busy: boolean; canSteer: boolean },
): T {
  const { modelSelection, pendingModelSelection } = bot;
  if (!input.busy || !pendingModelSelection) return modelSelection;
  return input.canSteer && !switchHeld({ modelSelection, pendingModelSelection }) ? modelSelection : pendingModelSelection;
}

/** Prefer the live textarea. A fill+Enter burst updates the DOM before
 * React re-renders; reading only the rendered draft resends the first line or
 * sends "" and drops the later ones. An empty live value wins so a second
 * Enter in the same tick cannot duplicate the line we just cleared. */
export function composerSendSourceText(
  liveValue: string | null | undefined,
  renderedText: string,
): string {
  return typeof liveValue === "string" ? liveValue : renderedText;
}

/** Take the oldest room hold so settle starts one POST at a time. */
export function peelNextBusyRoomSend<T>(queue: readonly T[]): { next: T | undefined; rest: T[] } {
  if (queue.length === 0) return { next: undefined, rest: [] };
  const [next, ...rest] = queue;
  return { next, rest };
}

/** New array identity so a flush `onError` re-runs the peel effect.
 * The failed head stays dequeued — putting it back would retry-loop. */
export function rearmRoomFlushHold<T>(remaining: readonly T[]): T[] {
  return remaining.slice();
}

export interface ComposerBusyInput {
  busy: boolean;
  canSteer: boolean;
  idlePlaceholder: string;
  /** Touch has no Ctrl+Enter; a hold on Send does the same. */
  touch?: boolean;
}

export interface ComposerBusyChrome {
  placeholder: string;
  sendAriaKey: MessageKey;
  sendTitleKey: MessageKey;
}

export function composerBusyChrome(input: ComposerBusyInput): ComposerBusyChrome {
  if (!input.busy) {
    return {
      placeholder: input.idlePlaceholder,
      sendAriaKey: "composer.sendMessage",
      sendTitleKey: "composer.send",
    };
  }
  const steerKey = input.touch ? "composer.sendIntoTurnTouch" : "composer.sendIntoTurn";
  return {
    placeholder: input.idlePlaceholder,
    sendAriaKey: input.canSteer ? steerKey : "composer.sendMessage",
    sendTitleKey: input.canSteer ? steerKey : "composer.send",
  };
}
