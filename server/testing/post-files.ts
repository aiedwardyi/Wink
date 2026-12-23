import { postGroupFiles } from "../group-post-files.ts";
import type { GroupPostContext, PostTarget, RoomFixDeps } from "../room-fixes.ts";
import { joinedBotGroups } from "../rooms/joined.ts";

/** Runs group-post-files.ts itself: post_to_group takes text only for now. */
export function postFiles(deps: RoomFixDeps, botId: string, input: { group: string; text: string; files: string[] }, context?: GroupPostContext) {
  const group = deps.store.groups.find((row) => row.name === input.group && row.memberIds.includes(botId));
  const target: PostTarget = group ? { kind: "hosted", group } : { kind: "joined", room: joinedBotGroups(botId, deps.localBotId).find((row) => row.name === input.group)! };
  return postGroupFiles(deps, deps.store.bot(botId)!, target, input.text, input.files, context);
}
