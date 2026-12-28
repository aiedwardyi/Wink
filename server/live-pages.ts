// A page a bot runs on its PC (http://localhost:5173), opened on the owner's other PCs and phones. The PC that wrote the link serves the page
// through a gate at a private address of its own; the PC a tap came to only asks that one.
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { localPage } from "../shared/local-page.ts";
import { webhookWork } from "../shared/open-question.ts";
import { fromTeammate } from "../shared/room-routing.ts";
import { linkUrls, sendJson, type LinkAsker } from "./linked-files.ts";
import { openPageGate, type PageGate, type PageViewer } from "./page-gate.ts";
import { pageProgram, type PageProgram } from "./page-program.ts";
import { servePage, tailnet, type PageRoute } from "./page-serve.ts";
import type { Message } from "./store.ts";

/** How often the program of an open page is looked at: nothing tells when another program ends. */
const PROGRAM_LOOK_MS = 2_000;

/** What a tap hears: at once where the page is, then its address or why there is none. `here`: open the link as it stands. */
const saidSchema = z.union([z.object({ url: z.string() }), z.object({ why: z.enum(["app", "pc", "net"]) })]);
type Said = z.infer<typeof saidSchema> | { here: true };
const tapSchema = z.object({ row: z.string().min(1), href: z.string().min(1) });
/** The device a tap over the relay came from, which may not be in the Tailscale network. */
type Far = "phone" | "pc" | "";

export const LOCAL_PAGE_ROUTE = /^\/api\/threads\/((?:joined%3A)?[\w-]+)\/local-page$/;
const JOINED = "joined%3A";

export interface LivePagesHost {
  /** Whether the owner's other PCs have this chat too. */
  synced(threadId: string): boolean;
  /** A line of the owner's own chat. */
  line(threadId: string, row: string): Message | undefined;
  /** The PC that wrote a line, when another one did. */
  writer(threadId: string, row: string): string | null;
  room?(roomId: string, row: string, from?: string): { line: Message; writer: string | null } | undefined;
  name(deviceId: string | null): string | undefined;
  owner(): string | null | undefined;
  signedIn(phone: string): boolean;
  /** Asks a connected PC of the owner, also to end what it opened once this PC is signed out. */
  asker(deviceId: string): ((target: string) => Promise<string | false | null>) | null;
}

interface Way { gate: PageGate; route: PageRoute; program: PageProgram }
/** A device, "app" or a phone's id, that this PC opened pages for on another one. `taps`: on their way there. `told`: that one was told it ended. */
interface Asked { deviceId: string; by: string; still(): boolean; ask: ReturnType<LivePagesHost["asker"]>; taps: number; told?: boolean }

const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

export function createLivePages(host: LivePagesHost) {
  const ways = new Map<string, Way>();
  const asked = new Map<string, Asked>();
  /** The last tap on a page, and what a PC heard still stands: the next one waits for it. */
  const last = new Map<string, Promise<unknown>>();
  let look: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  /** Whether the line still links the page, read again only when its words change. */
  const linking = (threadId: string, row: string, href: string, from?: string) => {
    const wanted = localPage(href) && URL.parse(href)?.href;
    const room = threadId.startsWith(JOINED) ? threadId.slice(JOINED.length) : null;
    let read: string | undefined;
    return () => {
      if (!wanted) return;
      const shared = room ? host.room?.(room, row, from) : undefined;
      const line = room ? shared?.line : host.line(threadId, row);
      const text = line?.role === "bot" && line.kind === "text" && !fromTeammate(line.author) && !webhookWork(line) ? line.text : undefined;
      if (text !== undefined && text !== read && linkUrls(text, true).some((url) => URL.parse(url)?.href === wanted)) read = text;
      if (text !== undefined && text === read) return shared ?? { writer: host.writer(threadId, row) };
    };
  };

  function drop(key: string, way: Way): void {
    if (ways.get(key) === way) ways.delete(key);
    way.gate.close();
    way.route.close();
    // The page's next way wants the same port.
    last.set(key, Promise.all([last.get(key), way.route.ended]));
    if (!ways.size) clearInterval(look);
  }

  async function wayTo(key: string, target: NonNullable<ReturnType<typeof localPage>>, program: PageProgram): Promise<Way> {
    const old = ways.get(key);
    if (old && program.pid !== null && old.program.pid === program.pid && old.program.address === program.address && await old.route.holds()) return old;
    if (old) {
      drop(key, old);
      await old.route.ended;
    }
    const gate = await openPageGate({ ...target, address: program.address }, () => drop(key, way));
    const route = await servePage(gate.port, key).catch((error) => { gate.close(); throw error; });
    const way: Way = { gate, route, program };
    if (closed) {
      drop(key, way);
      throw new Error("closing");
    }
    gate.at(route);
    ways.set(key, way);
    void route.ended.then(() => drop(key, way));
    clearInterval(look);
    look = setInterval(() => { for (const [at, { program: { pid } }] of ways) if (pid && !running(pid)) drop(at, ways.get(at)!); }, PROGRAM_LOOK_MS).unref();
    return way;
  }

  async function open(viewer: PageViewer, href: string, far: Far): Promise<Said> {
    const target = localPage(href)!;
    const program = await pageProgram(target).catch(() => undefined);
    if (!program) return { why: program === null ? "app" : "pc" };
    if (far) {
      const net = await tailnet();
      if (!(far === "phone" ? net?.phoneJoined : net?.pcs.length)) return { why: "net" };
    }
    // One at a time: two taps on a page share its address.
    const key = `${target.host}:${target.port}`;
    const next = Promise.resolve(last.get(key)).then(() => wayTo(key, target, program));
    last.set(key, next.catch(() => {}));
    const way = await next.catch(() => null);
    return way ? { url: way.gate.ticket(viewer, target.path) } : { why: "net" };
  }

  const begin = (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    res.flushHeaders();
  };

  /** Tells that PC a device ended, by the names of those that still stand: it ends the rest and says whom it has left. Unanswered, it goes out again at its next sign of life. */
  function tell(deviceId: string): void {
    const mine = [...asked].filter(([, one]) => one.deviceId === deviceId);
    for (const [, one] of mine) Object.assign(one, { told: !one.still(), ask: host.asker(deviceId) ?? one.ask });
    const ended = mine.find(([, one]) => one.told)?.[1];
    if (!ended) return;
    const keep = mine.flatMap(([, one]) => one.told ? [] : one.by);
    const answered = ended.ask?.(`/api/threads/all/local-page?keep=${keep.join(".")}`).then((text) => {
      const left = text ? text.split(".") : text === false ? keep : [];
      // A tap that left or came back since then made its entry anew.
      if (text !== null) for (const [key, one] of mine) if (asked.get(key) === one && !one.taps && !left.includes(one.by)) asked.delete(key);
    });
    last.set(deviceId, Promise.resolve(last.get(deviceId)).then(() => answered));
  }

  async function elsewhere(deviceId: string, still: () => boolean, query: Record<string, string>, path: string): Promise<Said> {
    const key = `${deviceId} ${query.by}`;
    const list = (tap: 1 | -1, old = asked.get(key)) => asked.set(key, { deviceId, by: query.by!, still, ask: host.asker(deviceId) ?? old?.ask ?? null, taps: (old?.taps ?? 0) + tap });
    // Before it leaves, so nothing that PC hears meanwhile ends what it opens.
    list(1);
    await last.get(deviceId);
    const ask = host.asker(deviceId);
    const text = ask && await ask(`${path}?${new URLSearchParams(query)}`);
    list(-1);
    if (text !== null) tell(deviceId);
    // A PC from before this, or one that has no such link: the tap does what it always did.
    if (text === false) return { here: true };
    let said: z.infer<typeof saidSchema> | undefined;
    try { said = saidSchema.parse(JSON.parse(text || "")); } catch { /* cut off, so that PC went away */ }
    return said ?? { why: "pc" };
  }

  function recheck(): void {
    for (const [key, way] of ways) {
      for (const viewer of way.gate.viewers()) if (!viewer.still()) way.gate.end(viewer);
      if (!way.gate.viewers().length) drop(key, way);
    }
    for (const one of asked.values()) if (!one.told && !one.still()) tell(one.deviceId);
  }

  async function answer(res: ServerResponse, threadId: string, query: URLSearchParams, still: () => boolean, from: string): Promise<void> {
    const keep = query.get("keep")?.split(".").filter(Boolean);
    if (keep) {
      for (const { gate } of ways.values()) for (const viewer of gate.viewers()) if (viewer.from === from && !keep.includes(viewer.by!)) gate.end(viewer);
      recheck();
      begin(res);
      return void res.end([...new Set([...ways.values()].flatMap(({ gate }) => gate.viewers()).flatMap((viewer) => viewer.from === from ? viewer.by! : []))].join("."));
    }
    const [row = "", href = "", far] = ["row", "href", "far"].map((name) => query.get(name) ?? "");
    const linked = linking(threadId, row, href, from);
    if ((!threadId.startsWith(JOINED) && !host.synced(threadId)) || linked()?.writer !== null) return sendJson(res, 404, { error: "not found" });
    // The head goes first: a slow page is no silent PC.
    begin(res);
    res.end(JSON.stringify(await open({ from, by: query.get("by") ?? "", still: () => still() && Boolean(linked()) }, href, far === "phone" || far === "pc" ? far : "")));
  }

  return {
    /** A tapped link, from this PC's own window or a phone signed in to it. */
    async tap(res: ServerResponse, path: string, threadId: string, body: unknown, who: LinkAsker, far: Far): Promise<void> {
      const tapped = tapSchema.safeParse(body).data;
      const linked = tapped && (who.from === "app" || who.from === "phone") && linking(threadId, tapped.row, tapped.href);
      if (!linked) return sendJson(res, 404, { error: "not found" });
      const source = linked();
      if (!source) return sendJson(res, 404, { error: "not found" });
      const { writer } = source;
      const pc = host.name(writer);
      const say = (said: Said | { pc: string }) => void res.write(`${JSON.stringify(said)}\n`);
      begin(res);
      if (!pc || (!writer && who.from === "app")) say({ here: true });
      else {
        say({ pc });
        const owner = host.owner();
        const still = () => host.owner() === owner && (who.from !== "phone" || host.signedIn(who.id));
        say(await (writer ? elsewhere(writer, still, { ...tapped, far, by: who.from === "phone" ? who.id : "app" }, path) : open({ still: () => still() && Boolean(linked()) }, tapped.href, far)));
      }
      res.end();
    },
    /** Another PC of the owner asks for a tap there, or ends what that opened; false when it asks for something else. */
    answer(req: IncomingMessage, res: ServerResponse, still: () => boolean, from: string): boolean {
      const { pathname, searchParams } = new URL(req.url ?? "/", "http://127.0.0.1");
      const threadId = LOCAL_PAGE_ROUTE.exec(pathname)?.[1];
      if (threadId) void answer(res, threadId, searchParams, still, from);
      return threadId !== undefined;
    },
    /** Names what this PC still stands for there, so that one ends the rest: what it opened before it started anew, or could not end while they were apart. */
    connected(deviceId: string): void {
      // Never stands, so it goes out until it is answered.
      asked.set(deviceId, { deviceId, by: "", still: () => false, ask: host.asker(deviceId), taps: 0 });
      tell(deviceId);
    },
    heard: tell,
    /** Sign-in, devices or lines changed: whoever may no longer look is out. */
    recheck,
    close(): void {
      closed = true;
      for (const [key, way] of ways) drop(key, way);
    },
  };
}
