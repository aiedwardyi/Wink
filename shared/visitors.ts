// What a guest's page and the door of a group say to each other. Both sides import only this.
// In the code they are visitors, because the rooms code calls a teammate's PC a guest; on the screen they are guests.
// A visitor is somebody outside the team who opened a group's link in a browser: they read what was
// written since the link was made, and write words, links and files. Nothing they do starts a bot.

/** The page. The link is `https://<host><VISITOR_PAGE>#<link id>.<secret>`: a browser never sends what follows the #. */
export const VISITOR_PAGE = "/guest";
/** Every request of the page. A member's key opens nothing here, a guest's key nothing else. */
export const VISITOR_DOOR = "/room/v1/guest/";
export const VISITOR_LINK_RE = /^([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})$/;
export const VISITOR_KEY_RE = /^wgk_[A-Za-z0-9_-]{43}$/;

/** In the log a guest is a person with an id of this kind, so an older PC still shows the line. */
export const isVisitorId = (id: string) => id.startsWith("visitor-");
export const isVisitor = (author: { kind: string; id: string } | undefined): boolean => author?.kind === "person" && isVisitorId(author.id);
/** What the log writes behind a guest's name: an older PC tells them apart by it. */
export const VISITOR_MARK = " (guest)";
/** The name alone, for the app that shows a tag beside it. */
export const visitorName = (author: { kind: string; id: string; name: string }): string =>
  isVisitor(author) && author.name.endsWith(VISITOR_MARK) ? author.name.slice(0, -VISITOR_MARK.length) : author.name;

export const VISITOR_NAME_MAX = 40;
export const VISITOR_TEXT_MAX = 8_000;
export const VISITOR_FILE_BYTES = 25 * 1024 * 1024;
export const VISITOR_FILES_MAX = 10;
export const VISITOR_PICTURES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** What a guest may send. Members' files of any kind reach a guest as a download. */
export const VISITOR_SENDS = [...VISITOR_PICTURES, "application/pdf"] as const;
export const VISITOR_PAGE_LINES = 50;

export interface VisitorAuthor {
  kind: "host" | "person" | "visitor" | "bot";
  id: string;
  name: string;
}

export interface VisitorFile {
  id: string;
  name: string;
  type: string;
  bytes: number;
  deleted?: true;
}

/** One line as a guest reads it. Built field by field: a new field of the log never shows by itself. */
export interface VisitorLine {
  /** The host's order. */
  seq: number;
  id: string;
  at: number;
  author: VisitorAuthor;
  text: string;
  /** The line's own, then the pictures a bot's words show. When one of those lands or goes, the line comes again and takes the place of the first. */
  files?: VisitorFile[];
  /** Only when the quoted line is one the guest can read. */
  quote?: { id: string; name: string; text: string };
}

export interface VisitorState {
  group: string;
  host: string;
  me: { id: string; name: string };
  people: { id: string; name: string; photo?: string }[];
  bots: { id: string; name: string; color: string; mascotStyle?: string; photo?: string }[];
  /** Bots that write an answer now. Never what they do. */
  working: string[];
}

/** One `data:` line of the stream each. */
export type VisitorFrame =
  /** First on every stream. `reset`: drop the lines the page holds. `more`: older lines wait at `lines?before=`. */
  | { kind: "open"; state: VisitorState; lines: VisitorLine[]; more: boolean; reset: boolean }
  | { kind: "line"; line: VisitorLine }
  | { kind: "state"; state: VisitorState }
  | { kind: "deleted"; files: string[] }
  /** The last one. The page forgets its key. */
  | { kind: "ended"; why: VisitorEnd };

export type VisitorEnd = "link" | "removed" | "left";

/*
  POST join   { id, secret, name, joinId? }              > VisitorJoined | 410 link-ended | 409 name-taken | 400 bad-name | 429 busy
              The same joinId again (16 to 80 of A-Z a-z 0-9 _ -) is the same guest with a new key: an answer can get lost, and the page asks again.
  POST look   { id, secret }                             > VisitorLook   | 410 link-ended | 429 busy
  All below: Authorization: Bearer <key>                 | 401 ended (the page forgets its key)
  GET  stream?after=<seq>                                > text/event-stream of VisitorFrame, a comment line every 15 s
  GET  lines?before=<seq>                                > { lines, more }
  POST send   { sendId, text, replyToId?, fileIds? }     > { line } | 400 | 404 no such line | 429 busy
  POST files?name=<name>   body: the bytes               > { file } | 413 too-big | 415 type | 429 busy
  GET  files/<id>                                        > the bytes, pictures only
  POST files/<id>/open                                   > { url }: a download address good for two minutes (Android asks for it twice), no key in it
  GET  photo/<person or bot id>/<version>                > image
  POST leave                                             > { ok: true }
  Every error is { error: VisitorError }.
*/
export type VisitorError = "link-ended" | "name-taken" | "bad-name" | "busy" | "ended" | "bad request" | "not found" | "too-big" | "type";
export interface VisitorLook { group: string; host: string }
export interface VisitorJoined extends VisitorLook { key: string; me: { id: string; name: string } }

/** The team's side, for the host's own windows and never for a bot: GET, POST (make it) and DELETE (end it) `/api/rooms/<room id>/guest-link`, DELETE `/api/rooms/<room id>/guest-link/<guest id>` (that guest out, and the link takes nobody new). Each answers with this. */
export interface VisitorLinkView {
  on: boolean;
  url?: string;
  /** False once a guest was removed: those inside stay, a new link is needed for others. */
  open?: boolean;
  madeAt?: number;
  guests: { id: string; name: string; joinedAt: number; lastAt?: number; here: boolean }[];
}

/** On the group itself and in the state every member's PC gets, while people outside the team can read along. `since`: the first line they see. */
export interface VisitorsHere { since: number; here: number }
