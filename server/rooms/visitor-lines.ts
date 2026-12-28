// What a guest wrote stands in the log alone. Whoever reads a group's lines gets who and when; the words open with
// `visitorLine` on the host's PC and `joinedVisitorLine` on a teammate's, and visitor-lines.test.ts holds who may ask.
import { isVisitor } from "../../shared/visitors.ts";
import type { RoomAuthor } from "./db.ts";

type Line = { seq: number; id: string; at: number; author: RoomAuthor };

const hidden = ({ seq, id, at, author }: Line) => ({ seq, id, at, author: { kind: author.kind, id: author.id, name: "Guest" }, text: "", typed: "" });

/** A line as every reader gets it. */
export const readable = <L extends Line>(line: L) => (isVisitor(line.author) ? hidden(line) : line);

/** A pinned guest's line: its words would ride in every state, also to PCs that hand them to their bots. */
export const PINNED_GUEST = "A guest wrote this line.";
export const VISITOR_STAND_IN = "A guest wrote here. Update Wink to read it.";

/** `isVisitor` and `fromMember` (shared/room-routing.ts), asked in a query. */
export const sqlVisitor = (kind: string, id: string): string => `(${kind} = 'person' AND substr(${id}, 1, 8) = 'visitor-')`;
export const sqlMember = (kind: string, id: string): string => `(${kind} != 'bot' AND NOT ${sqlVisitor(kind, id)})`;
