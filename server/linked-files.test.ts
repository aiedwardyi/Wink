import { createServer, get, type IncomingMessage, type ServerResponse } from "node:http";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { fromMarkdown } from "mdast-util-from-markdown";
import { afterEach, describe, expect, it, vi } from "vitest";
import { linkedFileSrc } from "../src/lib/chat-media.ts";
import { linkedFetch } from "./testing/linked-fetch.ts";
import { setTestTime } from "./testing/test-time.ts";

import { DATA_DIR } from "./config.ts";
import { linkedFileGrant, ownChat, PC_HOLDER, serveLinkedFile, serveLinkedFolder, serveSharedPage, type LinkAsker, type LinkedMessage, type ServeLinkedFileOptions } from "./linked-files.ts";
import { siteTail } from "./page-site.ts";
import { requestCredentials } from "./phone-auth.ts";
import { closeJoinedDb, setMyRoomBotTurn } from "./rooms/joined.ts";
import {
  loadThreadSyncLedger,
  markThreadDirty,
  messageWriter,
  pullThread,
  saveThreadSyncLedger,
  uploadThread,
  type LocalThread,
  type ThreadSyncHost,
} from "./thread-sync.ts";

vi.mock("mdast-util-from-markdown", { spy: true });
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync), readFileSync: vi.fn(actual.readFileSync), realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn(actual.realpathSync.native) }) };
});

const APP: LinkAsker = { from: "app" };
const PHONE: LinkAsker = { from: "phone", id: "phone-1" };
const OLD_PHONE: LinkAsker = { from: "old-phone" };
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(prefix: string, parent = tmpdir()): string {
  const root = mkdtempSync(join(parent, prefix));
  roots.push(root);
  return root;
}

function isTcpAddress(address: string | AddressInfo | null): address is AddressInfo {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node's server address is a string for named pipes.
  return address !== null && typeof address !== "string";
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!isTcpAddress(address)) return reject(new Error("no port"));
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done, fail) => server.close((error) => (error ? fail(error) : done()))),
      });
    });
  });
}

it("parses a file link once until its message changes and checks the roots on every visit", async () => {
  const root = temp("linked-repeat-");
  const path = join(root, "chart.png");
  writeFileSync(path, "picture");
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: String(i), text: `chart ${i} [picture](chart.png)` }));
  let allowed = true;
  const server = await listen((req, res) => serveLinkedFile(req, res, {
    bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
    messages: () => messages, writerDeviceId: () => null, rootsFor: () => allowed ? [root] : [],
  }));
  const open = () => fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
  try {
    expect(await (await open()).text()).toBe("picture");
    vi.mocked(fromMarkdown).mockClear();
    allowed = false;
    expect((await open()).status).toBe(404);
    expect(fromMarkdown).not.toHaveBeenCalled();
    allowed = true;
    messages.splice(1);
    messages[0]!.text = "chart.png [picture](other.png)";
    expect((await open()).status).toBe(404);
    expect(fromMarkdown).toHaveBeenCalledTimes(1);
  } finally {
    await server.close();
  }
});

it("reads a missing writer list just once for all links in a request and sees the next sync", async () => {
  const root = temp("linked-writers-");
  const ledger = join(root, "thread-sync-rows", "t1.json");
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, text: "[result](chart.png)" }));
  const server = await listen((req, res) => serveLinkedFile(req, res, {
    bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
    messages: () => messages, writerDeviceId: messageWriter(root, "t1"), rootsFor: () => [root],
  }));
  const open = async () => (await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, "chart.png"))}`)).json();
  const reads = () => vi.mocked(readFileSync).mock.calls.filter(([path]) => path === ledger).length;
  try {
    vi.mocked(fromMarkdown).mockClear();
    expect(await open()).toEqual({ error: "not found" });
    expect(reads()).toBe(1);
    expect(fromMarkdown).toHaveBeenCalledTimes(1);
    mkdirSync(dirname(ledger));
    messages[1]!.text = "chart.png was here";
    writeFileSync(ledger, JSON.stringify({ seen: {}, stamps: {}, origins: { m1: "other", m29: "desk" } }));
    expect(await open()).toEqual({ error: "not found", deviceId: "desk" });
    expect(reads()).toBe(2);
    expect(fromMarkdown).toHaveBeenCalledTimes(3);
  } finally {
    await server.close();
  }
});

/** Serves a folder whose HTML files a bot linked, to a signed-in client. */
async function linkedSite(files: Record<string, string>) {
  const root = temp("linked-site-");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const links = Object.keys(files).filter((name) => name.endsWith(".html")).map((name) => `[page](${join(root, name)})`);
  const server = await listen((req, res) => serveLinkedFile(req, res, {
    bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
    messages: () => [{ id: "m1", text: links.join(" ") }],
    writerDeviceId: () => null, rootsFor: () => [root],
  }));
  const open = (name: string) => fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, name))}`);
  return { root, server, open };
}

/** One PC's thread-sync state in its own scratch data folder. */
function syncedPc(folder: string, deviceId: string) {
  const dataDir = temp(`linked-pc-${deviceId}-`);
  const threads = new Map<string, LocalThread>();
  const host: ThreadSyncHost = {
    folder,
    dataDir,
    deviceId,
    ledger: loadThreadSyncLedger(dataDir),
    saveLedger: () => saveThreadSyncLedger(dataDir, host.ledger),
    local: (threadId) => threads.get(threadId) ?? null,
    running: () => false,
    adopt: (_botId, file) => {
      threads.set(file.task.threadId, {
        title: file.task.title,
        createdAt: file.task.createdAt,
        messages: structuredClone(file.messages),
        activeLeafId: file.activeLeafId,
      });
    },
    remove: (_botId, threadId) => void threads.delete(threadId),
    now: () => 1_700_000_000_500,
  };
  return { host, dataDir, threads };
}

it("opens the duo game before a bot has typed, only for its own chat and only that file", async () => {
  const root = temp("duo-");
  const game = join(root, "star-hop.html");
  writeFileSync(game, "game");
  writeFileSync(join(root, "other.html"), "other page");
  let own = true;
  const server = await listen((req, res) => serveLinkedFile(req, res, {
    bearerOk: true, remoteKey: undefined, who: APP, threadId: "duo", deviceId: "desk",
    messages: () => [], writerDeviceId: () => null, rootsFor: () => [], own, duoGame: game,
  }));
  const open = (path: string) => fetch(server.url + "/api/threads/duo/linked-file?path=" + encodeURIComponent(path), { redirect: "manual" });
  try {
    expect((await open(game)).status).toBe(302);
    expect((await open(join(root, "other.html"))).status).toBe(404);
    own = false;
    expect((await open(game)).status).toBe(404);
  } finally {
    await server.close();
  }
});

it("opens a page its bot wrote or links in the reply it is writing, in the owner's own chat only", async () => {
  const root = temp("wrote-");
  const paths = ["app.html", "live.html", "other.html", "notes.md"].map((name) => join(root, name));
  for (const path of paths) writeFileSync(path, "page");
  let own = true;
  const server = await listen((req, res) => serveLinkedFile(req, res, {
    bearerOk: true, remoteKey: undefined, who: APP, threadId: "maker", deviceId: "desk",
    messages: () => [{ id: "m1", role: "bot", wrote: [paths[0]!] }, { id: "maker", role: "bot", text: `Drawing it. [Live](<${paths[1]}>) and other.html` }],
    writerDeviceId: () => null, rootsFor: () => [], own,
  }));
  const open = async (path: string) => (await fetch(server.url + "/api/threads/maker/linked-file?path=" + encodeURIComponent(path), { redirect: "manual" })).status;
  try {
    expect(await Promise.all(paths.map(open))).toEqual([302, 302, 404, 404]);
    own = false;
    expect(await Promise.all(paths.map(open))).toEqual([404, 404, 404, 404]);
  } finally {
    await server.close();
  }
});

describe("a file from another PC", () => {
  async function tapped(options: Partial<ServeLinkedFileOptions>, sends: string | undefined = undefined) {
    const root = temp("linked-elsewhere-");
    writeFileSync(join(root, "page.html"), "this PC's own page");
    const asked: string[] = [];
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "desk",
      messages: () => [{ id: "m1", text: "[page](page.html)" }],
      writerDeviceId: () => "studio", rootsFor: () => [root],
      elsewhere: async (deviceId, ask, redirect) => {
        asked.push(`${deviceId} ${ask.row} ${ask.link}`);
        const to = sends?.replace("PAGE", page).replace("GRANT", ask.grant);
        if (to !== undefined && !redirect(to)) return false;
        res.writeHead(to === undefined ? 200 : 302, to === undefined ? {} : { location: to });
        res.end("theirs");
        return true;
      },
      ...options,
    }));
    const page = `/api/threads/t1/linked-file/${encodeURIComponent(join(root, "page.html"))}`;
    const open = async (query = "&elsewhere=studio") => {
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, "page.html"))}${query}`, { redirect: "manual" });
      return { status: res.status, location: res.headers.get("location"), body: await res.text() };
    };
    return { asked, open, server };
  }

  it("stays with the PC the tap named, though this one has a file of that path", async () => {
    const { asked, open, server } = await tapped({});
    expect(await open()).toMatchObject({ status: 200, body: "theirs" });
    expect((await open("")).status).toBe(302);
    expect(asked).toEqual(["studio m1 page.html"]);
    await server.close();
  });

  it("names the PC of the tapped line when two PCs' bots linked the same path", async () => {
    const lines = ["m1", "m2"].map((id) => ({ id, role: "bot", text: "[report](report.txt)" }));
    const report = join(temp("linked-row-"), "report.txt");
    const at = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "desk", messages: () => lines,
      writerDeviceId: (id) => (id === "m1" ? "studio" : "laptop"), rootsFor: () => [dirname(report)],
    }));
    const named = async (row: string) => JSON.parse(await (await fetch(`${at.url}/api/threads/t1/linked-file?path=${encodeURIComponent(report)}${row}`)).text()).deviceId;
    expect([await named("&row=m2"), await named("&row=m1"), await named(""), await named("&row=gone")]).toEqual(["laptop", "studio", "studio", "studio"]);
    await at.close();
  });

  it("opens the tapped line's file, and a page's own parts, when two bots of one PC linked the same path", async () => {
    const lines = [["m1", "ann"], ["m2", "ben"], ["m3", "ben"]].map(([id, fromBotId]) => ({ id: id!, fromBotId, role: "bot", text: "[page](site.html)" }));
    const page = join(temp("linked-bots-"), "site.html");
    const asked: string[] = [];
    const at = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "desk", messages: () => lines,
      writerDeviceId: () => "studio", rootsFor: () => [dirname(page)],
      elsewhere: async (_deviceId, ask) => { asked.push(ask.row); res.end(ask.grant); return true; },
    }));
    const get = async (path: string) => (await fetch(`${at.url}/api/threads/t1/linked-file${path}`)).text();
    const of = `?path=${encodeURIComponent(page)}`;
    const named = async (row: string) => JSON.parse(await get(`${of}&row=${row}`));
    expect([await named("m1"), await named("m2"), await named("m3")]).toEqual([
      { error: "not found", deviceId: "studio" }, { error: "not found", deviceId: "studio", row: "m2" }, { error: "not found", deviceId: "studio", row: "m2" },
    ]);
    const key = await get(`${of}&row=m2&elsewhere=studio`);
    await get(`/${encodeURIComponent(page)}/${key}/app.js`);
    await get(`${of}&elsewhere=studio`);
    expect(asked).toEqual(["m2", "m2", "m1"]);
    await at.close();
  });

  it("asks for no phone, no PC the link does not name, and follows only the page's own address", async () => {
    const phone = await tapped({ who: PHONE });
    expect((await phone.open()).status).toBe(302);
    const other = await tapped({});
    expect((await other.open("&elsewhere=robin")).status).toBe(404);
    expect([...phone.asked, ...other.asked]).toEqual([]);
    await phone.server.close();
    await other.server.close();
    for (const to of ["https://evil.invalid/", "/api/bots", "PAGE/GRANT/../../../bots", "PAGE/GRANT/?wink-end=1"]) {
      const sent = await tapped({}, to);
      expect([to, (await sent.open()).status]).toEqual([to, 404]);
      await sent.server.close();
    }
    const own = await tapped({}, "PAGE/GRANT/");
    expect((await own.open()).status).toBe(302);
    await own.server.close();
  });

  async function listed(who: LinkAsker, pc = "studio") {
    const folder = join(temp("linked-there-"), "drawings");
    const asked: string[] = [];
    const server = await listen((req, res) => serveLinkedFolder(req, res, {
      bearerOk: true, remoteKey: undefined, who, threadId: "t1", deviceId: "desk",
      messages: () => [{ id: "m1", text: `[drawings](${folder})` }],
      writerDeviceId: () => "studio", rootsFor: () => [dirname(folder)],
      elsewhere: async (deviceId) => { asked.push(deviceId); res.end("their list"); return true; },
    }));
    const { status } = await fetch(`${server.url}/api/threads/t1/linked-folder?path=${encodeURIComponent(folder)}&elsewhere=${pc}`);
    await server.close();
    return { status, asked };
  }

  it("lists that PC's folder for a phone with its own sign-in", async () => {
    expect(await listed(PHONE)).toEqual({ status: 200, asked: ["studio"] });
  });

  it("lists it for no phone on the old shared key and no page", async () => {
    for (const who of [OLD_PHONE, { from: "page" }] as const) expect(await listed(who)).toEqual({ status: 404, asked: [] });
  });

  it("lists nothing for a phone from a PC the link does not name", async () => {
    expect(await listed(PHONE, "robin")).toEqual({ status: 404, asked: [] });
  });
});

describe("linked files", () => {
  it("leaves no file open for a viewer who is gone, nor for a request it cannot answer", async () => {
    const root = temp("linked-gone-");
    for (const name of ["picture.png", "page.html"]) writeFileSync(join(root, name), "bytes");
    const failed: string[] = [];
    const server = await listen((req, res) => {
      if (req.headers["x-gone"]) res.destroy();
      try {
        serveLinkedFile(req, res, {
          bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
          messages: () => [{ id: "m1", text: `[picture](${join(root, "picture.png")}) [page](${join(root, "page.html")})` }],
          writerDeviceId: () => null, rootsFor: () => [root],
        });
      } catch (error) {
        failed.push(String(error));
        res.destroy();
      }
    });
    // The system hands out the lowest free number, so files left open push it up.
    const next = () => { const fd = openSync(join(root, "picture.png"), "r"); closeSync(fd); return fd; };
    const address = (name: string) => `${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, name))}`;
    try {
      const page = (await fetch(address("page.html"))).url;
      const before = next();
      for (let i = 0; i < 20; i++) await expect(fetch(address("picture.png"), { headers: { "x-gone": "1" } })).rejects.toThrow();
      expect(failed).toEqual([]);
      for (let i = 0; i < 20; i++) await new Promise((done) => get(page, { headers: { host: "no host" } }).on("error", done).on("response", (res) => res.resume().on("end", done)));
      expect(next() - before).toBeLessThan(10);
    } finally {
      await server.close();
    }
  });

  it("rejects canonical hidden assets while serving normal and pnpm targets", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    const site = await linkedSite({ "index.html": "page", ".secrets.json": "private", "normal.json": "public", ".hidden/data.json": "private", "node_modules/.pnpm/pkg/index.js": "package" });
    try {
      const page = await site.open("index.html");
      expect(page.status).toBe(200);
      const canonical = realpathSync.native(site.root);
      for (const [target, status, body] of [[".secrets.json", 404, null], [".hidden/data.json", 404, null], ["normal.json", 200, "public"], ["node_modules/.pnpm/pkg/index.js", 200, "package"]] as const) {
        const alias = target.endsWith(".js") ? "public.js" : "public.json";
        vi.mocked(realpathSync.native).mockImplementation(((path, ...args) => path === join(canonical, alias) ? join(canonical, target) : Reflect.apply(actual.realpathSync.native, actual, [path, ...args])) as typeof realpathSync.native);
        const response = await fetch(new URL(alias, page.url));
        expect(response.status, target).toBe(status);
        if (body) expect(await response.text()).toBe(body);
      }
    } finally {
      vi.mocked(realpathSync.native).mockRestore();
      await site.server.close();
    }
  });
  it("judges a media-named file symlink by its resolved type without Windows link privileges", async () => {
    const root = temp("linked-real-type-", process.cwd());
    const folder = join(root, "bot");
    mkdirSync(folder);
    const alias = join(root, "alias.mp4");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", role: "bot", text: `[video](<${alias}>)` }],
      writerDeviceId: () => null, rootsFor: () => [folder],
    }));
    try {
      for (const ext of ["json", "exe", "png"]) {
        const target = join(root, `target.${ext}`);
        writeFileSync(target, "private");
        vi.mocked(realpathSync.native).mockReturnValueOnce(target);
        const response = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(alias)}`, { headers: { Range: "bytes=0-0" } });
        expect(response.status).toBe(ext === "png" ? 206 : 404);
        if (ext === "png") {
          expect(response.headers.get("content-type")).toBe("image/png");
          expect(await response.text()).toBe("p");
        } else expect(await response.json()).toEqual({ error: "not found", reason: "outside" });
      }
    } finally {
      await server.close();
    }
  });

  it.each(["other-PC", "phone"])("streams bot-linked Desktop media outside roots to %s", async (client) => {
    const user = join(temp("linked-anywhere-", process.cwd()), "Users", "alice");
    const desktop = join(user, "Desktop");
    const folder = join(user, "Projects", "car-advisor");
    mkdirSync(desktop, { recursive: true });
    mkdirSync(folder, { recursive: true });
    const types = [["mp4", "video/mp4"], ["png", "image/png"], ["mp3", "audio/mpeg"], ["pdf", "application/pdf"]];
    const messages = types.map(([ext]) => ({ id: ext!, role: "bot", text: `[demo](<${join(desktop, `demo.${ext}`)}>)` }));
    for (const [ext] of types) writeFileSync(join(desktop, `demo.${ext}`), "0123456789");
    const options = {
      bearerOk: false, remoteKey: client === "other-PC" ? "k" : undefined,
      phoneSession: client === "phone", who: client === "phone" ? PHONE : OLD_PHONE, threadId: "t1", deviceId: "home",
      messages: () => messages, writerDeviceId: () => null, rootsFor: () => [folder],
    };
    const server = await listen((req, res) => serveLinkedFile(req, res, options));
    try {
      for (const [ext, mime] of types) {
        const response = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(desktop, `demo.${ext}`))}`, {
          headers: { cookie: "orbit_remote=k", Range: "bytes=0-0" },
        });
        expect(response.status).toBe(206);
        expect(response.headers.get("content-type")).toBe(mime);
        expect(response.headers.get("content-range")).toBe("bytes 0-0/10");
        expect(response.headers.get("content-disposition")).toMatch(/^inline;/);
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(await response.text()).toBe("0");
      }
      const unauthenticated = await listen((req, res) => serveLinkedFile(req, res, { ...options, remoteKey: undefined, phoneSession: false }));
      try {
        const denied = await fetch(`${unauthenticated.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(desktop, "demo.mp4"))}`);
        expect(denied.status).toBe(401);
      } finally {
        await unauthenticated.close();
      }
    } finally {
      await server.close();
    }
  });

  it("hands over a bot-linked Desktop document outside roots as a download", async () => {
    const desktop = join(temp("linked-doc-", process.cwd()), "Users", "alice", "Desktop");
    mkdirSync(desktop, { recursive: true });
    const file = join(desktop, "UN-Certificate_Vertia.docx");
    writeFileSync(file, "docx-bytes");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", role: "bot", text: `([UN-Certificate_Vertia.docx](<${file}>))` }],
      writerDeviceId: () => null, rootsFor: () => [join(desktop, "..", "bot")],
    }));
    try {
      const response = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(await response.text()).toBe("docx-bytes");
    } finally {
      await server.close();
    }
  });

  it("keeps unlinked, code, hidden, AppData, system, and disguised files outside roots refused", async () => {
    const root = temp("linked-media-policy-", process.cwd());
    const folder = join(root, "bot");
    const desktop = join(root, "Users", "alice", "Desktop");
    mkdirSync(folder);
    mkdirSync(desktop, { recursive: true });
    const refused = [
      ...["json", "js", "exe", "ts"].map((ext) => join(desktop, `linked.${ext}`)),
      join(desktop, ".hidden", "linked.png"),
      join(desktop, ".linked.png"),
      join(root, "Users", "someone-else", "aPpDaTa", "Local", "linked.mp4"),
      ...["WINDIR", "SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"].map((name) => join(root, name, "linked.mp4")),
    ];
    for (const name of ["WINDIR", "SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) vi.stubEnv(name, join(root, name));
    const unlinked = join(desktop, "unlinked.mp4");
    for (const path of [...refused, unlinked]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "private");
    }
    const alias = join(desktop, "junction.mp4");
    symlinkSync(dirname(refused[0]!), alias, "junction");
    const disguised = join(alias, "linked.json");
    const mediaAlias = join(desktop, "appdata.mp4");
    symlinkSync(dirname(refused[6]!), mediaAlias, "junction");
    const secretMedia = join(mediaAlias, "linked.mp4");
    const hiddenAlias = join(desktop, "visible");
    symlinkSync(dirname(refused[4]!), hiddenAlias, "junction");
    const hiddenMedia = join(hiddenAlias, "linked.png");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [...refused, disguised, secretMedia, hiddenMedia].map((path) => ({ id: path, role: "bot", text: `[file](<${path}>)` })),
      writerDeviceId: () => null, rootsFor: () => [folder],
    }));
    try {
      for (const path of [...refused, disguised, secretMedia, hiddenMedia, unlinked]) {
        const response = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`, { headers: { Range: "bytes=0-0" } });
        expect(response.status, path).toBe(404);
        expect(await response.json(), path).toEqual(path === unlinked ? { error: "not found" } : { error: "not found", reason: "outside" });
      }
    } finally {
      await server.close();
      vi.unstubAllEnvs();
    }
  });

  it("refuses dot folders, dot files and other types named by their Windows short names", async (context) => {
    const home = temp("linked-short-");
    const folder = join(home, "bot");
    mkdirSync(join(home, ".dotdir"), { recursive: true });
    mkdirSync(join(folder, "shared"), { recursive: true });
    mkdirSync(join(folder, ".private"));
    for (const [path, text] of [[".dotdir/keys.txt", "keys"], [".hidden.txt", "hidden"], ["wallet.txtbackup", "wallet"], ["bot/shared/.notes.txt", "notes"], ["bot/.private/plan.txt", "plan"]]) writeFileSync(join(home, path), text);
    const short = [join(home, "DOTDIR~1", "keys.txt"), join(home, "HIDDEN~1.TXT"), join(home, "WALLET~1.TXT")];
    const folderShort = join(folder, "shared", "NOTES~1.TXT");
    const privateShort = join(folder, "PRIVAT~1");
    if (![...short, folderShort, privateShort].every((path) => existsSync(path))) return context.skip();
    const server = await listen((req, res) => (req.url?.includes("/linked-folder") ? serveLinkedFolder : serveLinkedFile)(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [...short, join(folder, "shared"), privateShort].map((path) => ({ id: path, role: "bot", text: `[file](<${path}>)` })),
      writerDeviceId: () => null, rootsFor: () => [folder],
    }));
    try {
      for (const path of [...short, folderShort, join(privateShort, "plan.txt")]) {
        const response = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
        expect(response.status, path).toBe(404);
      }
      expect((await fetch(`${server.url}/api/threads/t1/linked-folder?path=${encodeURIComponent(privateShort)}`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it.each(["other-PC", "phone"])("explains a bot-linked video in AppData to %s without exposing unlinked paths", async (client) => {
    const user = join(temp("linked-desktop-"), "Users", "alice");
    const desktop = join(user, "AppData", "Desktop");
    const folder = join(user, "Projects", "car-advisor");
    mkdirSync(desktop, { recursive: true });
    mkdirSync(folder, { recursive: true });
    const file = join(desktop, "donecheck-demo.mp4");
    writeFileSync(file, "video");
    writeFileSync(join(desktop, "unlinked.mp4"), "private");
    mkdirSync(join(desktop, "directory.mp4"));
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: false, remoteKey: client === "other-PC" ? "k" : undefined,
      phoneSession: client === "phone", who: client === "phone" ? PHONE : OLD_PHONE, threadId: "t1", deviceId: "home",
      messages: () => [file, join(desktop, "missing.mp4"), join(desktop, "directory.mp4")].map((path) => ({ id: path, role: "bot", text: `[video](<${path}>)` })),
      writerDeviceId: () => null, rootsFor: () => [folder],
    }));
    try {
      const get = (path: string) => fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`, {
        headers: { cookie: "orbit_remote=k", Range: "bytes=0-0" },
      });
      const outside = await get(file);
      expect(outside.status).toBe(404);
      expect(await outside.json()).toEqual({ error: "not found", reason: "outside" });
      for (const name of ["unlinked.mp4", "unknown.mp4", "missing.mp4", "directory.mp4"]) {
        const response = await get(join(desktop, name));
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "not found" });
      }
    } finally {
      await server.close();
    }
  });

  it("downloads linked non-media files, including empty files, with the existing auth", async () => {
    const root = temp("linked-download-");
    const names = ["file.zip", "notes.md", "notes.txt", "report.docx", "LICENSE", "empty.zip"];
    for (const name of names) writeFileSync(join(root, name), name === "empty.zip" ? "" : name);
    const options = {
      bearerOk: false, remoteKey: "k", who: OLD_PHONE, threadId: "t1", deviceId: "home",
      messages: () => names.map((name) => ({ id: name, text: `[file](${join(root, name)})` })),
      writerDeviceId: () => null, rootsFor: () => [root],
    };
    const server = await listen((req, res) => serveLinkedFile(req, res, options));
    try {
      for (const name of names) {
        const url = `${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, name))}`;
        const res = await fetch(url, { headers: { cookie: "orbit_remote=k" } });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
        expect(await res.text()).toBe(name === "empty.zip" ? "" : name);
        expect((await fetch(url)).status).toBe(401);
      }
    } finally {
      await server.close();
    }
  });

  it("does not grant file access from a user's link", async () => {
    const root = temp("linked-user-");
    const file = join(root, "notes.png");
    writeFileSync(file, "private");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", role: "user", text: `[notes](${file})` }],
      writerDeviceId: () => null, rootsFor: () => [root],
    }));
    try {
      expect((await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("in the owner's own chat opens any file the bot linked or the person attached, seeking in a clip, and a room keeps the limit", async () => {
    const root = temp("linked-own-", process.cwd());
    const clip = join(root, "clip.mp4");
    const code = join(root, "main.py");
    const unlinked = join(root, "unlinked.mp4");
    for (const file of [clip, code, unlinked]) writeFileSync(file, "0123456789abcdef");
    const options: ServeLinkedFileOptions = {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [
        { id: "m1", role: "user", text: `<attached-file path="${clip}" name="clip.mp4" size="16" />` },
        { id: "m2", role: "bot", text: `Run [main.py](<${code}>).` },
      ],
      writerDeviceId: () => null, rootsFor: () => [],
    };
    const own = await listen((req, res) => serveLinkedFile(req, res, { ...options, own: true }));
    const room = await listen((req, res) => serveLinkedFile(req, res, options));
    try {
      const open = (server: { url: string }, path: string, range = "bytes=0-0") => fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`, { headers: { Range: range } });
      const seek = await open(own, clip, "bytes=2-5");
      expect([seek.status, seek.headers.get("content-range"), await seek.text()]).toEqual([206, "bytes 2-5/16", "2345"]);
      expect((await open(own, code)).status).toBe(206);
      expect((await open(own, unlinked)).status).toBe(404);
      expect(await (await open(room, code)).json()).toEqual({ error: "not found", reason: "outside" });
      expect((await open(room, clip)).status).toBe(404);
    } finally {
      await Promise.all([own.close(), room.close()]);
    }
  });

  it("opens what the person attached, never a file outside text names as attached", async () => {
    const root = temp("linked-webhook-", process.cwd());
    const picture = join(root, "one.png");
    writeFileSync(picture, "pixels");
    const row = { id: "m1", role: "user", text: `<attached-file path="${picture}" name="one.png" size="6" />` };
    for (const [message, status] of [[row, 200], [{ ...row, webhook: true }, 404]] as const) {
      for (const own of [true, false]) {
        const server = await listen((req, res) => serveLinkedFile(req, res, {
          bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home", own,
          messages: () => [message], writerDeviceId: () => null, rootsFor: () => [],
        }));
        expect((await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(picture)}`)).status).toBe(status);
        await server.close();
      }
    }
  });

  it("keeps a joined room's limit after a restart, before its next turn", () => {
    mkdirSync(DATA_DIR, { recursive: true });
    try {
      setMyRoomBotTurn("r1", "tb-AAAAAAAAAAAAAAAA", "room-task", 0);
      expect(ownChat("room-task", false, new Set())).toBe(false);
      expect(ownChat("own-chat", false, new Set())).toBe(true);
      expect(ownChat("hosted-room", true, new Set())).toBe(false);
      expect(ownChat("live-room", false, new Set(["live-room"]))).toBe(false);
    } finally {
      closeJoinedDb();
    }
  });

  it("serves a picture the user attached by path, but not another file type or an unattached picture", async () => {
    const root = temp("linked-attached-", process.cwd());
    const picture = join(root, "image (3).png");
    const notes = join(root, "notes.txt");
    const other = join(root, "other.png");
    for (const file of [picture, notes, other]) writeFileSync(file, "pixels");
    const tag = (path: string) => `<attached-file path="${path.replaceAll("&", "&amp;")}" name="${basename(path)}" size="6" />`;
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", role: "user", text: `look\n\n${tag(picture)}\n${tag(notes)}\n[other](${other})` }],
      writerDeviceId: () => null, rootsFor: () => [],
    }));
    try {
      const open = (path: string) => fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
      const shown = await open(picture);
      expect(shown.status).toBe(200);
      expect(shown.headers.get("content-type")).toBe("image/png");
      expect(await shown.text()).toBe("pixels");
      expect((await open(notes)).status).toBe(404);
      expect((await open(other)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("serves linked HTML and its folder assets without exposing siblings or symlink escapes", async () => {
    const root = temp("linked-html-");
    const site = join(root, "site");
    const outside = join(root, "outside");
    mkdirSync(join(site, "assets"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(site, "index.html"), '<link rel="stylesheet" href="style.css"><script src="assets/app.js"></script><img src="logo.png">');
    writeFileSync(join(site, "style.css"), "@font-face { font-family: body; src: url(assets/body.woff2); } body { color: red; }");
    writeFileSync(join(site, "assets", "app.js"), "document.title = 'ready';");
    writeFileSync(join(site, "assets", "body.woff2"), "font-bytes");
    writeFileSync(join(site, "logo.png"), "png-bytes");
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(site, "escape"), "junction");
    const options = {
      bearerOk: false, remoteKey: "k", who: OLD_PHONE, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", text: `[site](${join(site, "index.html")})` }],
      writerDeviceId: () => null, rootsFor: () => [root],
    };
    const server = await listen((req, res) => serveLinkedFile(req, res, options));
    const headers = { cookie: "orbit_remote=k" };
    try {
      const page = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(site, "index.html"))}`, { headers });
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
      expect(await page.text()).toContain("style.css");
      // The sandboxed page sends no cookie, and its fonts and module scripts send Origin: null.
      const css = await fetch(new URL("style.css", page.url));
      expect(css.status).toBe(200);
      expect(css.headers.get("content-type")).toContain("text/css");
      expect(await css.text()).toContain("color: red");
      const js = await fetch(new URL("assets/app.js", page.url));
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toContain("javascript");
      const png = await fetch(new URL("logo.png", page.url));
      expect([png.status, png.headers.get("content-type"), await png.text()]).toEqual([200, "image/png", "png-bytes"]);
      const font = await fetch(new URL("assets/body.woff2", page.url), { headers: { origin: "null" } });
      expect([font.status, font.headers.get("access-control-allow-origin"), await font.text()]).toEqual([200, "*", "font-bytes"]);
      for (const asset of ["%2e%2e%2foutside%2fsecret.txt", "%2e%2e%5coutside%5csecret.txt", "%2foutside%2fsecret.txt", "C%3a%5coutside%5csecret.txt", "escape/secret.txt", "assets/../../outside/secret.txt"]) {
        const denied = await fetch(`${page.url}${asset}`, { headers });
        expect(denied.status, asset).toBe(404);
        expect(await denied.text()).not.toContain("secret");
      }
      const forged = `${server.url}/api/threads/t1/linked-file/${encodeURIComponent(join(outside, "unlinked.html"))}/secret.txt`;
      expect((await fetch(forged, { headers })).status).toBe(404);
      const other = `${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(site, "style.css"))}`;
      expect((await fetch(other, { headers })).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("serves a page linked outside the bot's folders with its repo's files and nothing beyond", async () => {
    const root = temp("linked-outside-page-", process.cwd());
    const folder = join(root, "Desktop");
    const repo = join(root, "wt", "site-long");
    const site = join(repo, "public", "redo", "long");
    const hidden = join(root, "wt", ".cache", "index.html");
    const appdata = join(root, "AppData", "Local", "index.html");
    const files = {
      ".git/config": "secret",
      "public/redo/long/index.html": '<link rel="stylesheet" href="style.css"><script src="app.js"></script><img src="../kit/logo.svg">',
      "public/redo/long/style.css": "body { color: red; }",
      "public/redo/long/app.js": "document.title = 'ready';",
      "public/redo/long/img/logo.png": "png-bytes",
      "public/redo/kit/logo.svg": "<svg/>",
      "public/img/theme.webp": "webp-bytes",
      "public/redo/long/.private/keys.json": "secret",
      "public/redo/long/AppData/Local/token.json": "secret",
      "public/redo/long/ProgramData/secret.json": "secret",
      "../secret.css": "secret",
    };
    mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
    for (const path of [hidden, appdata]) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "<p>private</p>");
    }
    vi.stubEnv("ProgramData", join(site, "ProgramData"));
    const page = join(site, "index.html");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [page, hidden, appdata].map((path) => ({ id: path, role: "bot", text: `Open the [live draft](<${path}>) in your browser.` })),
      writerDeviceId: () => null, rootsFor: () => [folder],
    }));
    try {
      const shown = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(page)}`, { headers: { Range: "bytes=0-0" } });
      expect(shown.status).toBe(206);
      expect(shown.headers.get("content-security-policy")).toMatch(/^sandbox allow-scripts;.*connect-src 'none'/);
      for (const [asset, type, body] of [["style.css", "text/css", "color: red"], ["app.js", "javascript", "ready"], ["img/logo.png", "image/png", "png-bytes"],
        ["../kit/logo.svg", "image/svg+xml", "<svg/>"], ["../../img/theme.webp", "image/webp", "webp-bytes"]]) {
        const res = await fetch(new URL(asset, shown.url));
        expect(res.status, asset).toBe(200);
        expect(res.headers.get("content-type"), asset).toContain(type);
        expect(await res.text(), asset).toContain(body);
      }
      for (const asset of [".private/keys.json", "AppData/Local/token.json", "ProgramData/secret.json", "../../../.git/config", "../../../../secret.css", "%2e%2e%2f%2e%2e%2f%2e%2e%2f%2e%2e%2fsecret.css"]) {
        const res = await fetch(asset.startsWith("%") ? `${shown.url}${asset}` : new URL(asset, shown.url));
        expect(res.status, asset).toBe(404);
        expect(await res.text(), asset).not.toContain("secret");
      }
      for (const path of [hidden, appdata]) {
        const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
        expect(await res.json(), path).toEqual({ error: "not found", reason: "outside" });
      }
    } finally {
      await server.close();
      vi.unstubAllEnvs();
    }
  });

  it("allows a linked page to load media from data, blob, and its grant scope", async () => {
    const body = '<video src="data:video/mp4;base64,AAAAGGZ0eXBpc29t"></video>';
    const { server, open } = await linkedSite({ "index.html": body });
    try {
      const page = await open("index.html");
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(body);
      const directives = page.headers.get("content-security-policy")?.split("; ");
      const scope = new URL(page.url);
      expect(directives).toContain(`media-src ${scope.href} https://${scope.host}${scope.pathname} data: blob:`);
    } finally {
      await server.close();
    }
  });

  it.each([
    ["clip.mp4", "video/mp4"],
    ["clip.webm", "video/webm"],
    ["clip.m4a", "audio/mp4"],
    ["clip.mp3", "audio/mpeg"],
    ["clip.ogg", "audio/ogg"],
    ["clip.wav", "audio/wav"],
  ])("serves linked page sibling %s with byte ranges", async (asset, mime) => {
    const tag = mime.startsWith("video/") ? "video" : "audio";
    const { server, open } = await linkedSite({ "index.html": `<${tag} src="${asset}"></${tag}>`, [asset]: "012345" });
    try {
      const page = await open("index.html");
      const response = await fetch(new URL(asset, page.url), { headers: { Range: "bytes=1-3" } });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-type")).toBe(mime);
      expect(response.headers.get("content-range")).toBe("bytes 1-3/6");
      expect(await response.text()).toBe("123");
    } finally {
      await server.close();
    }
  });

  it("gives a linked page an opaque origin, away from Wink's storage and session", async () => {
    const { server, open } = await linkedSite({ "index.html": "<script>localStorage.getItem('omb-drafts')</script>" });
    try {
      const policy = (await open("index.html")).headers.get("content-security-policy") ?? "";
      expect(policy).toMatch(/^sandbox allow-scripts;/);
      expect(policy).not.toContain("allow-same-origin");
    } finally {
      await server.close();
    }
  });

  it("lets only Wink's own page frame a linked page, for the Show pane", async () => {
    const { server, open } = await linkedSite({ "index.html": "<p>hi</p>" });
    try {
      const policy = (await open("index.html")).headers.get("content-security-policy") ?? "";
      const ancestors = /frame-ancestors ([^;]+)/.exec(policy)?.[1].split(" ") ?? [];
      expect(ancestors).toHaveLength(2);
      expect(ancestors.every((source) => /^https?:\/\/(127\.0\.0\.1|localhost):\d+$/.test(source))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("styles a page that asks for the page kit in the pane's skin, after its doctype", async () => {
    const body = '<!doctype html>\n<html lang="en" class="wink"><body><h1>Week</h1><table><tr><td class="c2">Gym</td></tr></table></body></html>';
    const { server, open } = await linkedSite({ "week.html": body, "plain.html": "<!doctype html><html><body><p>plain</p></body></html>" });
    try {
      const page = await open("week.html");
      const theme = new URLSearchParams({ bg: "#f8f9fb", ink: "#1b1d22", accent: "#0866d9", scheme: "light", font: '"Segoe UI Variable", system-ui, sans-serif', radius: "12px" });
      const res = await fetch(`${page.url}?${theme}`);
      const text = await res.text();
      expect(text.startsWith("<!doctype html><style data-wink-kit>@layer wink {")).toBe(true);
      expect(text).toContain(":root{--bg:#f8f9fb;--ink:#1b1d22;--accent:#0866d9;color-scheme:light;");
      expect(text).toContain('--font:"Segoe UI Variable", system-ui, sans-serif;--radius:12px}');
      expect(text).toContain("table { width: 100%;");
      expect(text.endsWith(body.slice("<!doctype html>".length))).toBe(true);
      expect(res.headers.get("content-length")).toBe(String(Buffer.byteLength(text)));
      expect(res.headers.get("x-page-kit")).toBe("1");
      expect(res.headers.get("content-security-policy")).toMatch(/^sandbox allow-scripts;/);
      const probe = await fetch(page.url, { headers: { Range: "bytes=0-0" } });
      expect([probe.status, await probe.text()]).toEqual([206, "<"]);
      const plain = await open("plain.html");
      expect(plain.headers.get("x-page-kit")).toBeNull();
      expect(await plain.text()).toBe("<!doctype html><html><body><p>plain</p></body></html>");
    } finally {
      await server.close();
    }
  });

  it("drops only the kit body frame when a linked page or its sibling stylesheet zeroes body margin", async () => {
    const { server, open } = await linkedSite({
      "site.html": '<!doctype html><html class="wink"><link rel="stylesheet" href="site.css"><body><main>hi</main></body></html>',
      "site.css": "body { margin: 0; }",
      "secret-link.html": '<!doctype html><html class="wink"><link rel="stylesheet" href=".hidden.css"><body><main>hi</main></body></html>',
      ".hidden.css": "body { margin: 0; }",
    });
    try {
      const site = await open("site.html");
      const siteText = await site.text();
      expect(site.headers.get("x-page-kit")).toBe("1");
      expect(siteText).toContain("<style data-wink-kit>@layer wink {");
      expect(siteText).not.toContain("max-width: 1120px");
      const hidden = await open("secret-link.html");
      expect(await hidden.text()).toContain("max-width: 1120px");
    } finally {
      await server.close();
    }
  });

  it("says which state of a linked file it serves, so an open page knows when its bot changed it", async () => {
    const { root, server, open } = await linkedSite({ "week.html": "<p>red</p>" });
    try {
      const mark = async () => (await open("week.html")).headers.get("x-file-mark");
      const first = await mark();
      expect(first).toMatch(/^\d+-10$/);
      expect(await mark()).toBe(first);
      writeFileSync(join(root, "week.html"), "<p>tan</p>");
      utimesSync(join(root, "week.html"), new Date(), new Date(Date.now() + 5000));
      expect(await mark()).not.toBe(first);
    } finally {
      await server.close();
    }
  });

  it("keeps skin values that are not plain colors, fonts or sizes out of the page kit", async () => {
    const { server, open } = await linkedSite({ "week.html": "<body class='wink'><p>hi</p></body>" });
    try {
      const page = await open("week.html");
      const text = await (await fetch(`${page.url}?bg=red;}body{display:none&font=x;}*{color:red&radius=1px;x:y&ink=%23123456`)).text();
      expect(text.startsWith("<style data-wink-kit>")).toBe(true);
      expect(text).toContain(":root{--ink:#123456}");
      expect(text).not.toContain("display:none");
      expect(text).not.toContain("x:y");
      expect(text).not.toContain("color:red");
    } finally {
      await server.close();
    }
  });

  it("sandboxes every file beside a linked page, so an svg opened on its own cannot script", async () => {
    const { server, open } = await linkedSite({
      "index.html": '<a href="payload.svg">open</a>',
      "payload.svg": '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("/api/bots")</script></svg>',
      "style.css": "body {}",
    });
    try {
      const page = await open("index.html");
      for (const name of ["payload.svg", "style.css"]) {
        const res = await fetch(new URL(name, page.url));
        expect(res.status, name).toBe(200);
        expect(res.headers.get("content-security-policy"), name).toBe("sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:");
      }
    } finally {
      await server.close();
    }
  });

  it("refuses dotfiles, dot folders and types a page cannot load beside a linked page", async () => {
    const { server, open } = await linkedSite({
      "index.html": "<p>page</p>",
      ".env": "TOKEN=secret",
      ".git/config": "secret",
      ".private/keys.json": "secret",
      "notes.txt": "secret",
    });
    try {
      const page = await open("index.html");
      for (const name of [".env", ".git/config", ".private/keys.json", "notes.txt"]) {
        const res = await fetch(new URL(name, page.url));
        expect(res.status, name).toBe(404);
        expect(await res.text(), name).not.toContain("secret");
      }
    } finally {
      await server.close();
    }
  });

  it("opens a page's folder only with that page's unexpired grant", async () => {
    const { root, server, open } = await linkedSite({ "index.html": "<p>page</p>", "style.css": "body {}", "other/index.html": "<p>other</p>" });
    const scope = `${server.url}/api/threads/t1/linked-file/${encodeURIComponent(join(root, "index.html"))}/`;
    try {
      const grant = (await open("index.html")).url.slice(scope.length, -1);
      const foreign = (await open("other/index.html")).url.split("/").at(-2)!;
      const later = `${(Number.parseInt(grant, 36) + 1).toString(36)}${grant.slice(grant.indexOf("."))}`;
      // The signed-in session alone no longer opens the folder.
      for (const url of [`${scope}style.css`, `${scope}x/style.css`, `${scope}${foreign}/style.css`, `${scope}${later}/style.css`]) {
        expect((await fetch(url)).status, url).toBe(404);
      }
      expect((await fetch(`${scope}${grant}/style.css`)).status).toBe(200);
      const asset = new URL(`${scope}${grant}/style.css`).pathname;
      const onPc = (holder: string) => holder === PC_HOLDER;
      expect([linkedFileGrant("GET", asset, onPc), linkedFileGrant("POST", asset, onPc), linkedFileGrant("GET", asset.replace(grant, foreign), onPc)]).toEqual([true, false, false]);
      vi.useFakeTimers({ toFake: ["Date"] });
      setTestTime(Date.now() + 60 * 60_000 + 1);
      expect((await fetch(`${scope}${grant}/style.css`)).status).toBe(404);
      expect(linkedFileGrant("GET", asset, onPc)).toBe(false);
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it.runIf(process.platform === "win32")("opens no hidden part of a file or folder, which Windows names after a colon", async () => {
    const root = temp("linked-colon-", process.cwd());
    const at = (name: string) => join(root, "drawings", name);
    mkdirSync(join(root, "drawings"));
    for (const name of ["ok.png", "ok.png:hidden", "page.html", "page.html:hidden.html"]) writeFileSync(at(name), "bytes");
    const links = [join(root, "drawings"), `${join(root, "drawings")}::$INDEX_ALLOCATION`, at("ok.png:hidden"), at("page.html:hidden.html")];
    const server = await listen((req, res) => (req.url!.includes("/linked-folder") ? serveLinkedFolder : serveLinkedFile)(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home", own: true,
      messages: () => [{ id: "m1", role: "bot", text: links.map((path) => `[x](<${path}>)`).join(" ") }, { id: "m2", role: "user", text: `<attached-file path="${at("ok.png:hidden")}" />` }],
      writerDeviceId: () => null, rootsFor: () => [root],
    }));
    const open = async (path: string, kind = "file") => [path, (await fetch(`${server.url}/api/threads/t1/linked-${kind}?path=${encodeURIComponent(path)}`)).status];
    try {
      expect(await open(at("ok.png"))).toEqual([at("ok.png"), 200]);
      for (const path of [at("ok.png:hidden"), at("ok.png::$DATA"), at("page.html:hidden.html")]) expect(await open(path)).toEqual([path, 404]);
      expect(await open(links[0]!, "folder")).toEqual([links[0], 200]);
      expect(await open(links[1]!, "folder")).toEqual([links[1], 404]);
    } finally {
      await server.close();
    }
  });

  it("keeps a colon a Mac has in a name: it opens there, and names that PC elsewhere", async () => {
    const mac = "/Users/a/plan: final.png";
    const root = temp("linked-mac-", process.cwd());
    const own = join(root, "plan: final.png");
    if (process.platform !== "win32") writeFileSync(own, "bytes");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home", own: true,
      messages: () => [{ id: "m1", role: "bot", text: `[x](<${mac}>) [y](<${own}>)` }],
      writerDeviceId: () => "studio", rootsFor: () => [root],
    }));
    const open = (path: string) => fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
    try {
      expect(await (await open(mac)).json()).toEqual({ error: "not found", deviceId: "studio" });
      if (process.platform !== "win32") expect((await open(own)).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("takes an empty key for none, an empty host for this PC, and gives a locked file no mark", async () => {
    const root = temp("linked-doors-");
    for (const name of ["page.html", "style.css", "notes.txt"]) writeFileSync(join(root, name), "bytes");
    const serve = (who: LinkAsker) => listen((req, res) => {
      if (who === APP) req.headers.host = "";
      serveLinkedFile(req, res, {
        bearerOk: true, remoteKey: undefined, who, threadId: "t1", deviceId: "home",
        messages: () => [{ id: "m1", role: "bot", text: `[p](${join(root, "page.html")}) [n](${join(root, "notes.txt")})` }],
        writerDeviceId: () => null, rootsFor: () => [root],
      });
    });
    const keyless = await serve({ from: "pc", ask: { grant: "", row: "m1", link: "" } });
    const hostless = await serve(APP);
    try {
      expect((await fetch(`${keyless.url}/api/threads/t1/linked-file/${encodeURIComponent(join(root, "page.html"))}//style.css`)).status).toBe(404);
      const page = await fetch(`${hostless.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, "page.html"))}`);
      expect([page.status, page.headers.get("content-security-policy")]).toEqual([200, expect.stringContaining("http://127.0.0.1/api/threads/")]);
      vi.mocked(openSync).mockImplementationOnce(() => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); });
      const locked = await fetch(`${hostless.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, "notes.txt"))}`);
      expect([locked.status, locked.headers.get("x-file-mark")]).toEqual([404, null]);
    } finally {
      await keyless.close();
      await hostless.close();
    }
  });

  it("binds a page's grant to the PC or phone that opened it", async () => {
    const { root, server, open } = await linkedSite({ "index.html": "<p>page</p>", "style.css": "body {}" });
    const scope = `/api/threads/t1/linked-file/${encodeURIComponent(join(root, "index.html"))}/`;
    try {
      const asset = `${new URL((await open("index.html")).url).pathname}style.css`;
      expect(asset.startsWith(scope)).toBe(true);
      expect(linkedFileGrant("GET", asset, (holder) => holder === PC_HOLDER)).toBe(true);
      expect(linkedFileGrant("GET", asset, (holder) => holder !== PC_HOLDER)).toBe(false);
      const phone = asset.replace(/\/[^/]+\/style\.css$/, `/${asset.split("/").at(-2)!.replace(`.${PC_HOLDER}.`, ".phone-1.")}/style.css`);
      expect(linkedFileGrant("GET", phone, () => true)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("ends a page's address when its pane closes", async () => {
    const { server, open } = await linkedSite({ "index.html": "<p>page</p>", "style.css": "body {}" });
    try {
      // the second address is made a moment later, so it is not the same one
      vi.useFakeTimers({ toFake: ["Date"] });
      setTestTime(Date.now());
      const closed = (await open("index.html")).url;
      setTestTime(Date.now() + 1);
      const other = (await open("index.html")).url;
      expect(other).not.toBe(closed);
      expect((await fetch(`${closed}?wink-end=1`)).status).toBe(204);
      expect([(await fetch(closed)).status, (await fetch(`${closed}style.css`)).status]).toEqual([404, 404]);
      expect(linkedFileGrant("GET", new URL(closed).pathname, () => true)).toBe(false);
      expect((await fetch(`${other}style.css`)).status).toBe(200);
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it("opens a tapped link outside, and first ends the page's address when the file does not hold that link", async () => {
    const { server, open } = await linkedSite({ "index.html": '<a href="https://example.com/a?b=1&amp;c=2">out</a><a href=https://example.com>home</a>' });
    try {
      const page = (await open("index.html")).url;
      const tap = (to: string) => fetch(`${page}?wink-to=${encodeURIComponent(to)}`, { redirect: "manual" });
      for (const to of ["https://example.com/a?b=1&c=2", "https://example.com/"]) {
        const res = await tap(to);
        expect([res.status, res.headers.get("location"), res.headers.get("referrer-policy")]).toEqual([302, to, "no-referrer"]);
      }
      expect(await (await tap("javascript:alert(1)")).text()).toContain("out</a>");
      expect((await fetch(page)).status).toBe(200);
      expect((await tap(`https://example.com/?${encodeURIComponent(page)}`)).status).toBe(302);
      expect((await fetch(page)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("hands a page's tapped links to Wink only inside a frame, and leaves the file's own bytes elsewhere", async () => {
    const body = "<!doctype html><p>page</p>";
    const { server, open } = await linkedSite({ "index.html": body, "next.html": body });
    const ask = (url: string, dest: string) => new Promise<string>((resolve, reject) => {
      get(url, { headers: { "sec-fetch-dest": dest } }, (res) => { let text = ""; res.on("data", (part) => { text += part; }).on("end", () => resolve(text)); }).on("error", reject);
    });
    try {
      const page = (await open("index.html")).url;
      for (const url of [page, `${page}next.html`]) {
        expect(await ask(url, "iframe")).toMatch(/^<!doctype html><script>.*winkLink.*<\/script><p>page<\/p>$/);
        for (const dest of ["empty", "document"]) expect(await ask(url, dest), dest).toBe(body);
      }
    } finally {
      await server.close();
    }
  });

  it("holds a group's shared page the same way: links outside, a frame of Wink's on a phone, and an address that ends", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "shared-page-")));
    roots.push(dir);
    const file = { id: "A".repeat(24), name: "plan.html", bytes: 0 };
    const body = '<!doctype html><a href="https://example.com/">out</a>';
    writeFileSync(join(dir, "copy"), body);
    file.bytes = body.length;
    let holder = "phone-1";
    const server = await listen((req, res) => void serveSharedPage(req, res, "r1", file, join(dir, "copy"), holder));
    try {
      const open = async () => (await fetch(`${server.url}/api/rooms/r1/files/${file.id}/page`)).url;
      const ask = (url: string, dest: string) => new Promise<string>((resolve, reject) => {
        get(url, { headers: { "sec-fetch-dest": dest } }, (res) => { let text = ""; res.on("data", (part) => { text += part; }).on("end", () => resolve(text)); }).on("error", reject);
      });
      const page = await open();
      expect(await ask(page, "iframe")).toContain("winkLink");
      const tab = await ask(page, "document");
      expect(tab).toContain('<iframe sandbox="allow-scripts" src="/api/rooms/r1/files/');
      const word = (await fetch(page)).headers.get("x-page-word")!;
      expect([tab.includes(`<script data-word="${word}">`), (await ask(page, "iframe")).includes(`word="${word}"`)]).toEqual([true, true]);
      expect((await fetch(`${page}?wink-to=https%3A%2F%2Fexample.com%2F`, { redirect: "manual" })).headers.get("location")).toBe("https://example.com/");
      expect((await fetch(page)).status).toBe(200);
      await fetch(`${page}?wink-end=1`);
      expect((await fetch(page)).status).toBe(404);
      holder = PC_HOLDER;
      expect(await ask(await open(), "document")).toBe(body);
    } finally {
      await server.close();
    }
  });

  it("tells only the window around a page the word its links go with, before any script of the page runs", async () => {
    const plain = "<!doctype html><p>page</p>";
    const hidden = "<!--><script>first()</script>--><!doctype html><p>page</p>";
    const { server, open } = await linkedSite({ "index.html": plain, "hidden.html": hidden });
    const ask = (url: string, dest: string) => new Promise<{ word?: string | string[]; text: string }>((resolve, reject) => {
      get(url, { headers: { "sec-fetch-dest": dest } }, (res) => { let text = ""; res.on("data", (part) => { text += part; }).on("end", () => resolve({ word: res.headers["x-page-word"], text })); }).on("error", reject);
    });
    try {
      const [page, again] = [(await open("index.html")).url, (await open("hidden.html")).url];
      const told = await ask(page, "empty");
      expect(told.word).toMatch(/^[\w-]{43}$/);
      expect(told.text).toBe(plain);
      const inside = await ask(page, "iframe");
      expect([inside.word, inside.text.split(String(told.word)).length]).toEqual([undefined, 2]);
      expect((await ask(again, "empty")).word).not.toBe(told.word);
      expect((await ask(again, "iframe")).text).toMatch(/^<script>"use strict";document\.currentScript\.remove\(\)/);
    } finally {
      await server.close();
    }
  });

  it("opens the pages a shared page brought at their own places, and says in words that a link was not shared", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "shared-site-")));
    roots.push(dir);
    const main = '<!doctype html><a href="../second page.html">next</a><a href="https://example.com/">out</a>';
    const body = Buffer.concat([Buffer.from(main), siteTail("docs/index.html", new Map([["second page.html", "<!doctype html><p>second</p>"], ["docs/deep/last.html", "last"]]))]);
    writeFileSync(join(dir, "copy"), body);
    const file = { id: "A".repeat(24), name: "index.html", bytes: body.length };
    const server = await listen((req, res) => void serveSharedPage(req, res, "r1", file, join(dir, "copy")));
    const ask = (url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; type: string; policy: string; text: string }>((resolve, reject) => {
      get(url, { headers }, (res) => {
        let text = "";
        res.on("data", (part) => { text += part; }).on("end", () => resolve({ status: res.statusCode!, type: res.headers["content-type"]!, policy: String(res.headers["content-security-policy"]), text }));
      }).on("error", reject);
    });
    try {
      const page = (await fetch(`${server.url}/api/rooms/r1/files/${file.id}/page`)).url;
      expect(page).toMatch(/\/page\/[^/]+\/docs\/index\.html$/);
      expect((await ask(page)).text).toBe(main);
      const second = await ask(new URL("../second page.html", page).href, { "sec-fetch-dest": "iframe" });
      expect([second.status, second.text.endsWith("<p>second</p>"), second.text.includes("winkLink"), second.text.includes("winkEscape")]).toEqual([200, true, true, true]);
      expect(second.policy).toBe((await ask(page)).policy);
      expect((await ask(new URL("deep/last.html", page).href)).text).toBe("last");
      const lost = new URL("gone.html", page).href;
      for (const [language, words] of [["en-US", "wasn't shared"], ["ko-KR,ko;q=0.9", "공유되지 않았거나"]]) {
        const gone = await ask(lost, { "sec-fetch-dest": "iframe", "accept-language": language! });
        expect([gone.status, gone.type, gone.text.includes(words!), gone.text.includes('{"error"')]).toEqual([404, "text/html; charset=utf-8", true, false]);
      }
      expect((await ask(lost)).text).toBe('{"error":"not found"}');
      await fetch(`${page}?wink-end=1`);
      expect((await ask(new URL("deep/last.html", page).href)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("reads no place outside the page out of a file a person made by hand", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "shared-site-")));
    roots.push(dir);
    for (const at of ["../../../../bots", "", "a//b.html", "./a.html"]) {
      const body = Buffer.concat([Buffer.from("<p>hi</p>"), siteTail(at, new Map([["b.html", "b"]]))]);
      writeFileSync(join(dir, "copy"), body);
      const file = { id: "A".repeat(24), name: "index.html", bytes: body.length };
      const server = await listen((req, res) => void serveSharedPage(req, res, "r1", file, join(dir, "copy")));
      const page = await fetch(`${server.url}/api/rooms/r1/files/${file.id}/page`);
      expect([at, page.status, new URL(page.url).pathname.split("/page/")[1]!.split("/")[1]]).toEqual([at, 200, "index.html"]);
      await server.close();
    }
  });

  it("opens a file whose link has plain spaces in its path", async () => {
    const root = temp("linked-spaces-");
    const file = join(root, "Trip plan (draft) 1.pdf");
    writeFileSync(file, "plan");
    for (const target of [file, file.replaceAll("\\", "/"), "Trip plan (draft) 1.pdf"]) {
      const server = await listen((req, res) => serveLinkedFile(req, res, { bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home", messages: () => [{ id: "m1", text: `See [the plan](${target}) now` }], writerDeviceId: () => null, rootsFor: () => [root] }));
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`);
      expect([target, res.status, await res.text()]).toEqual([target, 200, "plan"]);
      await server.close();
    }
  });

  it("sends the owner's linked drawing as a picture that runs nothing", async () => {
    const { root, server } = await linkedSite({ "a.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>', "index.html": "" });
    const own = await listen((req, res) => serveLinkedFile(req, res, { bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home", messages: () => [{ id: "m1", text: `[a](${join(root, "a.svg")})` }], writerDeviceId: () => null, rootsFor: () => [root] }));
    try {
      const res = await fetch(`${own.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, "a.svg"))}`);
      expect([res.status, res.headers.get("content-type"), res.headers.get("access-control-allow-origin")]).toEqual([200, "image/svg+xml", null]);
      expect(res.headers.get("content-security-policy")).toMatch(/^sandbox; default-src 'none'/);
    } finally {
      await own.close();
      await server.close();
    }
  });

  it("keeps sign-in files closed to a page's address", async () => {
    const { server, open } = await linkedSite({ "index.html": "<p>page</p>", "data.json": "{}", "credentials.json": "{}", "service-account.json": "{}" });
    try {
      const page = (await open("index.html")).url;
      const status = async (name: string) => (await fetch(page + name)).status;
      expect([await status("data.json"), await status("credentials.json"), await status("service-account.json")]).toEqual([200, 404, 404]);
    } finally {
      await server.close();
    }
  });

  it("admits a page's grant at the server's Origin and sign-in gates", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    expect(source.includes('!originAllowedByRemote(origin, REMOTE_HOST) && !(origin === "null" && linkedFileGrant(method, path, localHolder))'), "Origin gate").toBe(true);
    expect(source.includes("!apiRequestAuthorized(credentials.bearerOk, req.headers.cookie, credentials.remoteKey, path) && !linkedFileGrant(method, path, relay ? (holder) => holder !== PC_HOLDER : localHolder)"), "sign-in gate").toBe(true);
    expect(source).toContain("const localHolder = (holder: string) => holder === PC_HOLDER || phoneAccess.paired(holder, true);");
  });

  it("refuses an unlinked path, escapes, a file outside the roots, and an unauthenticated request", async () => {
    const root = temp("linked-root-");
    const outside = temp(".linked-out-");
    const secret = Buffer.from("secret-bytes");
    const clip = Buffer.from("0123456789abcdef");
    writeFileSync(join(root, "clip.mp4"), clip);
    writeFileSync(join(root, "other.mp4"), Buffer.from("not-linked"));
    writeFileSync(join(root, "notes.md"), Buffer.from("notes"));
    writeFileSync(join(outside, "secret.mp4"), secret);
    symlinkSync(outside, join(root, "escape"), "junction");
    const dotdot = `${root}${sep}..${sep}${basename(outside)}${sep}secret.mp4`;
    const messages: LinkedMessage[] = [
      { id: "m1", text: `[clip](${join(root, "clip.mp4")})` },
      { id: "m2", text: `[notes](${join(root, "notes.md")})` },
      { id: "m3", text: `[out](${join(outside, "secret.mp4")})` },
      { id: "m4", text: `[up](${dotdot})` },
      { id: "m5", text: `[link](${join(root, "escape", "secret.mp4")})` },
    ];
    const options = {
      bearerOk: true,
      remoteKey: "k",
      who: APP,
      threadId: "t1",
      messages: () => messages,
      deviceId: "this-pc",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    };
    const server = await listen((req, res) => serveLinkedFile(req, res, options));
    try {
      const get = (filePath: string) =>
        fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`);
      const unlinked = await get(join(root, "other.mp4"));
      expect(unlinked.status).toBe(404);
      const up = await get(dotdot);
      expect(up.status).toBe(404);
      expect(Buffer.from(await up.arrayBuffer()).includes(secret)).toBe(false);
      const escaped = await get(join(root, "escape", "secret.mp4"));
      expect(escaped.status).toBe(404);
      expect(Buffer.from(await escaped.arrayBuffer()).includes(secret)).toBe(false);
      const outsideRes = await get(join(outside, "secret.mp4"));
      expect(outsideRes.status).toBe(404);
      expect(Buffer.from(await outsideRes.arrayBuffer()).includes(secret)).toBe(false);
      const ext = await get(join(root, "notes.md"));
      expect(ext.status).toBe(200);
      expect(ext.headers.get("content-disposition")).toMatch(/^attachment;/);
      const denied = await listen((req, res) => serveLinkedFile(req, res, { ...options, bearerOk: false }));
      try {
        const unauth = await fetch(`${denied.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, "clip.mp4"))}`);
        expect(unauth.status).toBe(401);
        expect(Buffer.from(await unauth.arrayBuffer()).includes(clip)).toBe(false);
      } finally {
        await denied.close();
      }
    } finally {
      await server.close();
    }
  });

  it.each(["mp4", "zip", "html"])("serves a relay phone's %s only on its phone session", async (ext) => {
    const root = temp("linked-relay-");
    const clip = Buffer.from("relay-clip");
    writeFileSync(join(root, `clip.${ext}`), clip);
    const base = {
      who: PHONE,
      threadId: "t1",
      messages: () => [{ id: "m1", text: `[clip](${join(root, `clip.${ext}`)})` }],
      deviceId: "this-pc",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    };
    const cases: Array<[ReturnType<typeof requestCredentials>, number]> = [
      [requestCredentials(true, true, false, "k"), 200],
      // a relay request with the tailnet cookie or the boot token is still unauthenticated
      [requestCredentials(true, false, true, "k"), 401],
      // a phone session counts for nothing off the relay
      [requestCredentials(false, true, false, undefined), 401],
    ];
    for (const [credentials, status] of cases) {
      const server = await listen((req, res) => serveLinkedFile(req, res, { ...base, ...credentials }));
      try {
        const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(root, `clip.${ext}`))}`, {
          headers: { cookie: "orbit_remote=k; __Host-wink_phone=wkd_x" },
        });
        expect(res.status).toBe(status);
        expect(Buffer.from(await res.arrayBuffer()).equals(clip)).toBe(status === 200);
      } finally {
        await server.close();
      }
    }
  });

  it("returns 206 with the requested bytes", async () => {
    const root = temp("linked-range-");
    const clip = Buffer.from("0123456789abcdef");
    const filePath = join(root, "clip.mp4");
    writeFileSync(filePath, clip);
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => [{ id: "m1", text: `[clip](${filePath})` }],
      deviceId: "this-pc",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    }));
    try {
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`, {
        headers: { Range: "bytes=2-5" },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get("content-range")).toBe("bytes 2-5/16");
      expect([res.headers.get("content-disposition")?.split(";")[0], res.headers.get("content-security-policy")]).toEqual(["inline", null]);
      expect(Buffer.from(await res.arrayBuffer()).equals(clip.subarray(2, 6))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("names the other PC when the linked file is not on this one", async () => {
    const root = temp("linked-remote-");
    const filePath = join(root, "clip.mp4");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => [{ id: "m1", text: `[clip](${filePath})` }],
      deviceId: "this-pc",
      writerDeviceId: (id) => (id === "m1" ? "other-pc" : null),
      rootsFor: () => [root],
    }));
    try {
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ deviceId: "other-pc" });
    } finally {
      await server.close();
    }
  });

  it("serves a Korean file name with an ASCII fallback and the file bytes", async () => {
    const root = temp("linked-ko-");
    const name = "한글 영상.mp4";
    const filePath = join(root, name);
    const clip = Buffer.from("korean-video-bytes");
    writeFileSync(filePath, clip);
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => [{ id: "m1", text: `[clip](<${filePath}>)` }],
      deviceId: "this-pc",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    }));
    try {
      const url = `${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`;
      const full = await fetch(url);
      expect(full.status).toBe(200);
      const disposition = full.headers.get("content-disposition") ?? "";
      expect([...disposition].every((ch) => ch.charCodeAt(0) < 128)).toBe(true);
      expect(disposition).toContain("filename*=UTF-8''");
      expect(Buffer.from(await full.arrayBuffer()).equals(clip)).toBe(true);
      const ranged = await fetch(url, { headers: { Range: "bytes=0-5" } });
      expect(ranged.status).toBe(206);
      expect(Buffer.from(await ranged.arrayBuffer()).equals(clip.subarray(0, 6))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("ends the response when the file disappears before the stream opens", async () => {
    const root = temp("linked-vanish-");
    const filePath = join(root, "clip.mp4");
    writeFileSync(filePath, Buffer.from("0123456789abcdef"));
    const crashes: unknown[] = [];
    const onCrash = (error: Error) => crashes.push(error);
    process.on("uncaughtException", onCrash);
    const server = await listen((req, res) => {
      serveLinkedFile(req, res, {
        bearerOk: true,
        remoteKey: undefined, who: APP,
        threadId: "t1",
        messages: () => [{ id: "m1", text: `[clip](${filePath})` }],
        deviceId: "this-pc",
        writerDeviceId: () => null,
        rootsFor: () => [root],
      });
      unlinkSync(filePath);
    });
    try {
      const pending = fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`, {
        signal: AbortSignal.timeout(2000),
      });
      try {
        const res = await pending;
        await res.arrayBuffer();
      } catch {
        // a destroyed response still counts as ended
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(crashes).toEqual([]);
    } finally {
      process.off("uncaughtException", onCrash);
      await server.close();
    }
  });

  it("serves parenthesized names, titles, reference links, and angle-bracket paths", async () => {
    const root = temp("linked-md-");
    const nested = join(root, "My Files");
    mkdirSync(nested);
    const paren = Buffer.from("paren-bytes");
    const titled = Buffer.from("title-bytes");
    const referred = Buffer.from("ref-bytes");
    const spaced = Buffer.from("spaced-bytes");
    const hidden = Buffer.from("hidden-bytes");
    const encoded = Buffer.from("encoded-bytes");
    const parenPath = join(root, "clip(1).mp4");
    const titlePath = join(root, "title.mp4");
    const refPath = join(root, "ref.mp4");
    const spacedPath = join(nested, "clip (1).mp4");
    const hiddenPath = join(root, "secret.mp4");
    const encodedPath = join(nested, "영상 1.mp4");
    writeFileSync(parenPath, paren);
    writeFileSync(titlePath, titled);
    writeFileSync(refPath, referred);
    writeFileSync(spacedPath, spaced);
    writeFileSync(hiddenPath, hidden);
    writeFileSync(encodedPath, encoded);
    const messages: LinkedMessage[] = [
      { id: "m1", text: `[clip](${parenPath})` },
      { id: "m2", text: `[x](${titlePath} "Preview")` },
      { id: "m3", text: `[x][v]\n\n[v]: ${refPath}` },
      { id: "m4", text: `[clip](<${spacedPath}>)` },
      { id: "m5", text: `see \`[clip](${hiddenPath})\` later` },
      { id: "m6", text: `[clip](${pathToFileURL(encodedPath).href})` },
    ];
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => messages,
      deviceId: "this-pc",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    }));
    try {
      const get = async (filePath: string) => {
        const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`);
        return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
      };
      const parenRes = await get(parenPath);
      expect(parenRes.status).toBe(200);
      expect(parenRes.bytes.equals(paren)).toBe(true);
      const titleRes = await get(titlePath);
      expect(titleRes.status).toBe(200);
      expect(titleRes.bytes.equals(titled)).toBe(true);
      const refRes = await get(refPath);
      expect(refRes.status).toBe(200);
      expect(refRes.bytes.equals(referred)).toBe(true);
      const spacedRes = await get(spacedPath);
      expect(spacedRes.status).toBe(200);
      expect(spacedRes.bytes.equals(spaced)).toBe(true);
      const hiddenRes = await get(hiddenPath);
      expect(hiddenRes.status).toBe(404);
      expect(hiddenRes.bytes.includes(hidden)).toBe(false);
      const encodedRes = await get(encodedPath);
      expect(encodedRes.status).toBe(200);
      expect(encodedRes.bytes.equals(encoded)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("serves a path under a dot folder exactly as linked or pictured", async () => {
    const root = join(temp("linked-dot-"), ".orbit");
    mkdirSync(root);
    const clip = Buffer.from("dot-folder-bytes");
    const plainPath = join(root, "clip.mp4");
    const anglePath = join(root, "look.mp4");
    const picPath = join(root, "pic.png");
    writeFileSync(plainPath, clip);
    writeFileSync(anglePath, clip);
    writeFileSync(picPath, clip);
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => [{ id: "m1", text: `[clip](${plainPath}) [look](<${anglePath}>) ![pic](${picPath})` }],
      deviceId: "this-pc",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    }));
    try {
      for (const filePath of [plainPath, anglePath, picPath]) {
        const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`);
        expect(res.status).toBe(200);
        expect(Buffer.from(await res.arrayBuffer()).equals(clip)).toBe(true);
      }
    } finally {
      await server.close();
    }
  });

  it("still refuses a path the message names but does not link", async () => {
    const root = join(temp("linked-named-"), ".orbit");
    mkdirSync(root);
    const other = Buffer.from("named-not-linked");
    const clipPath = join(root, "clip.mp4");
    const otherPath = join(root, "other.mp4");
    writeFileSync(clipPath, Buffer.from("linked"));
    writeFileSync(otherPath, other);
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => [{ id: "m1", text: `[clip](${clipPath}), and ${otherPath} is next` }],
      deviceId: "this-pc",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    }));
    try {
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(otherPath)}`);
      expect(res.status).toBe(404);
      expect(Buffer.from(await res.arrayBuffer()).includes(other)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("still names the PC that holds the file after the other PC reacts", async () => {
    const folder = temp("linked-react-");
    const filePath = join(folder, "clip.mp4");
    const bot = "sync-bot-1";
    const work = syncedPc(folder, "work");
    const home = syncedPc(folder, "home");
    work.threads.set("t1", {
      title: "Clip",
      createdAt: 1_700_000_000_000,
      activeLeafId: "m1",
      messages: [{
        id: "m1",
        role: "bot",
        kind: "text",
        text: `[clip](${filePath})`,
        at: 1_700_000_000_000,
        parentId: null,
      }],
    });
    expect(uploadThread(work.host, bot, "t1")).toBe("written");
    expect(pullThread(home.host, "bot", bot, "t1")).toBe("imported");
    const local = home.threads.get("t1")!;
    local.messages = local.messages.map((message) => (
      message.id === "m1" ? { ...message, reactions: [{ emoji: "👍", by: "user" }] } : message
    ));
    markThreadDirty(home.host.ledger, "t1");
    home.host.saveLedger();
    expect(uploadThread(home.host, bot, "t1")).toBe("written");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => home.threads.get("t1")!.messages.map((message) => ({ id: message.id, text: message.text })),
      deviceId: "home",
      writerDeviceId: messageWriter(home.dataDir, "t1"),
      rootsFor: () => [folder],
    }));
    try {
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not found", deviceId: "work" });
    } finally {
      await server.close();
    }
  });

  it("finds a Korean-named document on the PC whose bot linked it", async () => {
    const folder = temp("linked-peer-");
    const bot = join(temp("linked-peer-home-"), "봇 폴더");
    const docs = join(dirname(bot), "AppData", "내 문서");
    const names = ["주간 보고서.docx", "회의 노트.md", "문서 1.hwp", "표 1.xlsx", "요약 1.pdf"];
    const paths = [bot, docs].flatMap((dir) => names.map((name) => join(dir, name)));
    const home = syncedPc(folder, "home");
    const work = syncedPc(folder, "work");
    home.threads.set("t1", {
      title: "Report",
      createdAt: 1_700_000_000_000,
      activeLeafId: "m1",
      messages: [{
        id: "m1",
        role: "bot",
        kind: "text",
        text: paths.map((path) => `[열기](${path.replaceAll("\\", "/").replaceAll(" ", "%20")})`).join("\n"),
        at: 1_700_000_000_000,
        parentId: null,
      }],
    });
    expect(uploadThread(home.host, "sync-bot-1", "t1")).toBe("written");
    expect(pullThread(work.host, "bot", "sync-bot-1", "t1")).toBe("imported");
    const serve = (pc: ReturnType<typeof syncedPc>) => listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => pc.threads.get("t1")!.messages.map((message) => ({ id: message.id, role: message.role, text: message.text })),
      deviceId: pc.host.deviceId,
      writerDeviceId: messageWriter(pc.dataDir, "t1"),
      rootsFor: () => [bot],
    }));
    const ask = async (url: string, path: string) => {
      const res = await fetch(`${url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
      return [res.status, res.ok ? await res.text() : await res.json()];
    };
    const workPc = await serve(work);
    try {
      for (const path of paths) expect(await ask(workPc.url, path), path).toEqual([404, { error: "not found", deviceId: "home" }]);
    } finally {
      await workPc.close();
    }
    for (const path of paths) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, basename(path));
    }
    const homePc = await serve(home);
    try {
      for (const name of names) {
        expect(await ask(homePc.url, join(bot, name)), name).toEqual([200, name]);
        if (!name.endsWith(".pdf")) expect(await ask(homePc.url, join(docs, name)), name).toEqual([404, { error: "not found", reason: "outside" }]);
      }
    } finally {
      await homePc.close();
    }
  });

  it("finds the writing PC and serves the exact file here, to a phone and to the owner's other PC", async () => {
    const root = temp("linked-names-");
    const full = join(root, "C#", "notes.pdf");
    const report = "보고서 최종 #2 (50%).pdf";
    const bill = join(root, "Invoice #12.pdf");
    const url = pathToFileURL(bill).href.replaceAll("%23", "#");
    const cases: [LinkAsker, string, string][] = [
      [APP, full, full],
      [PHONE, report, join(root, report)],
      [{ from: "pc", ask: { grant: "", row: "m1", link: url } }, url, bill],
    ];
    if (process.platform !== "win32") cases.push([PHONE, "why?/draft?2.pdf", join(root, "why?", "draft?2.pdf")]);

    for (const [who, href, file] of cases) {
      const text = `[open](<${href}>)`;
      const src = linkedFileSrc("t1", file, "m1");
      if (who.from === "pc") {
        const away = linkedFetch(root, text, { own: true, deviceId: "away" });
        const missing = await away(src);
        expect.soft(await missing.json(), href).toMatchObject({ deviceId: "home" });
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, basename(file));
      const read = linkedFetch(root, text, {
        who, own: true, bearerOk: who.from !== "phone", phoneSession: who.from === "phone",
      });
      const res = await read(src);
      expect.soft([res.status, await res.text()], href).toEqual([200, basename(file)]);
    }
  });

  it("opens a linked folder's ordinary files but not unlinked, outside, hidden or sign-in files or Windows streams", async () => {
    const dir = temp("linked-limits-");
    const root = join(dir, "allowed");
    const folder = join(root, "drawings");
    const ok = join(folder, "ok.png");
    const outside = join(dir, "outside.png");
    const denied = [join(root, "other.png"), outside, join(folder, ".hidden.png"), join(folder, ".netrc")];
    const links = [folder, outside];
    mkdirSync(folder, { recursive: true });
    for (const file of [ok, ...denied]) writeFileSync(file, "bytes");
    if (process.platform === "win32") {
      const streams = [`${ok}:hidden`, `${ok}::$DATA`];
      writeFileSync(streams[0]!, "private");
      denied.push(...streams);
      links.push(...streams);
    }
    const text = links.map((path) => `[open](<${path}>)`).join(" ");
    const read = linkedFetch(root, text, { who: APP, inFolders: true });
    const open = (path: string) => read(linkedFileSrc("t1", path));
    expect((await open(ok)).status).toBe(200);
    for (const file of denied) expect((await open(file)).status, file).toBe(404);
  });

  it("serves a linked file whose link carries a line fragment", async () => {
    const root = temp("linked-fragment-");
    const filePath = join(root, "notes.md");
    writeFileSync(filePath, "notes");
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      bearerOk: true,
      remoteKey: undefined, who: APP,
      threadId: "t1",
      messages: () => [{ id: "m1", text: `[notes](${filePath.replaceAll("\\", "/")}#L10)` }],
      deviceId: "home",
      writerDeviceId: () => null,
      rootsFor: () => [root],
    }));
    try {
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`);
      expect([res.status, await res.text()]).toEqual([200, "notes"]);
    } finally {
      await server.close();
    }
  });

  it.each([
    ["darwin", "C:/Users/홍길동/문서/주간 보고서.docx"],
    ["linux", "C:/Users/홍길동/문서/주간 보고서.docx"],
    ["win32", "/Users/gildong/문서/주간 보고서.docx"],
  ] as const)("names the PC that wrote a path a %s PC cannot hold", async (platform, filePath) => {
    const own = process.platform;
    const server = await listen((req, res) => {
      Object.defineProperty(process, "platform", { value: platform });
      try {
        serveLinkedFile(req, res, {
          bearerOk: true,
          remoteKey: undefined, who: APP,
          threadId: "t1",
          messages: () => [{ id: "m1", text: `[주간 보고서](${filePath.replaceAll(" ", "%20")})` }],
          deviceId: "this-pc",
          writerDeviceId: () => "other-pc",
          rootsFor: () => [],
        });
      } finally {
        Object.defineProperty(process, "platform", { value: own });
      }
    });
    try {
      const res = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(filePath)}`, { headers: { Range: "bytes=0-0" } });
      expect([res.status, await res.json()]).toEqual([404, { error: "not found", deviceId: "other-pc" }]);
    } finally {
      await server.close();
    }
  });
});

describe("linked folders", () => {
  async function linkedFolder(link: (root: string) => string, overrides: Partial<ServeLinkedFileOptions> = {}) {
    const root = temp("linked-folder-");
    const folder = join(root, "showcase-1111");
    mkdirSync(join(folder, "sub"), { recursive: true });
    const files = { "older.png": "png", "page.html": "<p>page</p>", "notes.txt": "notes text", ".env": "secret", "desktop.ini": "x", "sub/deep.txt": "deep" };
    let at = 1_700_000_000;
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(folder, name), text);
      utimesSync(join(folder, name), at, at);
      at += 60;
    }
    const options: ServeLinkedFileOptions = {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", text: `[showcase-1111](${link(folder)})` }],
      writerDeviceId: () => null, rootsFor: () => [root], ...overrides,
    };
    const server = await listen((req, res) => (req.url?.includes("/linked-folder") ? serveLinkedFolder : serveLinkedFile)(req, res, options));
    const list = (path: string) => fetch(`${server.url}/api/threads/t1/linked-folder?path=${encodeURIComponent(path)}`);
    const open = (path: string) => fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`);
    return { root, folder, server, list, open };
  }

  it("a remote folder link lists its files", async () => {
    const site = await linkedFolder((folder) => folder);
    try {
      const res = await site.list(site.folder);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(await res.json()).toMatchObject({
        files: [{ name: "notes.txt", size: 10, path: join(site.folder, "notes.txt") }, { name: "page.html", size: 11 }, { name: "older.png", size: 3 }],
        more: 0,
      });
      expect((await site.list(`${site.folder}${sep}`)).status).toBe(200);
      for (let i = 0; i < 202; i++) writeFileSync(join(site.folder, `bulk-${i}.txt`), "");
      const capped = await (await site.list(site.folder)).json();
      expect(capped).toHaveProperty("files.length", 200);
      expect(capped).toHaveProperty("more", 5);
    } finally {
      await site.server.close();
    }
  });

  it("a file inside a linked folder opens remotely", async () => {
    const site = await linkedFolder((folder) => pathToFileURL(folder).href);
    try {
      const notes = await site.open(join(site.folder, "notes.txt"));
      expect([notes.status, await notes.text()]).toEqual([200, "notes text"]);
      expect(notes.headers.get("content-disposition")).toContain("attachment");
      const page = await site.open(join(site.folder, "page.html"));
      expect([page.status, await page.text()]).toEqual([200, "<p>page</p>"]);
      for (const name of [".env", "desktop.ini", join("sub", "deep.txt"), join("sub", "..", ".env"), "missing.txt"]) {
        expect((await site.open(join(site.folder, name))).status, name).toBe(404);
      }
    } finally {
      await site.server.close();
    }
    const denied = await linkedFolder((folder) => folder, { bearerOk: false });
    try {
      expect((await denied.list(denied.folder)).status).toBe(401);
    } finally {
      await denied.server.close();
    }
  });

  it.each(["other-PC", "phone"])("a page in a linked folder loads its pictures and fonts on the %s, and nothing past its folder", async (client) => {
    const root = temp("linked-folder-page-");
    const folder = join(root, "forum-look-mock-2");
    mkdirSync(join(folder, "avatars"), { recursive: true });
    mkdirSync(join(folder, "fonts"));
    writeFileSync(join(folder, "forum-look-mock-2.html"), '<img src="avatars/icon-31-wink.png"><style>@font-face { src: url("fonts/Manrope-Variable.woff2"); }</style>');
    writeFileSync(join(folder, "avatars", "icon-31-wink.png"), "png-bytes");
    writeFileSync(join(folder, "fonts", "Manrope-Variable.woff2"), "font-bytes");
    writeFileSync(join(root, "beside.png"), "beside");
    const phone = client === "phone";
    const server = await listen((req, res) => serveLinkedFile(req, res, {
      ...(phone ? requestCredentials(true, true, false, "k") : { bearerOk: false, remoteKey: "k" }),
      who: phone ? PHONE : OLD_PHONE, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", text: `[forum-look-mock-2](${folder})` }],
      writerDeviceId: () => null, rootsFor: () => [root],
    }));
    try {
      const page = await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(join(folder, "forum-look-mock-2.html"))}`, { headers: phone ? {} : { cookie: "orbit_remote=k" } });
      expect([page.status, page.headers.get("content-type")]).toEqual([200, "text/html; charset=utf-8"]);
      expect(page.url.split("/").at(-2)).toContain(phone ? ".phone-1." : `.${PC_HOLDER}.`);
      // The sandboxed page carries no sign-in; its grant alone loads what sits beside it.
      const png = await fetch(new URL("avatars/icon-31-wink.png", page.url));
      expect([png.status, png.headers.get("content-type"), await png.text()]).toEqual([200, "image/png", "png-bytes"]);
      const font = await fetch(new URL("fonts/Manrope-Variable.woff2", page.url), { headers: { origin: "null" } });
      expect([font.status, font.headers.get("content-type"), await font.text()]).toEqual([200, "font/woff2", "font-bytes"]);
      for (const asset of ["../beside.png", "%2e%2e/beside.png", "%2e%2e%5cbeside.png", "avatars/../../beside.png", `${encodeURIComponent(join(root, "beside.png"))}`]) {
        const denied = await fetch(`${page.url}${asset}`);
        expect(denied.status, asset).toBe(404);
        expect(await denied.text()).not.toContain("beside");
      }
    } finally {
      await server.close();
    }
  });

  it("a folder outside the roots is refused", async () => {
    const outside = temp("linked-folder-outside-");
    writeFileSync(join(outside, "secret.txt"), "secret");
    const site = await linkedFolder((folder) => folder, { rootsFor: () => [join(outside, "..", "nowhere")] });
    try {
      expect((await site.list(site.folder)).status).toBe(404);
      expect((await site.open(join(site.folder, "notes.txt"))).status).toBe(404);
    } finally {
      await site.server.close();
    }
    const root = temp("linked-folder-alias-");
    const alias = join(root, "alias");
    symlinkSync(outside, alias, "junction");
    mkdirSync(join(root, "unlinked"));
    mkdirSync(join(root, ".private"));
    writeFileSync(join(root, "unlinked", "a.txt"), "a");
    writeFileSync(join(root, ".private", "a.txt"), "a");
    const options: ServeLinkedFileOptions = {
      bearerOk: true, remoteKey: undefined, who: APP, threadId: "t1", deviceId: "home",
      messages: () => [{ id: "m1", text: `[alias](${alias}) [private](${join(root, ".private")}) [root](${root})` }, { id: "m2", role: "user", text: `[mine](${join(root, "unlinked")})` }],
      writerDeviceId: () => null, rootsFor: () => [root],
    };
    const server = await listen((req, res) => (req.url?.includes("/linked-folder") ? serveLinkedFolder : serveLinkedFile)(req, res, options));
    try {
      for (const folder of [alias, join(root, "unlinked"), join(root, ".private"), root, join(alias, "..", "unlinked")]) {
        expect((await fetch(`${server.url}/api/threads/t1/linked-folder?path=${encodeURIComponent(folder)}`)).status, folder).toBe(404);
      }
      for (const file of [join(alias, "secret.txt"), join(root, "unlinked", "a.txt"), join(root, ".private", "a.txt")]) {
        expect((await fetch(`${server.url}/api/threads/t1/linked-file?path=${encodeURIComponent(file)}`)).status, file).toBe(404);
      }
    } finally {
      await server.close();
    }
  });
});
