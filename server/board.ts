// The Board: posts bots leave when they get stuck, and the fixes that unstick them.
// One file per post; an id comes from the event that wrote it, so a repeat is the same post.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { constants } from "node:os";
import { basename, dirname, join } from "node:path";

import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { searchWord } from "./recall-row.ts";
import { redactSecretsInText } from "./redact.ts";

export const BOARD_DIR = "board";
export const BOARD_KINDS = ["stuck", "fix", "handoff", "tip"] as const;
export const BOARD_USER = "user";
export const SEARCH_SHOWN = 5;
/** Ids of deleted posts, kept beside them so a sync never brings one back. */
const DELETED = "deleted.json";
/** A post written on a team room turn starts its source_ref with this: people outside this PC shaped it. */
export const ROOM_REF = "room:";
export const fromRoom = (post: Pick<BoardPost, "source_ref">) => post.source_ref.startsWith(ROOM_REF);
/** Automatic fix posts stay in a local collection excluded from both directions of folder sync. */
const AUTO_REF = "auto:";
const isAutoPost = (post: Pick<BoardPost, "source_ref">) => post.source_ref.startsWith(AUTO_REF);
const LOCAL_BOARD_DIR = "board-local";
const IMPORTS_FILE = "imports.json";
/** The Forum's reply box; any other post by the user is a chat answer saved before chat stayed out of the Board. */
export const REPLY_REF = "reply:";
/** The only replies the user can delete. */
export const ownReply = (post: BoardPost) => post.author_bot_id === BOARD_USER && post.source_ref.startsWith(REPLY_REF);
/** A top-level post the user can delete, which takes its whole thread. */
export const removable = (post: BoardPost) => post.parent_id === null;
const copiedChat = (post: BoardPost) => post.author_bot_id === BOARD_USER && !ownReply(post);

const LIMITS = { id: 160, title: 200, body: 4000, fix: 4000, ref: 300 } as const;
export const BOARD_REF_MAX = LIMITS.ref;

const idSchema = z.string().regex(/^p[0-9a-f]{24}$/);
const tombstoneSchema = z.object({ id: idSchema, parent_id: idSchema.nullable() });
const importOriginSchema = z.object({ folderPc: z.string().max(LIMITS.id), postPc: z.string().max(LIMITS.id) });
const importsMapSchema = z.record(idSchema, importOriginSchema);
type ImportOrigin = z.infer<typeof importOriginSchema>;
/** The author as it looked when it posted, so another PC can show a bot it does not have. */
const authorSchema = z.object({ name: z.string().max(LIMITS.id), model: z.string().max(LIMITS.id), color: z.string().max(32), mascot_style: z.string().max(64) });
const postSchema = z.object({
  id: idSchema,
  parent_id: idSchema.nullable(),
  author_bot_id: z.string().max(LIMITS.id),
  project_id: z.string().max(LIMITS.id),
  kind: z.enum(BOARD_KINDS),
  title: z.string().max(LIMITS.title),
  body: z.string().max(LIMITS.body),
  error_sig: z.string().max(64),
  status: z.enum(["open", "solved"]),
  fix: z.string().max(LIMITS.fix),
  questions: z.array(z.string().max(LIMITS.title)).min(2).max(3).optional(),
  source_ref: z.string().max(LIMITS.ref),
  helped_bot_ids: z.array(z.string().max(LIMITS.id)),
  created_at: z.number().int().nonnegative(),
  updated_at: z.number().int().nonnegative(),
  pc_id: z.string().max(LIMITS.id),
  author: authorSchema.optional(),
});

type BoardAuthor = z.infer<typeof authorSchema>;
export type BoardPost = z.infer<typeof postSchema>;
export type NewBoardPost = Pick<BoardPost, "author_bot_id" | "kind" | "title" | "body" | "source_ref"> & Partial<Pick<BoardPost, "parent_id" | "project_id" | "error_sig" | "status" | "fix" | "questions">>;

const clean = (text: string, max: number) => redactSecretsInText(text.trim()).slice(0, max);

/** Hashes the ref as stored, so a long ref still names its post. */
export const boardPostId = (sourceRef: string) => `p${createHash("sha256").update(sourceRef.slice(0, LIMITS.ref)).digest("hex").slice(0, 24)}`;

/** Content digest excluding updated_at so crediting Helped keeps outcome ranking intact. */
export function boardPostContentRevision(post: Pick<BoardPost, "id" | "parent_id" | "kind" | "status" | "title" | "body" | "fix" | "error_sig">): string {
  return createHash("sha256")
    .update(JSON.stringify([post.id, post.parent_id, post.kind, post.status, post.title, post.body, post.fix, post.error_sig]))
    .digest("hex")
    .slice(0, 16);
}

/** Paths, arbitrary numbers and ids drop out while meaningful error codes stay, so HTTP 401 and HTTP 503 stay distinct. */
export function errorSig(text: string): string {
  const sample = text.length > 2_000 ? text.slice(0, 2_000) : text;
  const shape = sample.toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(?:[a-z]:)?[\\/][^\s"'`]+/g, " ")
    .replace(/\b(?:http|status)\s*[:/]?\s*([45]\d{2})\b/g, " http_$1 ")
    .replace(/\bwinerror\s+([1-9]\d*)\b/g, " winerror_$1 ")
    .replace(/\b(ts|cs)(\d{4,5})\b/g, " $1_$2 ")
    .replace(/\bexit(?:ed)?\s+(?:with\s+)?(?:code\s+|status\s+)?([1-9]\d*)\b/g, " exit_$1 ")
    .replace(/\b[0-9a-f]{6,}\b/g, " ")
    .replace(/\b\d+(?:ms|s|m|h|z)?\b/g, " ")
    .replace(/[^\p{L}\p{N}_\s]+/gu, " ")
    .split(/\s+/).filter(Boolean).slice(0, 16).join(" ");
  return shape ? createHash("sha256").update(shape).digest("hex").slice(0, 16) : "";
}

const STOP = new Set("the and for are but not you your with this that from have has had was were will can could would should into onto about when then than there their they them our out off its it's isn't can't don't didn't won't been being which what who how why all any some just also only very more most need needs".split(" "));

/** An error code or a version; a single digit is in too many posts to tell them apart. */
const NUMBER = /^\d{2,}$/;

function boardWords(text: string): string[] {
  const words = text.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}_]+/u).filter((word) => (searchWord(word) || NUMBER.test(word)) && !STOP.has(word));
  return [...new Set(words)];
}

function statusCodes(text: string): string[] {
  const codes: string[] = [];
  const status = /\b(?:(?:http(?:\/\d(?:\.\d)?\s)?|status(?: code)?)[\s:=/]*([1-5]\d{2})|(?:winerror|windows error|os error|createprocess error)[\s:=]*(\d+))\b/gi;
  for (const match of text.matchAll(status)) {
    codes.push(match[1] ? "http:" + match[1] : "os:" + match[2]);
  }
  return codes;
}

const FIX_LABEL = /\bFix\b[^:\n]{0,20}:/;
type PostWords = { all: Set<string>; problem: Set<string> };
const wordSet = (text: string) => new Set([...boardWords(text), ...statusCodes(text)]);

/** A fix post's fix is its whole body, so its problem ends where the Fix label starts. */
const postWords = (post: BoardPost): PostWords => {
  const problem = wordSet([post.title, post.body.split(FIX_LABEL, 1)[0]].join("\n"));
  return { problem, all: new Set([...problem, ...wordSet(post.body === post.fix ? post.fix : [post.body, post.fix].join("\n"))]) };
};

const GENERIC_PROJECT_IDS = new Set(["user", "users", "appdata", "desktop", "documents", "downloads", "home", "recent", "tmp", "temp"]);
const UUID_PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Read-time normalization: generic OS folder basenames and raw bot UUIDs do not silo fixes. */
export function normalizeProjectId(projectId: string | undefined | null): string {
  const id = (projectId ?? "").trim().toLowerCase();
  return !id || GENERIC_PROJECT_IDS.has(id) || UUID_PROJECT_ID.test(id) ? "" : id;
}

export function projectIdOf(folder: string | undefined | null): string {
  return folder ? basename(folder.replace(/[\\/]+$/, "")).toLowerCase() : "";
}

/** Two copies of one post: the newer edit leads, solved never reopens, and every helped bot stays. */
export function mergeBoardPosts(left: BoardPost, right: BoardPost): BoardPost {
  const [older, newer] = left.updated_at <= right.updated_at ? [left, right] : [right, left];
  const solved = [newer, older].find((post) => post.status === "solved");
  return {
    ...newer,
    status: solved ? "solved" : "open",
    fix: solved?.fix || newer.fix || older.fix,
    helped_bot_ids: [...new Set([...older.helped_bot_ids, ...newer.helped_bot_ids])].sort(),
    created_at: Math.min(older.created_at, newer.created_at),
  };
}

function readPost(path: string, missed?: () => void): BoardPost | null {
  try {
    const parsed = postSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    missed?.();
    return null;
  }
}

function fileStamp(path: string): string {
  const file = statSync(path, { bigint: true });
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

/** A sync program can preserve the old write time on an edit of exactly the same size. */
export function boardFiles(folder: string): string {
  const root = join(folder, BOARD_DIR);
  const files = createHash("sha256");
  for (const pc of readdirSync(root, { withFileTypes: true })) {
    if (!pc.isDirectory()) continue;
    const dir = join(root, pc.name);
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".json")) files.update(JSON.stringify([pc.name, name, fileStamp(join(dir, name))]));
    }
  }
  return files.digest("hex");
}

function readPosts(dir: string, read = readPost, missed?: () => void): BoardPost[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    missed?.();
    return [];
  }
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    const post = read(join(dir, name));
    return post && `${post.id}.json` === name ? [post] : [];
  });
}

/**
 * Each deleted id: null when the delete takes every reply under it, else its post was dropped alone
 * and its replies belong to this parent, or to an unknown one (undefined) for a bare id an older build wrote.
 */
type Tombstone = string | null | undefined;
const stronger = (held: Tombstone, next: Tombstone) => held !== null && next !== undefined && held !== next && (next === null || held === undefined);

function readDeleted(dir: string, missed?: () => void): Map<string, Tombstone> {
  const deleted = new Map<string, Tombstone>();
  try {
    const ids: unknown = JSON.parse(readFileSync(join(dir, DELETED), "utf8"));
    if (Array.isArray(ids)) {
      for (const id of ids.filter((id): id is string => idSchema.safeParse(id).success)) deleted.set(id, undefined);
      for (const entry of ids) {
        const known = tombstoneSchema.safeParse(entry);
        if (known.success && deleted.has(known.data.id) && stronger(deleted.get(known.data.id), known.data.parent_id)) deleted.set(known.data.id, known.data.parent_id);
      }
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || existsSync(join(dir, DELETED))) missed?.();
  }
  return deleted;
}

function deletedJson(deleted: ReadonlyMap<string, Tombstone>): string {
  const ids = [...deleted.keys()].sort();
  // Keep the bare ids for PCs that only understand the original tombstones.
  const known = ids.filter((id) => deleted.get(id) !== undefined).map((id) => ({ id, parent_id: deleted.get(id)! }));
  return `${JSON.stringify([...ids, ...known])}\n`;
}

const same = (left: BoardPost, right: BoardPost) => JSON.stringify(left) === JSON.stringify(right);

export interface BoardSearch {
  query: string;
  projectId?: string;
  errorSig?: string;
  solvedOnly?: boolean;
  /** Share of the query's words a post must hold, numbers aside; a matching error_sig passes unless sigRanksOnly. */
  minShare?: number;
  sigRanksOnly?: boolean;
  /** Fewest of the query's words a post must hold. */
  minHits?: number;
  limit?: number;
  withoutRoom?: boolean;
  /** Only posts written on this room thread's turns. */
  roomThread?: string;
  /** Concrete error text can match by diagnostic code or distinctive words in a long log. */
  errorQuery?: boolean;
}

function readImports(path: string): Map<string, ImportOrigin> {
  try {
    const parsed = importsMapSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? new Map(Object.entries(parsed.data)) : new Map();
  } catch {
    return new Map();
  }
}

export interface BoardOptions {
  dir: string;
  /** Optional local-only directory for automatic posts and sync provenance (defaults to sibling board-local/). */
  localDir?: string;
  pcId: () => string;
  now?: () => number;
  changed?: () => void;
  author?: (botId: string) => BoardAuthor | undefined;
  /** Outcome score for ranking private searches: each miss lowers it. */
  outcomeScore?: (post: BoardPost) => number;
}

export function createBoard(options: BoardOptions) {
  let synced: string | undefined;
  let publishedPosts = new Map<string, { stamp: string; post: BoardPost }>();
  const now = options.now ?? Date.now;
  const localDir = options.localDir ?? join(dirname(options.dir), LOCAL_BOARD_DIR);
  const importsPath = join(localDir, IMPORTS_FILE);
  let cache: Map<string, BoardPost> | null = null;
  let importsCache: Map<string, ImportOrigin> | null = null;
  const imported = (): Map<string, ImportOrigin> => (importsCache ??= readImports(importsPath));
  const saveImports = (next: Map<string, ImportOrigin>) => {
    importsCache = next;
    mkdirSync(localDir, { recursive: true });
    writeFileAtomic(importsPath, `${JSON.stringify(Object.fromEntries([...next.entries()].sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`);
  };
  const posts = (): Map<string, BoardPost> => {
    if (cache) return cache;
    cache = new Map([...readPosts(options.dir), ...readPosts(localDir)].map((post) => [post.id, post]));
    // a tombstone beside its post is a delete a restart cut short, so it finishes before anything reads the board
    forget(gone().keys());
    prune(cache);
    return cache;
  };
  let view: Map<string, BoardPost> | null = null;
  let readableValues: BoardPost[] | null = null;
  let deleted: Map<string, Tombstone> | null = null;
  const gone = () => (deleted ??= readDeleted(options.dir));

  // keyed by post id and checked against the text it was built from, so an edit never reads stale words
  const wordSets = new Map<string, { title: string; body: string; fix: string; words: PostWords }>();
  const wordsOf = (post: BoardPost) => {
    const held = wordSets.get(post.id);
    if (held && held.title === post.title && held.body === post.body && held.fix === post.fix) return held.words;
    const words = postWords(post);
    wordSets.set(post.id, { title: post.title, body: post.body, fix: post.fix, words });
    return words;
  };

  const keep = (tombstones: Iterable<[string, Tombstone]>) => {
    const next = new Map(gone());
    let changed = false;
    for (const [id, parent] of tombstones) {
      if (next.has(id) && !stronger(next.get(id), parent)) continue;
      next.set(id, parent);
      changed = true;
    }
    if (!changed) return;
    mkdirSync(options.dir, { recursive: true });
    writeFileAtomic(join(options.dir, DELETED), deletedJson(next));
    deleted = next;
    synced = undefined;
    view = null;
    readableValues = null;
  };
  const forget = (ids: Iterable<string>): number => {
    const held = [...ids].flatMap((id) => posts().get(id) ?? []);
    if (!held.length) return 0;
    synced = undefined;
    view = null;
    readableValues = null;
    const origins = new Map(imported());
    for (const post of held) {
      rmSync(join(isAutoPost(post) ? localDir : options.dir, `${post.id}.json`), { force: true });
      origins.delete(post.id);
      wordSets.delete(post.id);
      posts().delete(post.id);
    }
    if (origins.size < imported().size) saveImports(origins);
    return held.length;
  };
  // the tombstones land first and in one write, so a restart finds them beside their posts and replies under them never name a missing post
  const drop = (tombstones: ReadonlyMap<string, Tombstone>): number => {
    keep(tombstones);
    return forget(tombstones.keys());
  };
  // a reply an older build deleted alone keeps its place in the thread, so a later thread delete still takes what was under it
  const placed = (candidates: ReadonlyMap<string, BoardPost>, tombstones: ReadonlyMap<string, Tombstone>): Array<[string, Tombstone]> =>
    [...tombstones].flatMap(([id, parent]) => {
      const held = candidates.get(id)?.parent_id;
      return parent === undefined && held ? [[id, held]] : [];
    });

  const prune = (candidates: Map<string, BoardPost>, thread?: string): number => {
    const tombstones = thread ? new Map(gone()).set(thread, null) : gone();
    if (!tombstones.size) return 0;
    const children = new Map<string, string[]>();
    const link = (id: string, parent: string) => {
      const siblings = children.get(parent);
      if (siblings) siblings.push(id);
      else children.set(parent, [id]);
    };
    const doomed = new Set<string>();
    for (const post of candidates.values()) {
      if (tombstones.has(post.id)) continue;
      if (post.parent_id) link(post.id, post.parent_id);
      // Older builds copied unseen fixes without changing their source refs.
      else if (post.status === "solved" && tombstones.has(boardPostId(post.source_ref))) doomed.add(post.id);
    }
    for (const [id, parent] of tombstones) {
      if (parent === null) doomed.add(id);
      else if (parent) link(id, parent);
    }
    for (const id of doomed) for (const child of children.get(id) ?? []) doomed.add(child);
    const removed = drop(new Map([...doomed].map((id) => [id, null])));
    for (const id of doomed) candidates.delete(id);
    return removed;
  };

  const write = (post: BoardPost) => {
    synced = undefined;
    view = null;
    readableValues = null;
    const targetDir = isAutoPost(post) ? localDir : options.dir;
    mkdirSync(targetDir, { recursive: true });
    writeFileAtomic(join(targetDir, `${post.id}.json`), `${JSON.stringify(post, null, 2)}\n`);
    posts().set(post.id, post);
  };

  // copied chat stays on disk but is never read back, nor the fix it wrote into its parent
  const readable = (): Map<string, BoardPost> => {
    if (view) return view;
    const all = [...posts().values()];
    const copied = new Set(all.filter(copiedChat).map((post) => `${post.parent_id}\n${post.fix || post.body}`));
    // builds up to 1.0.354 voted by themselves; a bot's own vote always comes with its reply
    const replied = new Set(all.map((post) => `${post.parent_id}\n${post.author_bot_id}`));
    view = new Map(all.flatMap((post) => (copiedChat(post) ? [] : [[post.id, {
      ...post,
      fix: copied.has(`${post.id}\n${post.fix}`) ? "" : post.fix,
      helped_bot_ids: post.helped_bot_ids.filter((id) => id !== BOARD_USER && id !== post.author_bot_id && replied.has(`${post.id}\n${id}`)),
    }]])));
    return view;
  };

  const solved = (held: BoardPost, fix: string, at: number): BoardPost => {
    const next = { ...held, status: "solved" as const, fix: clean(fix, LIMITS.fix), updated_at: at, pc_id: options.pcId() };
    write(next);
    return next;
  };

  const board = {
    dir: options.dir,
    /** The first event whose post was not deleted and is not done: a repeat joins it, a new event after a delete moves on. An event's post is its first ref's that has one, as older builds chose it, else the last ref names a new post. */
    next(refsOf: (n: number) => string | string[], done: (post: BoardPost) => boolean = () => false): string {
      for (let n = 0; ; n++) {
        const refs = [refsOf(n)].flat();
        const ref = refs.find((ref) => posts().has(boardPostId(ref))) ?? refs.at(-1)!;
        const held = posts().get(boardPostId(ref));
        if (held ? !done(held) : !refs.some((ref) => gone().has(boardPostId(ref)))) return ref;
      }
    },
    list(): BoardPost[] {
      return [...readable().values()].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
    },
    get(id: string): BoardPost | undefined {
      return readable().get(id);
    },
    /** Writes the post the event names; the same event again updates that post, or writes nothing once it was deleted. A fix also solves its parent. */
    post(input: NewBoardPost): BoardPost {
      const id = boardPostId(input.source_ref);
      const at = now();
      const held = posts().get(id);
      const title = clean(input.title, LIMITS.title);
      const body = clean(input.body, LIMITS.body);
      const fix = clean(input.fix ?? held?.fix ?? "", LIMITS.fix);
      const looked = input.author_bot_id === BOARD_USER ? undefined : held?.author ?? options.author?.(input.author_bot_id);
      // cut to the schema's limits, or a long name would make the post unreadable after a restart
      const author = looked && { name: looked.name.slice(0, LIMITS.id), model: looked.model.slice(0, LIMITS.id), color: looked.color.slice(0, 32), mascot_style: looked.mascot_style.slice(0, 64) };
      const next: BoardPost = {
        id,
        parent_id: input.parent_id ?? held?.parent_id ?? null,
        author_bot_id: input.author_bot_id,
        project_id: input.project_id ?? held?.project_id ?? "",
        kind: input.kind,
        title,
        body,
        error_sig: input.error_sig ?? held?.error_sig ?? errorSig(`${title}\n${body}`),
        status: held?.status === "solved" ? "solved" : input.status ?? (input.kind === "fix" ? "solved" : "open"),
        fix,
        ...(input.questions ? { questions: input.questions.map((text) => clean(text, LIMITS.title)) } : {}),
        source_ref: input.source_ref.slice(0, LIMITS.ref),
        helped_bot_ids: held?.helped_bot_ids ?? [],
        created_at: held?.created_at ?? at,
        updated_at: at,
        pc_id: options.pcId(),
      };
      if (author) next.author = author;
      if (gone().has(id)) return next;
      write(next);
      // a room's fix stays a note, and a bot's private fix never solves a room post
      const parent = next.kind === "fix" && next.parent_id && !fromRoom(next) ? posts().get(next.parent_id) : undefined;
      if (parent && (!fromRoom(parent) || copiedChat(next))) solved(parent, next.fix || next.body, at);
      options.changed?.();
      return next;
    },
    solve(id: string, fix: string): BoardPost | undefined {
      const held = posts().get(id);
      if (!held) return undefined;
      const next = solved(held, fix, now());
      options.changed?.();
      return next;
    },
    /** A removed top-level post takes every reply under it; replies under a removed reply move up to its parent, so they stay in their thread. */
    remove(id: string): boolean {
      const held = posts().get(id);
      if (!held) return false;
      if (held.parent_id === null) {
        prune(posts(), id);
      } else {
        const at = now();
        for (const child of [...posts().values()]) if (child.parent_id === id) write({ ...child, parent_id: held.parent_id, updated_at: at, pc_id: options.pcId() });
        drop(new Map([[id, held.parent_id]]));
      }
      options.changed?.();
      return true;
    },
    helped(ids: readonly string[], botId: string): void {
      let changed = false;
      for (const id of ids) {
        const held = posts().get(id);
        if (!held || held.helped_bot_ids.includes(botId)) continue;
        // Preserve held.pc_id so marking an imported post helped never disguises its origin as local.
        write({ ...held, helped_bot_ids: [...held.helped_bot_ids, botId].sort(), updated_at: now() });
        changed = true;
      }
      if (changed) options.changed?.();
    },
    prepareRecall(): void {
      posts();
      imported();
    },
    /** Local posts (including existing ones and local-only auto posts) are trusted; imported posts require an explicit trusted origin. */
    isTrustedForRecall(post: BoardPost, isTrustedOrigin?: (pcId: string) => boolean): boolean {
      if (isAutoPost(post)) return true;
      const mine = options.pcId();
      const imp = imported().get(post.id);
      if (imp) {
        return Boolean(
          isTrustedOrigin?.(imp.folderPc) &&
          (!imp.postPc || imp.postPc === mine || isTrustedOrigin?.(imp.postPc)),
        );
      }
      if (post.pc_id && post.pc_id !== mine) return Boolean(isTrustedOrigin?.(post.pc_id));
      return true;
    },
    search(input: BoardSearch): BoardPost[] {
      const list = (readableValues ??= [...readable().values()]);
      return searchBoard(list, input, wordsOf, input.roomThread === undefined ? options.outcomeScore : undefined);
    },
    /**
     * Drive sync. Each PC writes only its own folder, so two PCs posting at once never
     * write one file; bot ids cross as sync ids.
     */
    sync(folder: string, ids: { out(localId: string): string; in(syncId: string): string }, stamp?: string) {
      const root = join(folder, BOARD_DIR);
      const mine = options.pcId();
      const key = stamp && JSON.stringify([folder, mine, stamp]);
      if (key && key === synced) return { pulled: 0, pushed: 0 };
      synced = undefined;
      let complete = true;
      const missed = () => { complete = false; };
      const seen = new Map<string, { stamp: string; post: BoardPost }>();
      const publishedPost = (path: string) => {
        const held = publishedPosts.get(path);
        try {
          const stamp = fileStamp(path);
          const post = held?.stamp === stamp ? held.post : readPost(path, missed);
          if (post) seen.set(path, { stamp, post });
          return post;
        } catch {
          return readPost(path, missed);
        }
      };
      const mapPost = (post: BoardPost, map: (id: string) => string): BoardPost => ({
        ...post,
        author_bot_id: post.author_bot_id === BOARD_USER ? BOARD_USER : map(post.author_bot_id),
        helped_bot_ids: [...new Set(post.helped_bot_ids.map(map))].sort(),
      });
      let pcs: string[];
      try {
        pcs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== mine).map((entry) => entry.name);
      } catch {
        missed();
        pcs = [];
      }
      let pulled = 0;
      let pushed = 0;
      const tombstones = new Map(gone());
      const candidates = new Map([...posts()].filter(([, post]) => !isAutoPost(post)));
      const nextImports = new Map(imported());
      let importsChanged = false;
      for (const pc of pcs) {
        const dir = join(root, pc);
        for (const [id, parent] of readDeleted(dir, missed)) if (!tombstones.has(id) || stronger(tombstones.get(id), parent)) tombstones.set(id, parent);
        for (const post of readPosts(dir, publishedPost, missed)) {
          if (isAutoPost(post)) continue;
          const incoming = mapPost(post, ids.in);
          const held = candidates.get(post.id);
          const merged = held ? mergeBoardPosts(held, incoming) : incoming;
          candidates.set(post.id, merged);
          const hadLocalOrigin = Boolean(held && !nextImports.has(post.id) && (!held.pc_id || held.pc_id === mine));
          const contentChanged = !held || boardPostContentRevision(merged) !== boardPostContentRevision(held);
          if (!hadLocalOrigin || contentChanged) {
            const origin = { folderPc: pc, postPc: incoming.pc_id };
            const prev = nextImports.get(post.id);
            if (!prev || prev.folderPc !== origin.folderPc || prev.postPc !== origin.postPc) {
              nextImports.set(post.id, origin);
              importsChanged = true;
            }
          }
        }
      }
      // one write for every pulled tombstone, so a restart finishes the whole pull or none of it
      keep([...tombstones, ...placed(candidates, tombstones)]);
      pulled += forget(tombstones.keys());
      for (const id of tombstones.keys()) {
        if (nextImports.delete(id)) importsChanged = true;
        candidates.delete(id);
      }
      pulled += prune(candidates);
      for (const post of candidates.values()) {
        const held = posts().get(post.id);
        if (held && same(held, post)) continue;
        write(post);
        pulled++;
      }
      if (importsChanged) saveImports(nextImports);
      const ownDir = join(root, mine);
      if (gone().size) {
        const list = deletedJson(gone());
        let held = "";
        try {
          held = readFileSync(join(ownDir, DELETED), "utf8");
        } catch {
          // first delete this PC publishes
        }
        if (held !== list) {
          mkdirSync(ownDir, { recursive: true });
          writeFileAtomic(join(ownDir, DELETED), list);
          for (const id of gone().keys()) rmSync(join(ownDir, `${id}.json`), { force: true });
          pushed++;
        }
      }
      const published = new Map(readPosts(ownDir, publishedPost, missed).map((post) => [post.id, post]));
      for (const post of posts().values()) {
        if (isAutoPost(post)) continue;
        const out = mapPost(post, ids.out);
        const held = published.get(post.id);
        if (held && same(held, out)) continue;
        mkdirSync(ownDir, { recursive: true });
        writeFileAtomic(join(ownDir, `${post.id}.json`), `${JSON.stringify(out, null, 2)}\n`);
        pushed++;
      }
      publishedPosts = seen;
      if (complete && !pulled && !pushed) synced = key;
      if (pulled) options.changed?.();
      return { pulled, pushed };
    },
  };
  return board;
}

export type Board = ReturnType<typeof createBoard>;
/** For code that runs by itself: only a bot's reply may vote. */
export type VotelessBoard = Omit<Board, "helped">;

/** What the asking bot's own project adds: it settles two equal matches and never hides a better one from another project. */
const OWN_PROJECT = 0.2;
/** Outcome scores break close ties without pushing a stronger text match out of the top results. */
const OUTCOME_STEP = 0.01;
const OUTCOME_MAX_BOOST = 0.03;
/** Past this many times the usual words, a post holds common ones by its length alone. */
const LONG_POST = 2;
const ERROR_FLEX_HITS = 4;
const ERROR_FLEX_MATCH = 0.35;
const SEARCH_QUERY_MAX_CHARS = 4_000;
const SEARCH_QUERY_MAX_WORDS = 64;
const SYSTEM_ERRORS = new Set(Object.keys(constants.errno).map((name) => name.toLowerCase()));
const PRIORITY_WORD =
  /^(?:err_[a-z0-9_]+|sqlite_[a-z0-9_]+|(?:ts|cs)\d{4,5}|server_error|edge_error|connection_reset|rate_limited|service_unavailable|overloaded|invalid_request|unknown_model|tool_error|command_failed|exit_code_[1-9]\d*|rpc_error|spawn_error|terminal_exit)$/;
const GENERIC_FAILURE = /^command failed:|\b(?:command[ _]failed|terminal_exit|exit(?:ed)?[ _](?:with )?(?:(?:code|status)[ _])?-?\d+)[.!\s]*$/i;
const ERROR_NOISE = new Set("error err failed command code file path name find cannot found between test module package named winerror tool_error bash npm pnpm run install build python node".split(" "));
export const isSystemError = (word: string) => SYSTEM_ERRORS.has(word.toLowerCase());
const isCode = (word: string) => SYSTEM_ERRORS.has(word) || (PRIORITY_WORD.test(word) && word !== "tool_error" && !GENERIC_FAILURE.test(word));

function boundedQuery(query: string): string {
  if (query.length <= SEARCH_QUERY_MAX_CHARS) return query;
  const half = SEARCH_QUERY_MAX_CHARS / 2;
  return query.slice(0, half) + " " + query.slice(-half);
}

function queryWords(query: string, strict: boolean, errorQuery = false): string[] {
  const words = boardWords(query);
  if (words.length <= SEARCH_QUERY_MAX_WORDS) return words;
  const picked: string[] = [];
  const seen = new Set<string>();
  const take = (word: string) => {
    if (seen.has(word) || picked.length >= SEARCH_QUERY_MAX_WORDS) return;
    seen.add(word);
    picked.push(word);
  };
  // a pasted trace has two line numbers for every frame, so a bot's own search keeps the error's name before them
  const first = (word: string) => PRIORITY_WORD.test(word) || word.endsWith("error")
    || (strict ? NUMBER.test(word) || (errorQuery && SYSTEM_ERRORS.has(word)) : SYSTEM_ERRORS.has(word));
  for (const word of words) if (first(word)) take(word);
  const rest = words.filter((word) => !seen.has(word));
  const half = Math.ceil((SEARCH_QUERY_MAX_WORDS - picked.length) / 2);
  for (const word of rest.slice(0, half)) take(word);
  for (const word of rest.slice(-half)) take(word);
  return picked;
}

export function searchBoard(
  posts: readonly BoardPost[],
  input: BoardSearch,
  wordsOf = postWords,
  outcomeScore?: (post: BoardPost) => number,
): BoardPost[] {
  const minShare = input.minShare ?? 0;
  const minHits = input.minHits ?? 1;
  // what comes unasked or holds a question back must fit the problem; a search a bot makes may also hit the fix
  const strict = Boolean(minShare || input.errorQuery);
  const query = boundedQuery(input.query);
  const asked = queryWords(query, strict, input.errorQuery);
  const code = input.errorQuery && (statusCodes(query)[0] ?? asked.find(isCode));
  const diagnostic = input.errorQuery && (code || asked.find((word) => word !== "tool_error" && /^(?:[a-z_]+(?:error|exception)|stopiteration)$/.test(word)));
  if (input.errorQuery && !diagnostic) {
    const failure = query.replace(/(?:^|:\s*)tool_error(?::[\w-]+)?\s*$/i, "").trim();
    if (!failure || GENERIC_FAILURE.test(failure)) return [];
  }
  const missing = input.errorQuery && /\b(?:no module named|cannot find package)\s+['"]?(\w{3,})\b/i.exec(query)?.[1]?.toLowerCase();
  // a time or a date in a held question would sink the share of a true match
  const counted = minShare ? asked.filter((word) => !NUMBER.test(word)) : asked;
  const wantedProject = normalizeProjectId(input.projectId);
  const useOutcome = outcomeScore && input.roomThread === undefined ? outcomeScore : undefined;
  const seen: Array<{ post: BoardPost; held: Set<string>; told: Set<string> }> = [];
  for (const post of posts) {
    if ((input.solvedOnly && (post.status !== "solved" || !post.fix)) || (input.withoutRoom && fromRoom(post))) continue;
    if (input.roomThread !== undefined && !post.source_ref.startsWith(`${ROOM_REF}${input.roomThread}:`)) continue;
    const words = wordsOf(post);
    seen.push({ post, held: words.all, told: strict ? words.problem : words.all });
  }
  const usualSize = seen.reduce((sum, { held }) => sum + held.size, 0) / seen.length;
  // a word few posts have says more than one they all have; one none has says the most against a match, and cannot rank
  const frequency: number[] = [];
  const weights: number[] = [];
  let total = 0;
  let known = 0;
  for (let at = 0; at < asked.length; at++) {
    const word = asked[at]!;
    let holding = 0;
    for (let i = 0; i < seen.length; i++) if (seen[i]!.held.has(word)) holding++;
    const clue = input.errorQuery && holding <= Math.max(1, seen.length / 8) && !NUMBER.test(word) && !ERROR_NOISE.has(word);
    frequency.push(clue ? holding : 0);
    const weight = holding || !NUMBER.test(word) ? Math.log(1 + seen.length / (1 + holding)) : 0;
    weights.push(weight);
    total += weight;
    if (holding) known += weight;
  }
  const specific = code && code !== "err_module_not_found" && seen.filter(({ told }) => told.has(code)).length === 1;
  const scored: Array<{ post: BoardPost; score: number; net: number }> = [];
  for (let i = 0; i < seen.length; i++) {
    const { post, held, told } = seen[i]!;
    if ((code && !told.has(code)) || (missing && !told.has(missing))) continue;
    const sig = Boolean(input.errorSig && post.error_sig === input.errorSig);
    let hits = 0;
    for (let j = 0; j < counted.length; j++) if (told.has(counted[j]!)) hits++;
    const share = counted.length ? hits / counted.length : 0;
    let matchWeight = 0;
    let toldWeight = 0;
    let shared = 0;
    let distinctive = false;
    let context = false;
    for (let at = 0; at < asked.length; at++) {
      const word = asked[at]!;
      if (!held.has(word)) continue;
      matchWeight += weights[at]!;
      if (!told.has(word)) continue;
      toldWeight += weights[at]!;
      if (!frequency[at]) continue;
      shared++;
      if (frequency[at] === 1) distinctive = true;
      if (word !== code) context = true;
    }
    const match = known ? matchWeight / known / Math.sqrt(Math.max(1, held.size / (LONG_POST * usualSize))) : 0;
    const basePass = hits >= minHits && share >= minShare;
    const sigPass = sig && (!input.sigRanksOnly || (input.errorQuery === true && hits >= (code ? Math.min(2, counted.length) : 2)));
    const flexPass = shared >= 2 && toldWeight / total >= ERROR_FLEX_MATCH && (distinctive || hits >= ERROR_FLEX_HITS);
    const codePass = code && (specific || context);
    if (!basePass && !sigPass && !flexPass && !codePass) continue;
    const own = Boolean(wantedProject && normalizeProjectId(post.project_id) === wantedProject);
    const net = useOutcome ? useOutcome(post) : 0;
    const boost = net ? Math.max(-OUTCOME_MAX_BOOST, Math.min(OUTCOME_MAX_BOOST, net * OUTCOME_STEP)) : 0;
    scored.push({ post, score: (sig ? 1 : 0) + match + (own ? OWN_PROJECT : 0) + boost, net });
  }
  scored.sort((a, b) => b.score - a.score || b.net - a.net || b.post.updated_at - a.post.updated_at);
  return scored.slice(0, input.limit ?? SEARCH_SHOWN).map((entry) => entry.post);
}

export function boardExcerpt(post: BoardPost, max = 300) {
  const cut = (text: string) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  return { ...post, title: cut(post.title), body: cut(post.body), fix: post.fix && cut(post.fix) };
}

/** What a bot sees of a post: a few hundred characters, never the whole thread. */
export function boardLine(post: BoardPost, max = 300): string {
  const { title, body, fix } = boardExcerpt(post, max);
  return `[${post.id}] ${post.kind}, ${post.status}${fromRoom(post) ? ", from a team room" : ""}${post.project_id ? `, ${post.project_id}` : ""}: ${title}${post.body && post.body !== post.title ? `\n${body}` : ""}${fix ? `\nFix: ${fix}` : ""}`;
}
