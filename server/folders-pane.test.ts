import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { link, open, rename, unlink } from "node:fs/promises";
import { createServer, IncomingMessage, ServerResponse, type Server } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";

import { validName, type CopyManifest } from "../shared/folders-pane.ts";
import { DATA_DIR } from "./config.ts";
import { createFoldersPane, pathNames } from "./folders-pane.ts";
import { openSse } from "./testing/sse.ts";
import { removeTestData } from "./testing/test-home.ts";

const disk = vi.hoisted(() => ({ otherDrive: false, badCopy: false, badUpload: false, reads: [] as string[], listed: undefined as ((path: string) => Promise<void> | void) | undefined, looked: undefined as ((path: string) => Promise<void> | void) | undefined, made: undefined as ((path: string) => void) | undefined, moving: undefined as ((to: string) => void) | undefined, taking: undefined as ((path: string) => void) | undefined, step: undefined as (() => void) | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const bin = (path: unknown) => /[\\/]bin[\\/]/.test(String(path));
  return {
    ...fs,
    mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
      const made = await fs.mkdir(...args);
      disk.made?.(String(args[0]));
      return made;
    },
    link: vi.fn(async (from: string, to: string) => {
      disk.step?.();
      disk.moving?.(to);
      disk.taking?.(to);
      if (disk.otherDrive && (bin(from) || bin(to))) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      return fs.link(from, to);
    }),
    unlink: vi.fn(async (path: string) => {
      disk.step?.();
      return fs.unlink(path);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      disk.step?.();
      disk.moving?.(to);
      disk.taking?.(to);
      if (disk.otherDrive && (bin(from) || bin(to))) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      return fs.rename(from, to);
    }),
    copyFile: async (...args: Parameters<typeof fs.copyFile>) => {
      disk.reads.push(String(args[0]));
      await fs.copyFile(...args);
      if (disk.badCopy) await fs.writeFile(args[1], "changed");
    },
    utimes: async (...args: Parameters<typeof fs.utimes>) => {
      if (disk.badUpload) await fs.writeFile(args[0], "changed");
      return fs.utimes(...args);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      if (args[1] === undefined || args[1] === "r") disk.reads.push(String(args[0]));
      if (args[1] === "wx") disk.taking?.(String(args[0]));
      if (args[1] === "wx") disk.step?.();
      return fs.open(...args);
    },
    readdir: async (...args: Parameters<typeof fs.readdir>) => {
      await disk.listed?.(String(args[0]));
      return fs.readdir(...args);
    },
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
      disk.step?.();
      const info = await fs.lstat(...args);
      await disk.looked?.(String(args[0]));
      return info;
    },
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      disk.reads.push(String(args[0]));
      return fs.readFile(...args);
    },
  };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
    disk.reads.push(String(args[0]));
    return fs.createReadStream(...args);
  } };
});

const home = dirname(DATA_DIR);
const root = join(home, "cases", "도담");
const outside = join(home, "elsewhere");
const downloads = join(home, "Downloads");
let folder: string | null | undefined = root;
const pane = createFoldersPane(() => folder);
let server: Server;
let base: string;

const put = (path: string, text = path) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const names = (path = "") => readdirSync(join(root, path));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const get = async (route: string, params: Record<string, string> = {}) => {
  const response = await fetch(`${base}/${route}?${new URLSearchParams(params)}`);
  return { status: response.status, body: (await response.json()) as Reply };
};
const post = async (route: string, body: Record<string, string>) => {
  const response = await fetch(`${base}/${route}`, { method: "POST", body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Reply };
};
const send = async (path: string, manifest: CopyManifest, parts: Uint8Array[]) => {
  const head = new TextEncoder().encode(JSON.stringify(manifest));
  const response = await fetch(`${base}/copy?${new URLSearchParams({ path, head: String(head.length) })}`, { method: "POST", body: new Blob([head, ...parts] as Uint8Array<ArrayBuffer>[]) });
  return { status: response.status, body: (await response.json()) as Reply };
};
const single = (name: string, bytes: Uint8Array, modified = Date.now()): [CopyManifest, Uint8Array[]] => [{ name, dir: false, dirs: [], files: [{ path: "", size: bytes.length, modified }] }, [bytes]];
const errors = (code: string) => ({ body: { error: code } });
type Reply = { error?: string; id: string; path: string; pin: string | null; bin: number; more: boolean; entries: { name: string }[]; results: { path: string }[]; items: { id: string }[] };

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void pane.handle(req, res, "bot1", url.pathname.slice(1), url).catch((error: Error) => res.destroy(error));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((done) => server.close(() => done())));

beforeEach(() => {
  for (const path of [join(home, "cases"), outside, downloads, join(DATA_DIR, "folders")]) removeTestData(path);
  Object.assign(disk, { otherDrive: false, badCopy: false, badUpload: false, reads: [], made: undefined });
  folder = root;
  put("3_증빙서류/입금 내역/거래 명세서.pdf");
  put("5_작업공간/받은 자료/keep.txt", "keep");
  put("사건 총람.xlsx");
  mkdirSync(join(outside, "private"), { recursive: true });
  writeFileSync(join(outside, "private", "secret.txt"), "secret");
});

describe("folders pane paths", () => {
  it.each(["darwin", "linux"] as const)("accepts names from a folder on %s, including each part of a path", platform => {
    for (const name of ["What next?.md", "Meeting 12:30", "a\\b", "aux", "CON.md", "name.", " ", 'a"b*|<>', "\u0001"]) {
      expect(validName(name, platform), name).toBe(true);
      expect(pathNames(`notes/${name}`, platform)).toEqual(["notes", name]);
      expect(validName(name, "win32"), name).toBe(false);
      expect(() => pathNames(`notes/${name}`, "win32")).toThrow("bad path");
    }
    expect(validName("x".repeat(255), platform)).toBe(true);
    for (const name of ["", ".", "..", "a/b", "a\0b", "x".repeat(256)]) expect(validName(name, platform), name).toBe(false);
    for (const path of ["/x", "a//b", "a/../b", "a/./b", "a\0b", ".git/config"]) expect(() => pathNames(path, platform), path).toThrow();
  });

  it("tells the tab which computer's naming rules apply to listings and search hits", async () => {
    expect((await get("list")).body).toMatchObject({ platform: process.platform });
    expect((await get("search", { q: "명세" })).body).toMatchObject({ platform: process.platform });
  });

  it("turns away .., absolute, drive-relative, UNC and stream paths", async () => {
    for (const path of ["..", "a/..", "a/../..", "/x", "C:/Windows", "C:x", "//server/share", "\\\\server\\share", "a\\..\\b", "a.pdf:secret", "a.pdf::$DATA", "NUL", "a//b"]) {
      expect(() => pathNames(path, "win32"), path).toThrow();
    }
    expect(pathNames("")).toEqual([]);
    expect(pathNames("3_증빙서류/입금 내역")).toEqual(["3_증빙서류", "입금 내역"]);
    for (const path of process.platform === "win32" ? ["..", "C:/", "C:", "사건 총람.xlsx:secret"] : ["..", "C:/"]) expect(await get("list", { path }), path).toMatchObject({ status: 400 });
  });

  it.skipIf(process.platform === "win32")("drops, opens, renames and moves names a Mac allows", async () => {
    const copy = await send("", { name: "Notes?", dir: true, dirs: ["aux"], files: [{ path: "aux/What next?.md", size: 1, modified: Date.now() }] }, [new Uint8Array([65])]);
    expect(copy.status).toBe(201);
    expect((await get("list", { path: "Notes?/aux" })).body.entries.map(entry => entry.name)).toEqual(["What next?.md"]);
    expect((await post("rename", { path: "Notes?/aux/What next?.md", name: "At 12:30.md" })).status).toBe(200);
    expect((await post("move", { from: "Notes?/aux/At 12:30.md", to: "" })).status).toBe(200);
    expect(read("At 12:30.md")).toBe("A");
  });

  it("hands out a file to read, and nothing but the folder's own files", async () => {
    put("notes.html", "<b>hi</b>");
    put("garden.png", "png");
    put(".git/config", "secret");
    const raw = (path: string) => fetch(`${base}/raw?${new URLSearchParams({ path })}`);
    const page = await raw("notes.html");
    expect(await page.text()).toBe("<b>hi</b>");
    expect(Object.fromEntries(["content-type", "x-content-type-options", "content-security-policy"].map((name) => [name, page.headers.get(name)])))
      .toEqual({ "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "content-security-policy": "sandbox" });
    expect((await raw("garden.png")).headers.get("content-type")).toBe("image/png");
    symlinkSync(outside, join(root, "link"), "junction");
    for (const [path, status] of [["", 404], ["3_증빙서류", 404], ["gone.txt", 404], ["../elsewhere/private/secret.txt", 400], [".git/config", 403], ["link/private/secret.txt", 403]] as const) {
      expect((await raw(path)).status, path).toBe(status);
    }
  });

  it("refuses a link or junction that leads outside the bot folder", async () => {
    symlinkSync(outside, join(root, "link"), "junction");
    expect((await get("list")).body.entries.map((entry) => entry.name)).not.toContain("link");
    expect(await get("list", { path: "link" })).toMatchObject({ status: 403, ...errors("outside") });
    expect(await get("list", { path: "link/private" })).toMatchObject({ status: 403 });
    expect(await post("move", { from: "사건 총람.xlsx", to: "link" })).toMatchObject({ status: 403 });
    expect(await post("move", { from: "link", to: "3_증빙서류" })).toMatchObject({ status: 403 });
    expect(await post("rename", { path: "link", name: "other" })).toMatchObject({ status: 403 });
    expect(await post("delete", { path: "link/private/secret.txt" })).toMatchObject({ status: 403 });
    expect(await send("link", ...single("x.pdf", new Uint8Array([1])))).toMatchObject({ status: 403 });
    expect((await get("search", { q: "secret" })).body.results).toEqual([]);
    expect(readFileSync(join(outside, "private", "secret.txt"), "utf8")).toBe("secret");
  });

  it("keeps git's folder and Wink's own data out of reach", async () => {
    put(".git/config");
    writeFileSync(join(DATA_DIR, "config.json"), "{}");
    expect((await get("list")).body.entries.map((entry) => entry.name)).not.toContain(".git");
    expect(await get("list", { path: ".git" })).toMatchObject({ status: 403 });
    folder = home;
    const listed = (await get("list")).body.entries.map((entry) => entry.name);
    expect(listed).toContain("cases");
    expect(listed).not.toContain(basename(DATA_DIR));
    expect(await get("list", { path: basename(DATA_DIR) })).toMatchObject({ status: 403, ...errors("outside") });
    expect((await get("search", { q: "config" })).body.results.map((found) => found.path)).toEqual([]);
  });
});

describe("folders pane listing", () => {
  it("shows an empty folder and bin before the first message without making a folder", async () => {
    folder = undefined;
    const made = vi.fn();
    disk.made = made;
    expect(await get("list")).toEqual({ status: 200, body: { entries: [], more: false, pin: null, bin: 0 } });
    expect(await get("bin")).toEqual({ status: 200, body: { items: [] } });
    expect(await get("search", { q: "notes" })).toEqual({ status: 200, body: { results: [], more: false } });
    expect(await get("tree")).toEqual({ status: 200, body: { folders: [], more: false } });
    expect(made).not.toHaveBeenCalled();
    expect(existsSync(join(DATA_DIR, "folders", "bot1"))).toBe(false);
  });

  it("still reports missing subfolders, writes without a folder and a lost project folder", async () => {
    folder = undefined;
    expect((await get("list", { path: "notes" })).status).toBe(404);
    expect((await post("delete", { path: "notes.txt" })).status).toBe(404);
    folder = join(root, "lost");
    for (const route of ["list", "bin"]) expect(await get(route)).toMatchObject({ status: 404, ...errors("no folder") });
  });

  it("lists one level by stat only, never reading a file", async () => {
    const listing = await get("list");
    expect(listing.status).toBe(200);
    expect(listing.body.entries).toEqual(expect.arrayContaining([
      { name: "3_증빙서류", dir: true, modified: expect.any(Number) },
      { name: "사건 총람.xlsx", dir: false, size: Buffer.byteLength("사건 총람.xlsx"), modified: Math.floor(statSync(join(root, "사건 총람.xlsx")).mtimeMs) },
    ]));
    expect(listing.body.entries).toHaveLength(3);
    expect((await get("list", { path: "3_증빙서류/입금 내역" })).body.entries.map((entry) => entry.name)).toEqual(["거래 명세서.pdf"]);
    await get("search", { q: "명세" });
    await get("tree");
    expect(disk.reads.filter((path) => path.toLowerCase().includes(join("cases", "도담").toLowerCase()))).toEqual([]);
  });

  it("searches the bot folder, skipping git, node_modules and the bin, up to its cap", async () => {
    put("node_modules/명세 모듈.js");
    put(".git/명세.txt");
    put("2_제출서류/명세 요약.pdf");
    expect((await post("delete", { path: "2_제출서류/명세 요약.pdf" })).status).toBe(200);
    const found = await get("search", { q: "명세" });
    expect(found.body).toEqual({ platform: process.platform, results: [expect.objectContaining({ path: "3_증빙서류/입금 내역/거래 명세서.pdf", name: "거래 명세서.pdf", dir: false })], more: false });
    for (let n = 0; n < 205; n++) put(`many/명세 ${n}.pdf`);
    const capped = await get("search", { q: "명세" });
    expect(capped.body.results).toHaveLength(200);
    expect(capped.body.more).toBe(true);
  });

  it("stops looking once the asker has left", async () => {
    const deep = Array.from({ length: 40 }, (_, n) => `d${n}`).join("/");
    put(`${deep}/끝.txt`);
    const left = new Promise<void>((done) => server.once("request", (_req, res) => res.once("close", done)));
    const asker = new AbortController();
    let bottom = 0;
    disk.listed = async (path) => {
      if (basename(path) === "d39") bottom++;
      if (basename(path) !== "d1" || asker.signal.aborted) return;
      asker.abort();
      await left;
    };
    try {
      await expect(fetch(`${base}/search?q=x`, { signal: asker.signal })).rejects.toThrow();
      await left;
      await get("search", { q: "끝" });
      expect(bottom).toBe(1);
    } finally { disk.listed = undefined; }
  });
});

describe("folders pane copy", () => {
  it("copies a dropped folder with its structure, bytes and times in one step", async () => {
    const source = join(downloads, "정산 자료");
    mkdirSync(join(source, "원본"), { recursive: true });
    mkdirSync(join(source, "빈 폴더"));
    writeFileSync(join(source, "원본", "영수증.pdf"), randomBytes(3_000_000));
    writeFileSync(join(source, "요약.xlsx"), "sheet");
    utimesSync(join(source, "요약.xlsx"), new Date("2026-12-01T09:00:00Z"), new Date("2026-12-01T09:00:00Z"));
    const before = ["원본/영수증.pdf", "요약.xlsx"].map((path) => hash(join(source, path)));
    const files = ["원본/영수증.pdf", "요약.xlsx"].map((path) => ({ path, size: statSync(join(source, path)).size, modified: Math.floor(statSync(join(source, path)).mtimeMs) }));
    const copied = await send("5_작업공간/받은 자료", { name: "정산 자료", dir: true, dirs: ["원본", "빈 폴더"], files }, files.map((file) => readFileSync(join(source, file.path))));
    expect(copied).toEqual({ status: 201, body: { path: "5_작업공간/받은 자료/정산 자료" } });
    for (const [index, file] of files.entries()) {
      const copy = join(root, "5_작업공간/받은 자료/정산 자료", file.path);
      expect(hash(copy)).toBe(before[index]);
      expect(Math.floor(statSync(copy).mtimeMs)).toBe(file.modified);
      expect(hash(join(source, file.path))).toBe(before[index]);
    }
    expect(existsSync(join(root, "5_작업공간/받은 자료/정산 자료/빈 폴더"))).toBe(true);
    expect(names("5_작업공간/받은 자료").sort()).toEqual(["keep.txt", "정산 자료"]);
  });

  it("never copies over a name already there, in any case or Unicode form", async () => {
    put("5_작업공간/받은 자료/Report.pdf", "old");
    put("5_작업공간/받은 자료/한글.pdf", "old");
    for (const name of ["report.pdf", "한글.pdf".normalize("NFD")]) {
      expect(await send("5_작업공간/받은 자료", ...single(name, new Uint8Array([1, 2, 3])))).toMatchObject({ status: 409, ...errors("exists") });
    }
    expect(read("5_작업공간/받은 자료/Report.pdf")).toBe("old");
    expect(read("5_작업공간/받은 자료/한글.pdf")).toBe("old");
    expect(names("5_작업공간/받은 자료").sort()).toEqual(["Report.pdf", "keep.txt", "한글.pdf"]);
  });

  it("leaves nothing behind when a copy fails part way", async () => {
    const files = [{ path: "a.pdf", size: 3, modified: Date.now() }, { path: "b.pdf", size: 3, modified: Date.now() }];
    disk.badUpload = true;
    expect(await send("5_작업공간/받은 자료", { name: "묶음", dir: true, dirs: [], files }, [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])])).toMatchObject({ status: 503, ...errors("verify") });
    disk.badUpload = false;
    const head = new TextEncoder().encode(JSON.stringify({ name: "묶음", dir: true, dirs: [], files }));
    const short = new ReadableStream({ start(controller) {
      controller.enqueue(head);
      controller.enqueue(new Uint8Array([1, 2, 3, 4]));
      controller.close();
    } });
    const response = await fetch(`${base}/copy?${new URLSearchParams({ path: "5_작업공간/받은 자료", head: String(head.length) })}`, { method: "POST", body: short, duplex: "half" } as RequestInit);
    expect(response.status).toBe(400);
    expect(names("5_작업공간/받은 자료")).toEqual(["keep.txt"]);
    expect(read("5_작업공간/받은 자료/keep.txt")).toBe("keep");
  });

  it("lands only in the folder it checked when a link on the way is pointed outside during the save", async () => {
    mkdirSync(join(root, "inside"));
    symlinkSync(join(root, "inside"), join(root, "link"), "junction");
    disk.made = (path) => {
      if (!basename(path).startsWith(".~wink-copy-")) return;
      disk.made = undefined;
      unlinkSync(join(root, "link"));
      symlinkSync(outside, join(root, "link"), "junction");
    };
    const copied = await send("link", { name: "묶음", dir: true, dirs: [], files: [{ path: "a.txt", size: 1, modified: 0 }] }, [new Uint8Array([1])]);
    expect(copied.status).toBe(201);
    expect(readdirSync(outside)).toEqual(["private"]);
    expect(readdirSync(join(root, "inside", "묶음"))).toEqual(["a.txt"]);
  });

  it("turns away names Windows would refuse", async () => {
    if (process.platform === "win32") expect(await send("5_작업공간", ...single("CON.pdf", new Uint8Array([1])))).toMatchObject({ status: 400, ...errors("invalid") });
    const paths = ["../evil.pdf", "a/../../evil.pdf"];
    if (process.platform === "win32") paths.push("C:/evil.pdf");
    for (const path of paths) {
      expect(await send("5_작업공간", { name: "묶음", dir: true, dirs: [], files: [{ path, size: 1, modified: 0 }] }, [new Uint8Array([1])]), path).toMatchObject({ status: 400 });
    }
    expect(await send("..", ...single("x.pdf", new Uint8Array([1])))).toMatchObject({ status: 400 });
    expect(names("5_작업공간")).toEqual(["받은 자료"]);
  });
});

describe("folders pane move", () => {
  it("moves a file or a folder with everything in it", async () => {
    expect(await post("move", { from: "사건 총람.xlsx", to: "5_작업공간" })).toEqual({ status: 200, body: { path: "5_작업공간/사건 총람.xlsx" } });
    expect(await post("move", { from: "3_증빙서류/입금 내역", to: "5_작업공간/받은 자료" })).toEqual({ status: 200, body: { path: "5_작업공간/받은 자료/입금 내역" } });
    expect(names("3_증빙서류")).toEqual([]);
    expect(names("5_작업공간/받은 자료/입금 내역")).toEqual(["거래 명세서.pdf"]);
    expect(await post("move", { from: "5_작업공간/사건 총람.xlsx", to: "" })).toMatchObject({ status: 200 });
  });

  it("blocks the same folder, into itself, a name already there and anywhere outside, never overwriting", async () => {
    put("5_작업공간/받은 자료/사건 총람.XLSX", "theirs");
    expect(await post("move", { from: "사건 총람.xlsx", to: "" })).toMatchObject({ status: 409, ...errors("same") });
    expect(await post("move", { from: "3_증빙서류", to: "3_증빙서류" })).toMatchObject({ status: 409 });
    expect(await post("move", { from: "3_증빙서류", to: "3_증빙서류/입금 내역" })).toMatchObject({ status: 409, ...errors("inside") });
    expect(await post("move", { from: "사건 총람.xlsx", to: "5_작업공간/받은 자료" })).toMatchObject({ status: 409, ...errors("exists") });
    expect(await post("move", { from: "사건 총람.xlsx", to: ".." })).toMatchObject({ status: 400 });
    expect(await post("move", { from: "", to: "3_증빙서류" })).toMatchObject({ status: 400, ...errors("root") });
    expect(read("5_작업공간/받은 자료/사건 총람.XLSX")).toBe("theirs");
    expect(read("사건 총람.xlsx")).toBe("사건 총람.xlsx");
    expect(names("3_증빙서류")).toEqual(["입금 내역"]);
  });
});

describe("folders pane rename", () => {
  beforeEach(() => {
    vi.mocked(link).mockReset();
    vi.mocked(rename).mockReset();
    vi.mocked(unlink).mockReset();
  });

  it.each(["EPERM", "EISDIR", "ENOTSUP", "ENOSYS", "UNKNOWN", "EACCES", "ENOTTY"])("renames a file on a drive that refuses hard links with %s", async (code) => {
    put("draft.txt");
    utimesSync(join(root, "draft.txt"), 1_700_000_000, 1_700_000_000);
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    expect(await post("rename", { path: "draft.txt", name: "final.txt" })).toEqual({ status: 200, body: { path: "final.txt" } });
    expect(read("final.txt")).toBe("draft.txt");
    expect(statSync(join(root, "final.txt")).mtimeMs).toBe(1_700_000_000_000);
    expect(names()).not.toContain("draft.txt");
  });

  it("renames without reading or copying the file on a drive without hard links", async () => {
    put("film.mp4");
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no links"), { code: "ENOTSUP" }));
    expect(await post("rename", { path: "film.mp4", name: "final.mp4" })).toEqual({ status: 200, body: { path: "final.mp4" } });
    expect(disk.reads).not.toContain(join(root, "film.mp4"));
    expect(disk.reads).not.toContain(join(root, "final.mp4"));
    expect(read("final.mp4")).toBe("film.mp4");
  });

  it("renames a file a program is writing to on a drive without hard links", async () => {
    put("run.log");
    vi.mocked(link).mockImplementationOnce(async (from) => {
      appendFileSync(from, " and a line more");
      throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
    });
    expect(await post("rename", { path: "run.log", name: "old.log" })).toEqual({ status: 200, body: { path: "old.log" } });
    expect(read("old.log")).toBe("run.log and a line more");
    expect(names()).not.toContain("run.log");
  });

  it.each([["rename", true], ["rename", false], ["move", true], ["move", false]] as const)("loses no save that takes the old name at any step of a %s (hard links %s)", async (route, links) => {
    mkdirSync(join(root, "sub"));
    const [body, target] = route === "rename" ? [{ path: "draft.txt", name: "final.txt" }, "final.txt"] : [{ from: "draft.txt", to: "sub" }, "sub/draft.txt"];
    onTestFinished(() => { disk.step = undefined; });
    let landed = true;
    for (let at = 0; landed; at++) {
      put("draft.txt", "first");
      put("save.tmp", "late save");
      landed = false;
      let left = at;
      if (!links) vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no links"), { code: "UNKNOWN" }));
      disk.step = () => {
        if (landed || left--) return;
        landed = true;
        renameSync(join(root, "save.tmp"), join(root, "draft.txt"));
      };
      expect(await post(route, body), `step ${at}`).toEqual({ status: 200, body: { path: target } });
      disk.step = undefined;
      const [old, now] = ["draft.txt", target].map((path) => existsSync(join(root, path)) ? read(path) : null);
      expect(landed ? [[null, "late save"], ["late save", "first"]] : [[null, "first"]], `step ${at}`).toContainEqual([old, now]);
      expect(names().filter((name) => name.startsWith(".~"))).toEqual([]);
      unlinkSync(join(root, target));
      if (old !== null) unlinkSync(join(root, "draft.txt"));
      vi.mocked(link).mockReset();
    }
  });

  it("keeps what another program saves under the new name at any step of a rename", async () => {
    onTestFinished(() => { disk.step = undefined; });
    let landed = true;
    for (let at = 0; landed; at++) {
      put("draft.txt", "first");
      put("save.tmp", "late save");
      landed = false;
      let left = at;
      disk.step = () => {
        if (landed || left--) return;
        landed = true;
        renameSync(join(root, "save.tmp"), join(root, "final.txt"));
      };
      const { status } = await post("rename", { path: "draft.txt", name: "final.txt" });
      disk.step = undefined;
      expect(read("final.txt"), `step ${at}`).toBe(landed ? "late save" : "first");
      expect([status, names().includes("draft.txt")], `step ${at}`).toEqual(status === 200 ? [200, false] : [409, true]);
      expect(names().filter((name) => name.startsWith(".~"))).toEqual([]);
      unlinkSync(join(root, "final.txt"));
    }
  });

  it("renames a folder link and leaves the folder it leads to", async () => {
    symlinkSync(join(root, "3_증빙서류"), join(root, "바로가기"), "junction");
    expect(await post("rename", { path: "바로가기", name: "증빙" })).toEqual({ status: 200, body: { path: "증빙" } });
    expect(lstatSync(join(root, "증빙")).isSymbolicLink()).toBe(true);
    expect(names()).toContain("3_증빙서류");
    expect(names()).not.toContain("바로가기");
  });

  it.each(["rename", "move"])("takes a folder and a folder link through a %s on a drive that puts neither over a file", async (route) => {
    for (const name of ["sub", "led to"]) mkdirSync(join(root, name));
    symlinkSync(join(root, "led to"), join(root, "바로가기"), "junction");
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (existsSync(to)) throw Object.assign(new Error("not over a file"), { code: "EPERM" });
      renameSync(from, to);
    });
    for (const name of ["3_증빙서류", "바로가기"]) {
      expect((await post(route, route === "rename" ? { path: name, name: `${name} 2` } : { from: name, to: "sub" })).status).toBe(200);
      expect(names()).not.toContain(name);
      expect(names(route === "rename" ? "" : "sub")).toContain(route === "rename" ? `${name} 2` : name);
    }
  });

  it.each([["move", true], ["move", false], ["restore", true], ["restore", false]] as const)("keeps both files when another program saves the name during a %s (hard links %s)", async (route, links) => {
    put("draft.txt");
    mkdirSync(join(root, "sub"));
    const id = route === "restore" ? (await post("delete", { path: "draft.txt" })).body.id : "";
    const saved = route === "restore" ? "draft.txt" : "sub/draft.txt";
    if (!links) vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no links"), { code: "UNKNOWN" }));
    disk.taking = (path) => { disk.taking = undefined; writeFileSync(path, "late save"); };
    onTestFinished(() => { disk.taking = undefined; });
    expect(await post(route, route === "restore" ? { id } : { from: "draft.txt", to: "sub" })).toMatchObject({ status: 409, ...errors("exists") });
    expect(read(saved)).toBe("late save");
    if (route === "restore") expect((await get("bin")).body.items).toMatchObject([{ id }]);
    else expect(read("draft.txt")).toBe("draft.txt");
  });

  it.each(["rename", "move"])("keeps a file another program saves under a folder's new name during a %s", async (route) => {
    mkdirSync(join(root, "sub"));
    const [body, saved] = route === "rename" ? [{ path: "3_증빙서류", name: "증빙" }, "증빙"] : [{ from: "3_증빙서류", to: "sub" }, "sub/3_증빙서류"];
    disk.taking = (path) => { if (basename(path) === basename(saved)) { disk.taking = undefined; writeFileSync(path, "late save"); } };
    onTestFinished(() => { disk.taking = undefined; });
    expect((await post(route, body)).status).not.toBe(200);
    expect(read(saved)).toBe("late save");
    expect(names()).toContain("3_증빙서류");
  });

  it("keeps a late save on a drive without hard links", async () => {
    put("draft.txt");
    vi.mocked(link).mockImplementationOnce(async (_, to) => {
      writeFileSync(to, "late save", { flag: "wx" });
      throw Object.assign(new Error("no links"), { code: "ENOTSUP" });
    });
    expect(await post("rename", { path: "draft.txt", name: "final.txt" })).toMatchObject({ status: 409, ...errors("exists") });
    expect(read("draft.txt")).toBe("draft.txt");
    expect(read("final.txt")).toBe("late save");
  });

  it.each([["EBUSY", true], ["EPERM", true], ["EBUSY", false]] as const)("removes the new name if removal of the old one fails with %s (hard links %s)", async (code, links) => {
    put("draft.txt");
    if (!links) vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no links"), { code: "ENOTSUP" }));
    vi.mocked(links ? unlink : rename).mockRejectedValueOnce(Object.assign(new Error(code), { code }));
    expect(await post("rename", { path: "draft.txt", name: "final.txt" })).toMatchObject({ status: 423, ...errors("busy") });
    expect(read("draft.txt")).toBe("draft.txt");
    expect(names()).not.toContain("final.txt");
  });

  it.runIf(process.platform === "win32")("leaves only the old name while Windows holds the file open", async () => {
    put("draft.txt");
    const held = await open(join(root, "draft.txt"), constants.O_RDONLY | 0x10000000); // Windows UV_FS_O_EXLOCK
    try {
      expect(await post("rename", { path: "draft.txt", name: "final.txt" })).toMatchObject({ status: 423, ...errors("busy") });
      expect(names()).not.toContain("final.txt");
    } finally {
      await held.close();
    }
    expect(read("draft.txt")).toBe("draft.txt");
  });

  it.each([true, false])("keeps a replacement saved before the old name could be removed (hard links %s)", async (links) => {
    put("draft.txt");
    put("replacement.txt", "late save");
    if (!links) vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no links"), { code: "ENOTSUP" }));
    vi.mocked(links ? unlink : rename).mockImplementationOnce(async () => {
      renameSync(join(root, "replacement.txt"), join(root, "final.txt"));
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    expect(await post("rename", { path: "draft.txt", name: "final.txt" })).toMatchObject({ status: 423, ...errors("busy") });
    expect(read("draft.txt")).toBe("draft.txt");
    expect(read("final.txt")).toBe("late save");
  });

  it("keeps both files when another program saves the new name during rename", async () => {
    put("draft.txt");
    disk.moving = (to) => writeFileSync(to, "late save", { flag: "wx" });
    onTestFinished(() => { disk.moving = undefined; });
    expect(await post("rename", { path: "draft.txt", name: "final.txt" })).toMatchObject({ status: 409, ...errors("exists") });
    expect(read("draft.txt")).toBe("draft.txt");
    expect(read("final.txt")).toBe("late save");
  });

  it("renames, a case-only change included, and keeps the pin on its folder", async () => {
    mkdirSync(join(DATA_DIR, "folders", "bot1"), { recursive: true });
    writeFileSync(join(DATA_DIR, "folders", "bot1", "pins.json"), JSON.stringify({ incoming: "5_작업공간/받은 자료" }));
    expect((await get("list")).body.pin).toBe("5_작업공간/받은 자료");
    expect(await post("rename", { path: "사건 총람.xlsx", name: "사건 목록.xlsx" })).toEqual({ status: 200, body: { path: "사건 목록.xlsx" } });
    put("a.pdf");
    expect(await post("rename", { path: "a.pdf", name: "A.pdf" })).toEqual({ status: 200, body: { path: "A.pdf" } });
    expect(names()).toContain("A.pdf");
    expect(names()).not.toContain("a.pdf");
    expect(await post("rename", { path: "5_작업공간", name: "5_작업" })).toMatchObject({ status: 200 });
    expect((await get("list")).body.pin).toBe("5_작업/받은 자료");
    expect(await post("move", { from: "5_작업/받은 자료", to: "3_증빙서류" })).toMatchObject({ status: 200 });
    expect((await get("list")).body.pin).toBe("3_증빙서류/받은 자료");
    removeTestData(join(root, "3_증빙서류", "받은 자료"));
    expect((await get("list")).body.pin).toBeNull();
  });

  it("never replaces a second file that differs only in case", async () => {
    put("a.pdf");
    put("A.pdf");
    // Most Windows folders hold one of the two, and the rename is allowed there.
    const both = names().filter(name => name.toLowerCase() === "a.pdf").length === 2;
    expect((await post("rename", { path: "a.pdf", name: "A.pdf" })).status).toBe(both ? 409 : 200);
    expect(names().filter(name => name.toLowerCase() === "a.pdf")).toHaveLength(both ? 2 : 1);
  });

  it("turns away invalid Windows names and names in use", async () => {
    put("a.pdf");
    const invalid = ["", " ", "x".repeat(256), "a<b", "a>b", "a:b", "a\"b", "a/b", "a\\b", "a|b", "a?b", "a*b", "a\u0001b", "name.", "name ", "CON", "con.pdf", "Prn.txt", "AUX", "nul.docx", "COM1", "com9.pdf", "LPT1", "lpt9.xlsx"];
    for (const name of process.platform === "win32" ? invalid : ["", ".", "..", "a/b", "a\0b", "x".repeat(256)]) {
      expect(await post("rename", { path: "a.pdf", name }), name).toMatchObject({ status: 400, ...errors("invalid") });
    }
    expect(await post("rename", { path: "a.pdf", name: "사건 총람.XLSX" })).toMatchObject({ status: 409, ...errors("exists") });
    expect(await post("rename", { path: "a.pdf", name: "COM10.pdf" })).toMatchObject({ status: 200 });
    expect(read("사건 총람.xlsx")).toBe("사건 총람.xlsx");
  });
});

describe("folders pane recycle bin", () => {
  it("restores older bin entries without a saved folder as before", async () => {
    const path = "사건 총람.xlsx";
    const { id } = (await post("delete", { path })).body;
    const bin = join(DATA_DIR, "folders", "bot1", "bin.json");
    const items = JSON.parse(readFileSync(bin, "utf8"));
    delete items[0].root;
    writeFileSync(bin, JSON.stringify(items));
    folder = outside;
    expect((await post("restore", { id })).status).toBe(200);
    expect(readFileSync(join(outside, path), "utf8")).toBe(path);
  });

  it("keeps a file in the bin until the bot returns to its original folder", async () => {
    const path = "사건 총람.xlsx";
    const { id } = (await post("delete", { path })).body;
    folder = outside;
    expect((await get("bin")).body.items).toMatchObject([{ id, gone: true }]);
    expect(await post("restore", { id })).toMatchObject({ status: 409, ...errors("gone") });
    expect(existsSync(join(outside, path))).toBe(false);
    folder = root;
    expect((await post("restore", { id })).status).toBe(200);
    expect(read(path)).toBe(path);
  });

  it("keeps deleted files visible when the project folder is cleared", async () => {
    const path = "사건 총람.xlsx";
    const deleted = await post("delete", { path });
    folder = null;
    expect((await get("bin")).body.items).toMatchObject([{ id: deleted.body.id, path, gone: true }]);
    expect((await get("list")).body.bin).toBe(1);
    expect((await post("restore", { id: deleted.body.id })).status).toBe(404);
    folder = root;
    expect((await post("restore", { id: deleted.body.id })).status).toBe(200);
    expect(read(path)).toBe(path);
  });

  it("takes only files, keeping their path and time, and restores them where they were", async () => {
    const path = "3_증빙서류/입금 내역/거래 명세서.pdf";
    const before = { hash: hash(join(root, path)), modified: statSync(join(root, path)).mtimeMs };
    expect(await post("delete", { path: "3_증빙서류" })).toMatchObject({ status: 400, ...errors("not a file") });
    const deleted = await post("delete", { path });
    expect(deleted.status).toBe(200);
    expect(existsSync(join(root, path))).toBe(false);
    expect(existsSync(join(DATA_DIR, "folders", "bot1", "bin", deleted.body.id))).toBe(true);
    expect((await get("list")).body.bin).toBe(1);
    expect((await get("bin")).body.items).toEqual([{ id: deleted.body.id, path, size: Buffer.byteLength(path), modified: Math.floor(before.modified), deleted: expect.any(Number), gone: false }]);
    expect(await post("restore", { id: deleted.body.id })).toEqual({ status: 200, body: { path } });
    expect(hash(join(root, path))).toBe(before.hash);
    expect(statSync(join(root, path)).mtimeMs).toBe(before.modified);
    expect((await get("bin")).body.items).toEqual([]);
  });

  it("copies, checks and only then removes when the bin is on another drive", async () => {
    const path = "사건 총람.xlsx";
    const before = { hash: hash(join(root, path)), modified: Math.floor(statSync(join(root, path)).mtimeMs) };
    disk.otherDrive = true;
    disk.badCopy = true;
    expect(await post("delete", { path })).toMatchObject({ status: 503, ...errors("verify") });
    expect(hash(join(root, path))).toBe(before.hash);
    expect((await get("bin")).body.items).toEqual([]);
    disk.badCopy = false;
    const deleted = await post("delete", { path });
    expect(deleted.status).toBe(200);
    expect(existsSync(join(root, path))).toBe(false);
    expect(await post("restore", { id: deleted.body.id })).toMatchObject({ status: 200 });
    expect(hash(join(root, path))).toBe(before.hash);
    expect(Math.floor(statSync(join(root, path)).mtimeMs)).toBe(before.modified);
    expect(readdirSync(join(DATA_DIR, "folders", "bot1", "bin"))).toEqual([]);
  });

  it("brings a file back from another drive while a scanner holds every new file", async () => {
    disk.otherDrive = true;
    const { id } = (await post("delete", { path: "사건 총람.xlsx" })).body;
    vi.mocked(unlink).mockImplementation(async (path) => {
      if (path === join(root, "사건 총람.xlsx")) throw Object.assign(new Error("held"), { code: "EBUSY" });
      unlinkSync(path);
    });
    onTestFinished(() => { vi.mocked(unlink).mockReset(); });
    expect(await post("restore", { id })).toMatchObject({ status: 200 });
    expect(read("사건 총람.xlsx")).toBe("사건 총람.xlsx");
  });

  it("keeps an item in the bin while its name is taken or its folder is gone", async () => {
    const taken = await post("delete", { path: "사건 총람.xlsx" });
    put("사건 총람.xlsx", "new");
    expect(await post("restore", { id: taken.body.id })).toMatchObject({ status: 409, ...errors("exists") });
    expect(read("사건 총람.xlsx")).toBe("new");
    const gone = await post("delete", { path: "3_증빙서류/입금 내역/거래 명세서.pdf" });
    removeTestData(join(root, "3_증빙서류"));
    expect((await get("bin")).body.items.find((item) => item.id === gone.body.id)).toMatchObject({ gone: true });
    expect(await post("restore", { id: gone.body.id })).toMatchObject({ status: 409, ...errors("gone") });
    expect((await get("bin")).body.items).toHaveLength(2);
  });
});

it("tells what came, went, got another name or grew, and nothing of git's own folder", async () => {
  put("a/b/plan.txt", "1");
  put(".git/HEAD");
  const stream = await openSse(`${base}/live`);
  onTestFinished(stream.close);
  const named = (path: string) => stream.until((news) => news?.folders.includes(path));
  put("a/b/new.txt");
  await named("a/b");
  put(".git/index");
  renameSync(join(root, "a"), join(root, "z"));
  await named("");
  put("z/b/plan.txt", "1, 2, 3");
  await stream.until((news) => news?.rows.some((row: { folder: string; entry: { name: string; size: number } }) => row.folder === "z/b" && row.entry.name === "plan.txt" && row.entry.size === 7));
  unlinkSync(join(root, "z/b/plan.txt"));
  await named("z/b");
  expect(JSON.stringify(stream.frames)).not.toContain(".git");
});

it("tells a tab nothing more once the folder went while a name was being read", async () => {
  onTestFinished(() => { disk.looked = undefined; });
  let asked!: () => void, answer!: () => void;
  const reading = new Promise<void>((done) => { asked = done; });
  const held = new Promise<void>((done) => { answer = done; });
  disk.looked = (path) => {
    if (basename(path) !== "late.txt") return;
    asked();
    return held;
  };
  // Without a socket the answer stays ended but not yet gone, as it does for a slow reader.
  const req = new IncomingMessage(new Socket());
  req.method = "GET";
  const res = new ServerResponse(req);
  const write = vi.spyOn(res, "write");
  const ended = new Promise<void>((done) => {
    const end = res.end.bind(res);
    res.end = () => { end(); done(); return res; };
  });
  await pane.handle(req, res, "bot1", "live", new URL("http://127.0.0.1/live"));
  put("late.txt");
  await reading;
  removeTestData(join(home, "cases"));
  await ended;
  write.mockClear();
  answer();
  await new Promise((done) => setImmediate(done));
  expect(write).not.toHaveBeenCalled();
});

it("names no more than it must when a whole tree lands at once", async () => {
  put("a.txt");
  const stream = await openSse(`${base}/live`);
  onTestFinished(stream.close);
  for (let n = 0; n < 400; n++) put(`many/${n}/x.txt`);
  await stream.until((news) => news === null || news.folders.length > 0);
  put("end/last.txt");
  await stream.until((news) => news === null || news.folders.includes("end"));
  for (const news of stream.frames) expect(news === null || news.folders.length <= 64 && news.rows.length <= 64).toBe(true);
});
