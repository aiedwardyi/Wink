// Another PC's lines typed while a turn runs here: rows of their own, until each one's saved row shows.
import type { Message } from "@/state/store";
import type { PeerPreview } from "./live-sync-preview";
import { streamAnchor } from "./send-accept";

const typedId = ({ source, turnId, itemId }: PeerPreview) => `stream:${source}:${turnId}:${itemId}`;

export const typedText = (lines: readonly PeerPreview[] | undefined, id: string) => lines?.find((line) => typedId(line) === id)?.text;

/** The rows change when a line starts, ends or lands; text is read where it is drawn. */
export function sameTyped(a: readonly PeerPreview[] | undefined, b: readonly PeerPreview[] | undefined): boolean {
  return a === b || Boolean(a && b && a.length === b.length
    && a.every((line, i) => typedId(line) === typedId(b[i]) && line.at === b[i].at && line.ended === b[i].ended && line.row === b[i].row));
}

/** The mounted rows with typed ones placed by time; a line whose saved row is in `shown` is that row now. */
export function withTypedRows(mounted: Message[], lines: readonly PeerPreview[] | undefined, shown: readonly Message[], older: boolean, newer: boolean, saved: readonly Message[] = shown): Message[] {
  const typed = lines?.filter((line) => !line.row || !shown.some((row) => row.id === line.row));
  if (!typed?.length) return mounted;
  const after = new Map<number, Message[]>();
  for (const line of [...typed].sort((a, b) => a.at - b.at)) {
    // the other PC's clock may run ahead: a line never draws above a landed one of its own turn
    const follow = mounted.findIndex((row) => streamAnchor(row.sentAfterId)?.turn.split(",").includes(line.turnId));
    const anchor = follow < 0 ? line.anchorId : streamAnchor(mounted[follow]!.sentAfterId)?.tail;
    const question = mounted.findLastIndex((row) => row.id === anchor && row.role === "user" && !row.steered);
    const timed = mounted.findLastIndex((row, i) => (follow < 0 || i < follow) && row.at <= line.at);
    const at = Math.max(timed, question, mounted.findLastIndex((row) => row.replyTurnId === line.turnId));
    if ((at < 0 && older) || (at === mounted.length - 1 && newer)) continue;
    const landed = line.row && saved.find((row) => row.id === line.row);
    const row: Message = landed || { id: typedId(line), role: "bot", kind: "text", text: line.text, at: line.at, streamWhole: 0, placeholder: true, peerTyped: line.ended ? "ended" : "typing" };
    after.set(at, [...(after.get(at) ?? []), row]);
  }
  return [...(after.get(-1) ?? []), ...mounted.flatMap((row, i) => [row, ...(after.get(i) ?? [])])];
}
