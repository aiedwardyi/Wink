import { createServer, type Server } from "node:http";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { renameRetrying } from "./atomic.ts";
import { createMapPane, type MapPaneRecord } from "./map-pane.ts";
import { insideFolder, TEXT_MAX } from "./map-save.ts";
import { listenLocal } from "./phone-relay/testing/net.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const disk = vi.hoisted(() => ({ sync: vi.fn(), read: vi.fn(), backup: vi.fn(), write: vi.fn(), flush: vi.fn(), sending: new Array<{ destroyed: boolean }>() }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readSync: (...args: Parameters<typeof fs.readSync>) => { disk.sync(); disk.read(); return fs.readSync(...args); },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => { disk.sync(); fs.writeFileSync(...args); },
    createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
      const stream = fs.createReadStream(...args);
      disk.sending.push(stream);
      return stream;
    },
  };
});

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args);
      if (String(args[0]).endsWith(".bak")) disk.backup();
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const read = file.read.bind(file);
      const write = file.write.bind(file);
      const sync = file.sync.bind(file);
      vi.spyOn(file, "read").mockImplementation((...args) => { disk.read(); return read(...args); });
      vi.spyOn(file, "write").mockImplementation((...args) => { disk.write(); return write(...args); });
      vi.spyOn(file, "sync").mockImplementation(() => { disk.flush(); return sync(); });
      return file;
    },
  };
});

const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  disk.backup.mockReset();
  disk.write.mockReset();
  disk.flush.mockReset();
  disk.sending = [];
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }
  for (const root of roots.splice(0)) await removeTempDir(root);
});

function folder() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "wink-map-save-")));
  roots.push(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "app.ts"), "const title = 1;\n");
  return root;
}

async function serve(cwd: string, local = true, host?: string) {
  const panes: MapPaneRecord[] = [{ sessionId: "pane-a", cwd, label: "ALPHA", host }];
  let changed = () => {};
  const feature = createMapPane({ panes: async () => [...panes], subscribe: (_bot, listener) => { changed = listener; return () => {}; } });
  let answered: Promise<unknown> = Promise.resolve();
  const server = createServer((req, res) => {
    if (req.headers["x-left"]) res.destroy();
    const url = new URL(req.url!, "http://localhost");
    answered = feature.handle(req, res, "bot", url.pathname.slice(1), url, local && !req.headers["x-phone"]);
    answered.catch((error: { status?: number }) => { if (!res.headersSent) res.writeHead(error.status ?? 500); res.end(); });
  });
  servers.push(server);
  const base = `http://127.0.0.1:${await listenLocal(server)}`;
  const stream = async () => {
    const abort = new AbortController();
    const reader = (await fetch(`${base}/live`, { signal: abort.signal })).body!.getReader();
    let seen = "";
    const until = async (text: string) => {
      while (!seen.includes(text)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`Stream ended before ${text}`);
        seen += new TextDecoder().decode(value);
      }
    };
    try { await until("pane-a"); }
    catch (error) { abort.abort(); throw error; }
    return { until, close: () => abort.abort() };
  };
  // a save reaches only a worker some stream has shown
  (await stream()).close();
  const leave = async () => {
    const open = await stream();
    panes.length = 0;
    changed();
    await open.until('"workers":[]');
    open.close();
  };
  const at = (path: string, extra = "") => `${base}/raw?worker=pane-a&path=${encodeURIComponent(path)}${extra}`;
  const read = async (path = "src/app.ts", headers: Record<string, string> = {}) => {
    const res = await fetch(at(path), { headers });
    return { status: res.status, text: await res.text(), revision: res.headers.get("etag")?.replaceAll('"', ""), file: res.headers.get("x-file-path") };
  };
  const save = async (text: string, baseRevision: string | undefined, path = "src/app.ts", extra = "") => {
    const res = await fetch(at(path, extra), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, baseRevision }) });
    return { status: res.status, body: await res.json().catch(() => null) as { ok?: boolean; error?: string; text?: string; revision?: string } | null };
  };
  return { base, read, save, leave, answered: () => answered };
}

it("checks an unchanged Code file without reading its contents", async () => {
  const root = folder();
  const path = join(root, "src", "app.ts");
  writeFileSync(path, "a".repeat(850_000));
  const { read } = await serve(root);
  const headers = { "if-none-match": `"${(await read()).revision}"` };
  disk.read.mockClear();
  expect((await read("src/app.ts", headers)).status).toBe(304);
  expect(disk.read).not.toHaveBeenCalled();
  writeFileSync(path, "b".repeat(850_000));
  expect((await read("src/app.ts", headers)).status).toBe(200);
  expect(disk.read).toHaveBeenCalled();
});

it("reads and saves Code files without synchronous disk I/O", async () => {
  const { read, save } = await serve(folder());
  disk.sync.mockClear();
  expect((await save("mine", (await read()).revision)).status).toBe(200);
  expect(disk.sync).not.toHaveBeenCalled();
});

it("only lets one simultaneous save replace the version both opened", async () => {
  const { read, save } = await serve(folder());
  const { revision } = await read();
  const results = await Promise.all([save("one", revision), save("two", revision)]);
  expect(results.map(result => result.status).sort()).toEqual([200, 409]);
  expect(results.find(result => result.status === 409)?.body?.text).toBe((await read()).text);
});

it("rejects a save after a directory junction switches to an identical file", async () => {
  const root = folder();
  const link = join(root, "current");
  const { read, save } = await serve(root);
  symlinkSync(join(root, "src"), link, "junction");
  const opened = await read("current/app.ts");
  expect(opened.revision).toBe((await read()).revision);
  mkdirSync(join(root, "other"));
  writeFileSync(join(root, "other", "app.ts"), opened.text);
  unlinkSync(link);
  symlinkSync(join(root, "other"), link, "junction");
  const result = await save("mine", opened.revision, "current/app.ts");
  expect(result).toMatchObject({ status: 409, body: { text: opened.text, revision: (await read("other/app.ts")).revision } });
  expect((await read("current/app.ts")).text).toBe(opened.text);
});

it("saves over the version it opened and answers with the next one", async () => {
  const root = folder();
  const path = join(root, "src", "app.ts");
  const { ino } = statSync(path, { bigint: true });
  const { read, save } = await serve(root);
  const opened = await read();
  expect(opened).toMatchObject({ status: 200, text: "const title = 1;\n", file: encodeURIComponent(path) });
  const saved = await save("const title = 2;\n", opened.revision);
  expect(saved).toEqual({ status: 200, body: { ok: true, revision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect(readFileSync(path, "utf8")).toBe("const title = 2;\n");
  // the file itself, not a copy renamed over it
  expect(statSync(path, { bigint: true }).ino).toBe(ino);
  disk.read.mockClear();
  expect((await read("src/app.ts", { "if-none-match": `"${saved.body!.revision}"` })).status).toBe(304);
  expect(disk.read).not.toHaveBeenCalled();
  expect(await read()).toMatchObject({ text: "const title = 2;\n", revision: saved.body!.revision });
  expect((await save("const title = 3;\n", saved.body!.revision)).status).toBe(200);
  expect(readdirSync(join(root, "src"))).toEqual(["app.ts"]);
});

it("refuses a save from an older version with the newer text, and writes nothing", async () => {
  const root = folder();
  const { read, save } = await serve(root);
  const { revision } = await read();
  writeFileSync(join(root, "src", "app.ts"), "const title = 'bot';\n");
  const refused = await save("const title = 'mine';\n", revision);
  expect(refused).toEqual({ status: 409, body: { error: "conflict", text: "const title = 'bot';\n", revision: (await read()).revision } });
  expect(readFileSync(join(root, "src", "app.ts"), "utf8")).toBe("const title = 'bot';\n");
  expect(disk.write).not.toHaveBeenCalled();
  expect((await save("const title = 'mine';\n", refused.body!.revision)).status).toBe(200);
});

it("keeps a change that lands while the recovery copy is written", async () => {
  const root = folder();
  const { read, save } = await serve(root);
  const path = join(root, "src", "app.ts");
  const { revision } = await read();
  disk.backup.mockImplementationOnce(() => writeFileSync(path, "newer"));
  expect(await save("mine", revision)).toMatchObject({ status: 409, body: { text: "newer" } });
  expect(readFileSync(path, "utf8")).toBe("newer");
  expect(disk.write).not.toHaveBeenCalled();
});

it("saves a file something has open, and waits for nothing", async () => {
  const root = folder();
  const path = join(root, "src", "app.ts");
  const { read, save } = await serve(root);
  const { revision } = await read();
  const open = openSync(path, "r");
  const waits = vi.spyOn(Atomics, "wait");
  try {
    expect((await save("mine\n", revision)).status).toBe(200);
    expect(readFileSync(path, "utf8")).toBe("mine\n");
    expect(waits).not.toHaveBeenCalled();
  } finally {
    waits.mockRestore();
    closeSync(open);
  }
});

it.each([
  ["in place", (path: string) => writeFileSync(path, "bot\n")],
  ["as a file of its own", (path: string) => { renameRetrying(path, `${path}.old`); writeFileSync(path, "bot\n"); }],
])("answers with a newer version that lands %s while it saves, and leaves it there", async (_how, land) => {
  const root = folder();
  const path = join(root, "src", "app.ts");
  const { read, save } = await serve(root);
  const { revision } = await read();
  disk.flush.mockImplementationOnce(() => land(path));
  expect(await save("mine\n", revision)).toMatchObject({ status: 409, body: { error: "conflict", text: "bot\n" } });
  expect(readFileSync(path, "utf8")).toBe("bot\n");
});

it("answers 404 for a file deleted while it saves, and does not bring it back", async () => {
  const root = folder();
  const path = join(root, "src", "app.ts");
  const { read, save } = await serve(root);
  const { revision } = await read();
  disk.flush.mockImplementationOnce(() => rmSync(path));
  expect((await save("mine\n", revision)).status).toBe(404);
  expect(readdirSync(join(root, "src"))).toEqual([]);
});

it("puts the old text back when the disk fills up half way", async () => {
  const root = folder();
  const path = join(root, "src", "app.ts");
  const { read, save } = await serve(root);
  const { revision } = await read();
  disk.write.mockImplementationOnce(() => {
    writeFileSync(path, "half", { flag: "r+" });
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  expect((await save("half of mine\n", revision)).status).toBe(500);
  expect(readFileSync(path, "utf8")).toBe("const title = 1;\n");
});

it("keeps a recoverable original when the write and restoration both fail", async () => {
  const root = folder();
  const { read, save } = await serve(root);
  const { revision } = await read();
  disk.write.mockImplementation(() => { throw new Error("full"); });
  expect((await save("mine", revision)).status).toBe(500);
  const backup = readdirSync(join(root, "src")).find(name => name.endsWith(".bak"));
  expect(readFileSync(join(root, "src", backup!), "utf8")).toBe("const title = 1;\n");
});

it("edits an ordinary file whose name starts with two dots", async () => {
  const root = folder();
  writeFileSync(join(root, "..notes.txt"), "one");
  const { read, save } = await serve(root);
  const { revision } = await read("..notes.txt");
  expect((await save("two", revision, "..notes.txt")).status).toBe(200);
});

it("opens nothing for a reader that left before its answer", async () => {
  const root = folder();
  writeFileSync(join(root, "a.png"), "x");
  const { read, answered } = await serve(root);
  await expect(read("a.png", { "x-left": "1" })).rejects.toThrow();
  await answered();
  expect(disk.sending).toEqual([]);
});

it("closes a file it is still sending once the reader leaves", async () => {
  const root = folder();
  writeFileSync(join(root, "big.log"), "");
  truncateSync(join(root, "big.log"), 64_000_000);
  const { base } = await serve(root);
  const reader = new AbortController();
  const res = await fetch(`${base}/raw?worker=pane-a&path=big.log`, { signal: reader.signal });
  await res.body!.getReader().read();
  reader.abort();
  await vi.waitFor(() => expect(disk.sending).toMatchObject([{ destroyed: true }]), { timeout: 10_000 });
});

it("keeps a byte order mark, its line ends and the file's own mode", async () => {
  const root = folder();
  const path = join(root, "src", "run.sh");
  writeFileSync(path, "\ufeffone\r\ntwo\n");
  chmodSync(path, 0o775);
  const { mode } = statSync(path);
  const { read, save } = await serve(root);
  expect((await save("\ufeffone\r\nthree\n", (await read("src/run.sh")).revision, "src/run.sh")).status).toBe(200);
  expect(readFileSync(path, "utf8")).toBe("\ufeffone\r\nthree\n");
  expect(statSync(path).mode).toBe(mode);
});

it.skipIf(process.getuid?.() === 0)("leaves a read-only file as it is", async () => {
  const root = folder();
  const path = join(root, "src", "app.ts");
  const { read, save } = await serve(root);
  const { revision } = await read();
  chmodSync(path, 0o444);
  expect((await save("mine\n", revision)).status).toBe(403);
  chmodSync(path, 0o644);
  expect(readFileSync(path, "utf8")).toBe("const title = 1;\n");
  expect(disk.write).not.toHaveBeenCalled();
});

it("gives no revision for what the tab cannot edit, and never saves over it", async () => {
  const root = folder();
  writeFileSync(join(root, "big.log"), "x".repeat(TEXT_MAX + 1));
  writeFileSync(join(root, "photo.bin"), Buffer.from([1, 0, 2]));
  writeFileSync(join(root, "latin.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  const { read, save } = await serve(root);
  for (const path of ["big.log", "photo.bin", "latin.txt"]) {
    expect(await read(path)).toMatchObject({ status: 200, revision: undefined });
    const before = readFileSync(join(root, path));
    expect((await save("mine\n", "a".repeat(64), path)).status).toBe(415);
    expect(readFileSync(join(root, path)).equals(before)).toBe(true);
  }
  const { revision } = await read();
  expect((await save("x".repeat(TEXT_MAX + 1), revision)).status).toBe(413);
  expect((await save("a\0b", revision)).status).toBe(400);
  expect((await save("mine\n", undefined)).status).toBe(400);
  expect(readFileSync(join(root, "src", "app.ts"), "utf8")).toBe("const title = 1;\n");
  // JSON writes each of these as six bytes
  expect((await save("\u0001".repeat(TEXT_MAX), revision)).status).toBe(200);
});

it("saves only for the desktop app, and only what the worker's folder holds", async () => {
  const root = folder();
  const outside = folder();
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git", "config"), "x");
  mkdirSync(join(root, "sub", ".git"), { recursive: true });
  writeFileSync(join(root, "sub", ".git", "config"), "x");
  symlinkSync(join(outside, "src"), join(root, "out"), "junction");
  const away = await serve(root, false);
  const opened = await away.read();
  expect(opened.file).toBeNull();
  expect((await away.save("mine\n", opened.revision)).status).toBe(403);
  const { read, save } = await serve(root);
  const { revision } = await read();
  for (const path of ["", "src", "missing.ts", "../x.ts", join(outside, "src", "app.ts"), "out/app.ts", ".git/config", "sub/.git/config"]) expect((await save("mine\n", revision, path)).status).toBe(404);
  expect((await save("mine\n", revision, "src/app.ts", "&sha=abcdef1")).status).toBe(405);
  expect((await fetch(`${(await serve(root)).base}/repo?worker=pane-a`, { method: "PUT" })).status).toBe(405);
  for (const file of [join(root, "src", "app.ts"), join(outside, "src", "app.ts")]) expect(readFileSync(file, "utf8")).toBe("const title = 1;\n");
});

it("keeps a file open after its worker leaves, for the desktop app only", async () => {
  const root = folder();
  const { read, save, leave } = await serve(root);
  const { revision } = await read();
  await leave();
  expect(await read()).toMatchObject({ status: 200, revision });
  expect((await read("src/app.ts", { "x-phone": "1" })).status).toBe(404);
  expect((await save("mine\n", revision)).status).toBe(200);
  expect(readFileSync(join(root, "src", "app.ts"), "utf8")).toBe("mine\n");
});

it("has no file here for a worker on another PC", async () => {
  const { read, save } = await serve(folder(), true, "mac");
  expect((await read("package.json")).status).toBe(404);
  expect((await save("mine\n", "a".repeat(64), "package.json")).status).toBe(404);
});

it("saves through a linked folder, as a Mac's /var is, onto the real file", async () => {
  const root = folder();
  const link = `${root}-link`;
  roots.push(link);
  symlinkSync(root, link, "junction");
  const { read, save } = await serve(link);
  const opened = await read();
  expect(opened.file).toBe(encodeURIComponent(join(root, "src", "app.ts")));
  expect((await save("mine\n", opened.revision)).status).toBe(200);
  expect(readFileSync(join(root, "src", "app.ts"), "utf8")).toBe("mine\n");
  expect(existsSync(link)).toBe(true);
});

it.runIf(process.platform === "win32")("saves by a Windows path, whichever slash or case names it", async () => {
  const root = folder();
  const { read, save } = await serve(root.toUpperCase());
  const { revision } = await read("SRC\\App.ts");
  const next = await save("two\n", revision, "src\\app.ts");
  expect(next.status).toBe(200);
  expect((await save("three\n", next.body!.revision, "SRC/APP.TS")).status).toBe(200);
  expect(readFileSync(join(root, "src", "app.ts"), "utf8")).toBe("three\n");
  expect(readdirSync(join(root, "src"))).toEqual(["app.ts"]);
});

it.each([
  ["Windows", win32, "C:\\work\\repo", ["C:\\work\\repo\\src\\app.ts", "c:\\WORK\\repo\\.gitignore"], ["C:\\work\\repo", "C:\\work\\repo-two\\app.ts", "C:\\work\\app.ts", "D:\\work\\repo\\app.ts", "\\\\host\\share\\app.ts", "C:\\work\\repo\\.GIT\\hooks\\post-commit", "C:\\work\\repo\\sub\\.git\\config"]],
  ["Mac", posix, "/Users/me/repo", ["/Users/me/repo/src/app.ts", "/Users/me/repo/.gitignore"], ["/Users/me/repo", "/Users/me/repo-two/app.ts", "/Users/me/app.ts", "/private/var/app.ts", "/Users/me/repo/.git/hooks/post-commit", "/Users/me/repo/sub/.git/config"]],
])("tells a file inside the folder from one outside it on %s paths", (_os, paths, root, inside, outside) => {
  for (const real of inside) expect([real, insideFolder(root, real, paths)]).toEqual([real, true]);
  for (const real of outside) expect([real, insideFolder(root, real, paths)]).toEqual([real, false]);
});
