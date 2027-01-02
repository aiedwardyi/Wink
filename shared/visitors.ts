// What a guest's page and the door of a group say to each other. Both sides import only this.
// In the code they are visitors, because the rooms code calls a teammate's PC a guest; on the screen they are guests.
// A visitor is somebody outside the team who opened a group's link in a browser: they read what was
// written since the link was made, and write words, links and files. Nothing they do starts a bot.

/** The page. The long link is `https://<host><VISITOR_PAGE>#<link id>.<secret>`: a browser never sends what follows the #. */
export const VISITOR_PAGE = "/guest";
export const friendHelloId = (roomId: string) => `friend-${roomId}`;
/** Every request of the page. A member's key opens nothing here, a guest's key nothing else. */
export const VISITOR_DOOR = "/room/v1/guest/";
export const VISITOR_LINK_RE = /^([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})$/;
/** Behind the # of the page when the site handed over: `<name>.<code>` of the short link. */
export const VISITOR_SHORT_RE = /^([a-z0-9-]{3,32})\.([2-9a-hjkmnp-z]{8})$/;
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
/** Two minutes from a phone: about 120 MB in full HD, 350 MB in 4K. */
export const VISITOR_MEDIA_BYTES = 500 * 1024 * 1024;
export const VISITOR_FILES_MAX = 10;
export const VISITOR_PICTURES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** Video and sound as the first bytes of a file tell it. */
const VISITOR_MEDIA = ["video/mp4", "video/quicktime", "video/x-m4v", "video/webm", "audio/mp4", "audio/mpeg", "audio/wav"] as const;
/** What a guest may send. Members' files of any kind reach a guest as a download. */
export const VISITOR_SENDS = [...VISITOR_PICTURES, "application/pdf", ...VISITOR_MEDIA] as const;
export const isMedia = ({ type }: { type: string }): boolean => /^(video|audio)\//.test(type);
export const visitorFileMax = (type: string): number => (isMedia({ type }) ? VISITOR_MEDIA_BYTES : VISITOR_FILE_BYTES);
export const VISITOR_PAGE_LINES = 50;

export interface VisitorAuthor {
  kind: "host" | "person" | "visitor" | "bot";
  id: string;
  name: string;
}

/** A guest's mark on a line. It stands beside the members' reactions, never among them: those reach the bots. */
export interface VisitorMark { emoji: string; id: string; name: string }

/** A mark as a guest's page shows it, the team's and the guests' alike. */
export interface VisitorReaction { emoji: string; by: VisitorAuthor }

export interface VisitorFile {
  id: string;
  name: string;
  type: string;
  bytes: number;
  deleted?: true;
}

export const visitorPageFile = (file: { type: string; name: string; deleted?: boolean }) => !file.deleted && file.type === "text/plain" && /\.html?$/i.test(file.name);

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

export interface VisitorLineMarks { id: string; marks: VisitorReaction[] }

/** A bot's plan as it stands. Steps with the same words are one step of the group. */
export interface VisitorPlan {
  botId: string;
  goal?: string;
  goalAt?: number;
  updatedAt: number;
  steps: { step: string; status: "pending" | "active" | "done" | "skipped"; doneAt?: number }[];
}

export interface RoomJoin {
  personId: string;
  name: string;
  at: number;
  /** Null at the start of this reader's history. Older joins have only a time. */
  afterId?: string | null;
}

export function joinsAfter(joins: readonly RoomJoin[]) {
  const groups = new Map<string | null, RoomJoin[]>();
  for (const join of joins) {
    if (join.afterId === undefined) continue;
    const group = groups.get(join.afterId);
    if (group) group.push(join);
    else groups.set(join.afterId, [join]);
  }
  return groups;
}

export type VisitorMediaKind = "photos" | "files";
export interface VisitorMediaRow { seq: number; at: number; files: VisitorFile[] }
export interface VisitorMedia { rows: VisitorMediaRow[]; more: boolean }

export interface VisitorPreview { line: string; href: string; id: string; at?: number; preparing?: boolean }

export function visitorSite(href: string): string | null {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3})(?::\d{1,5})?(?:[/?#]|$)/i.test(href)) return null;
  try {
    const site = new URL(href);
    return site.port === "0" ? null : site.href;
  } catch { return null; }
}

export interface VisitorState {
  group: string;
  host: string;
  me: { id: string; name: string };
  joins?: RoomJoin[];
  people: { id: string; name: string; photo?: string }[];
  bots: { id: string; name: string; color: string; mascotStyle?: string; photo?: string }[];
  /** Bots that write an answer now. Never what they do. */
  working: string[];
  /** Only plans saved since the guest's link was made; missing while there is none. */
  plans?: VisitorPlan[];
  media?: true;
  previews?: VisitorPreview[];
}

/** One `data:` line of the stream each. */
export type VisitorFrame =
  /** First on every stream. `reset`: drop the lines the page holds. `more`: older lines wait at `lines?before=`. */
  | { kind: "open"; state: VisitorState; lines: VisitorLine[]; more: boolean; reset: boolean; pictures?: Record<number, VisitorFile[]> }
  | { kind: "line"; line: VisitorLine }
  | { kind: "state"; state: VisitorState }
  | { kind: "deleted"; files: string[] }
  /** Every mark on these lines. `reset`: a line it does not name has none. Only to a page that asks: the first ones stop at a frame they do not know. */
  | { kind: "marks"; reset?: true; lines: VisitorLineMarks[] }
  /** The last one. The page forgets its key. */
  | { kind: "ended"; why: VisitorEnd };

export type VisitorEnd = "link" | "removed" | "left";

/*
  POST join   { id, secret, name, joinId? }              > VisitorJoined | 410 link-ended | 409 name-taken | 400 bad-name | 429 busy
              The same joinId again (16 to 80 of A-Z a-z 0-9 _ -) is the same guest with a new key: an answer can get lost, and the page asks again.
  POST look   { id, secret }                             > VisitorLook   | 410 link-ended | 429 busy
              Both take { link: "<name>.<code>" } of a short link in place of id and secret. Wrong codes are counted (server/rooms/link-tries.ts).
  All below: Authorization: Bearer <key>                 | 401 ended (the page forgets its key)
  GET  stream?after=<seq>&marks=<seq of its first line>  > text/event-stream of VisitorFrame, a comment line every 15 s
  GET  lines?before=<seq>                                > { lines, more, marks }
  GET  media?kind=photos|files&before=<seq>              > VisitorMedia, newest first
  GET  thumb/<id>                                        > the picture's small square
  POST send   { sendId, text, replyToId?, fileIds? }     > { line } | 400 | 404 no such line | 429 busy
  POST react  { lineId, emoji, on }                      > { ok } | 404 no such line | 429 busy
  POST files?name=<name>   body: the bytes               > { file } | 413 too-big | 415 type | 429 busy
  GET  files/<id>                                        > the bytes, pictures only
  POST files/<id>/open                                   > { url }: a download address good for two minutes (Android asks for it twice), no key in it
  POST files/<id>/play                                   > { url }: the same for six hours, for the browser's player
  POST files/<id>/page                                   > { url }: the file in the guest's sandbox
  GET  page/<token>/                                     > the page while this guest may read it
  GET  photo/<person or bot id>/<version>                > image
  POST leave                                             > { ok: true }
  Every error is { error: VisitorError }.
*/
export type VisitorError = "link-ended" | "name-taken" | "bad-name" | "busy" | "ended" | "bad request" | "not found" | "too-big" | "type";
export interface VisitorLook { group: string; host: string }
export interface VisitorJoined extends VisitorLook { key: string; me: { id: string; name: string } }

/** `remove` puts one guest out; only the owner may, from any of their PCs. `keep`: somebody copied the link. `leave`: the start page's press that made it was left behind. */
export type GuestLinkAction = "read" | "make" | "keep" | "leave" | "end" | "remove";

export interface VisitorLinkView {
  on: boolean;
  url?: string;
  /** The same link by its short address, while the relay leads there. Not `short`: 1.0.360 refuses the whole answer when that has no #. */
  shortUrl?: string;
  /** What a new link would be called; missing while there are no short ones. */
  name?: string;
  /** False once a guest was removed: those inside stay, a new link is needed for others. */
  open?: boolean;
  madeAt?: number;
  guests: { id: string; name: string; joinedAt: number; lastAt?: number; here: boolean }[];
}

/** On the group itself and in the state every member's PC gets, while people outside the team can read along. `since`: the first line they see. */
export interface VisitorsHere { since: number; here: number }
