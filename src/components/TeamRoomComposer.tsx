import { useReplyDraft } from "@/lib/drafts";
import { useReplyFocus } from "@/lib/reply-focus";
import { useBackLayer } from "@/lib/use-back-layer";
import { ChatPeekPart, useChatPreview } from "@/lib/chat-preview";
import type { RoomAway } from "@/lib/group-jobs";
import type { Message } from "@/state/store-types";

import { CallWidgetSlot } from "./CallSlots";
import { Composer, type ComposerRoom, type RoomBotStatus, type RoomPerson } from "./Composer";
import type { useCallControls } from "./CallControls";
import type { OwnerAskPin } from "./OwnerAsk";

export function useTeamRoomReply(base: string, draftId: string, messages: Message[]) {
  const preview = useChatPreview();
  const reply = useReplyDraft(base, draftId, messages);
  const selectReply = useReplyFocus(reply.selectReply);
  useBackLayer(!preview && Boolean(reply.replyTo), reply.clearReply);
  return { ...reply, selectReply };
}

export function TeamRoomComposer({ name, guests, base, draftId, oldDraftId, people, bots, replyTo, onClearReply, onConsumeReply, onRestoreReply, offline, outbox, status, onStop, chain, readOnly, onSend, call, mentionRef, questionRef, away, ownerAsks, heldSlot }: {
  name: string; guests?: boolean; base: string; draftId: string; oldDraftId?: string; people?: readonly RoomPerson[]; bots?: readonly RoomPerson[]; replyTo: Message | null; onClearReply: () => void; offline?: boolean; outbox?: ComposerRoom["outbox"]; readOnly?: ComposerRoom["readOnly"];
  onConsumeReply: () => void; onRestoreReply: (message: Message, threadId: string) => void;
  status?: readonly RoomBotStatus[]; onStop?: () => void; chain?: number; onSend?: () => void;
  call?: ReturnType<typeof useCallControls>;
  mentionRef?: { current: ((peer: { id: string; name: string }) => void) | null };
  questionRef?: { current: ((id: string) => void) | null };
  away?: RoomAway;
  ownerAsks?: readonly OwnerAskPin[];
  heldSlot?: HTMLElement | null;
}) {
  const preview = useChatPreview();
  return (
    <ChatPeekPart part="composer">
      {call?.bar}
      {!preview && <CallWidgetSlot className="px-3 pb-2 md:hidden" />}
      <Composer room={{ name, guests, base, draftId, oldDraftId, people, bots, offline, outbox, status, onStop, chain, readOnly }} focusBlocked={preview} replyTo={replyTo} onSend={onSend} onClearReply={onClearReply} onConsumeReply={onConsumeReply} onRestoreReply={onRestoreReply} mentionRef={mentionRef} questionRef={questionRef} away={away} ownerAsks={ownerAsks} heldSlot={heldSlot} {...call?.composer} />
    </ChatPeekPart>
  );
}

/** Stands where the composer would, when this side can't send. */
export function TeamRoomStatus({ text }: { text: string }) {
  return (
    <div className="px-5 pb-3">
      <div role="status" className="rounded-3xl bg-raised px-4 py-3 text-center text-[13px] text-ink-secondary">
        {text}
      </div>
    </div>
  );
}
