import type { PeerForumContext } from "./rooms/guards.ts";
import { guestsRead, hostedGuestLine, hostedMembersBegan, membersTyped } from "./rooms/multiplayer.ts";
import { visitorsSince } from "./rooms/visitors.ts";
import type { ToolScope } from "./tool-access.ts";

type AudienceChat =
  | {
      kind: "hosted";
      roomId: string;
      turnRootId?: string;
      askedLines: readonly (string | undefined)[];
      /** The lines this turn goes on from, a bot's hand-on too; none for a wake, a routine or a worker's report. */
      follows: readonly (string | undefined)[];
      untyped: boolean;
      carriedMemberBegan?: boolean;
      carriedAnswersGuest?: boolean;
    }
  | {
      kind: "joined";
      guestLinkOpen: boolean;
      memberTyped: boolean;
      memberBegan: boolean;
      answersGuestLine: boolean;
      carriedAnswersGuest?: boolean;
    }
  | {
      kind: "private";
      /** A private chat cannot tell who reads its answer; a group can, so it takes no such mark. */
      carriedForGuests?: boolean;
      carriedAnswersGuest?: boolean;
    };

export interface TurnAudienceInput {
  botId: string;
  threadId: string;
  chat: AudienceChat;
  webhook: boolean;
  readOnly: boolean;
  guestStarted: boolean;
  privateHelper?: boolean;
  peer?: PeerForumContext;
  inGroup: boolean;
  sharedBot: (roomThreadId: string, botId: string) => boolean;
  roomBots: (roomThreadId: string) => Set<string>;
}

export interface TurnAudience {
  guestLinkOpen: boolean;
  guestLine: string | undefined;
  answersGuest: boolean;
  /** Guests read this answer, so it opens none of the owner's own chats, routines or other bots. */
  forGuests: boolean;
  scope: ToolScope;
  /** Set when it is no team member's work: the only bots it may know of. */
  guestRoster: Set<string> | undefined;
}

/** Whether guests read a joined-room turn: it answers a guest's line, or the guest link is open on a non-member-typed turn. */
export function joinedGuestsRead(guestLinkOpen: boolean, answersGuestLine: boolean, memberTyped: boolean): boolean {
  return answersGuestLine || (!memberTyped && guestLinkOpen);
}

/** Single decision point for who reads a turn's answer, from the group's live state when the turn starts. */
export function turnAudience(input: TurnAudienceInput): TurnAudience {
  let guestLinkOpen = false;
  let guestLine: string | undefined;
  let answersGuest = false;
  let forGuests = false;
  let memberBegan = false;

  if (input.chat.kind === "hosted") {
    const { roomId, turnRootId, askedLines, follows, untyped, carriedMemberBegan, carriedAnswersGuest } = input.chat;
    guestLinkOpen = visitorsSince(roomId) !== undefined;
    guestLine = hostedGuestLine(roomId, [turnRootId, ...askedLines, ...follows]);
    const typedLines = untyped ? [] : askedLines;
    // all bots of a member's line share one chain, and what the first one's hand-on carries is not the second one's
    answersGuest = Boolean((carriedAnswersGuest && !membersTyped(roomId, typedLines)) || guestLine);
    memberBegan = !input.webhook && (carriedMemberBegan || hostedMembersBegan(roomId, follows));
    forGuests = answersGuest || guestsRead(roomId, guestLine, typedLines);
  } else if (input.chat.kind === "joined") {
    const { guestLinkOpen: open, memberTyped, answersGuestLine, carriedAnswersGuest } = input.chat;
    guestLinkOpen = open;
    memberBegan = !input.webhook && input.chat.memberBegan;
    answersGuest = Boolean(carriedAnswersGuest || answersGuestLine);
    forGuests = joinedGuestsRead(open, answersGuest, memberTyped);
  } else {
    answersGuest = Boolean(input.chat.carriedAnswersGuest);
    forGuests = Boolean(input.chat.carriedForGuests || answersGuest);
  }

  const guestTurn = answersGuest || (forGuests && guestLinkOpen && !memberBegan);
  let scope: ToolScope;
  if (input.webhook) {
    if (guestTurn) scope = { role: "webhookGuest", room: input.threadId };
    else scope = { role: input.inGroup ? "webhook" : "webhookTask" };
  } else if (guestTurn) {
    scope = { role: "guest", room: input.threadId, ...(answersGuest && { answersGuest: true }) };
  } else if (input.readOnly) {
    scope = { role: "readOnly" };
  } else if (input.guestStarted || input.peer?.scope === "guest" || input.peer?.scope === "closed") {
    const room = input.peer?.sourceThreadId ?? input.threadId;
    scope = { role: input.sharedBot(room, input.botId) ? "shared" : "member", room };
  } else {
    scope = { role: "owner" };
  }

  if (input.privateHelper) scope = { ...scope, privateHelper: true };

  return {
    guestLinkOpen,
    guestLine,
    answersGuest,
    forGuests,
    scope,
    guestRoster: guestTurn ? input.roomBots(input.threadId) : undefined,
  };
}
