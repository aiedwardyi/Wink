// attachments.ts: save + read-back, the mime allowlist, size ceiling, and
// the name-lock that keeps the serving route inside the attachments dir.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { removeTestData, testHome } from "./testing/test-home.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn(actual.realpathSync.native) }),
    statSync: vi.fn(actual.statSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

// The module reads DATA_DIR at import time, so the env var must be set
// before the import is evaluated.
const DATA_ROOT = mkdtempSync(join(testHome(), "omb-attachments-"));
process.env.OMB_DATA_DIR = join(DATA_ROOT, "data");

const { ATTACHMENTS_DIR, IMAGE_MAX_BYTES, extensionForMime, importLocalImage, readAttachment, receiveAttachment, saveImage, sharableLocalFile, sniffImageMime } = await import("./attachments.ts");

function uploadRequest(name: string | undefined, chunks: Buffer[], mime = "application/octet-stream") {
  const req = new IncomingMessage(new Socket());
  req.headers["content-type"] = mime;
  if (name !== undefined) req.headers["x-attachment-name"] = encodeURIComponent(name);
  const saved = receiveAttachment(req);
  for (const chunk of chunks) req.emit("data", chunk);
  req.emit("end");
  return saved;
}

describe("document uploads", () => {
  afterEach(() => {
    removeTestData(ATTACHMENTS_DIR);
  });

  it.each(["pdf", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "txt", "md", "csv", "json"])("stores .%s bytes under a random name", async (ext) => {
    const saved = await uploadRequest(`윙크.${ext}`, [Buffer.from("document")]);
    const second = await uploadRequest(`윙크.${ext}`, [Buffer.from("document")]);
    expect(dirname(saved.path)).toBe(ATTACHMENTS_DIR);
    expect(basename(saved.path)).toMatch(new RegExp(`^[a-f0-9-]{36}\\.${ext}$`));
    expect(saved.path).not.toBe(second.path);
    expect(saved).toMatchObject({ name: `윙크.${ext}`, bytes: 8 });
    expect(readFileSync(saved.path).toString()).toBe("document");
    expect(readAttachment(basename(saved.path))).toBeNull();
  });

  it("neutralizes traversal and control characters in display metadata", async () => {
    const saved = await uploadRequest("../../private\\윙크\r\n.docx", [Buffer.from("doc")]);
    expect(saved.name).toBe("윙크.docx");
    expect(dirname(saved.path)).toBe(ATTACHMENTS_DIR);
    expect(basename(saved.path)).toMatch(/^[a-f0-9-]{36}\.docx$/);
  });

  it("keeps uploaded mixed-case document paths readable after a switch", async () => {
    const { storedAttachment } = await import("./attachments.ts");
    const saved = await uploadRequest("report.PdF", [Buffer.from("document")]);
    expect(storedAttachment(saved.path)).toBe(true);
    expect(storedAttachment(saved.path + ".exe")).toBe(false);
  });

  it("accepts 25 MB and rejects a stream over the limit with status 413", async () => {
    const bytes = Buffer.alloc(25 * 1024 * 1024);
    expect((await uploadRequest("limit.PDF", [bytes])).bytes).toBe(bytes.length);
    await expect(uploadRequest("big.pdf", [bytes, Buffer.from("x")])).rejects.toMatchObject({ status: 413, message: expect.stringContaining("exceeds") });
  });

  it.each(["run.exe", "run.docx.exe", "page.html", "image.svg", "file", "file.pdf:run.exe"])("rejects %s", async (name) => {
    await expect(uploadRequest(name, [Buffer.from("x")])).rejects.toMatchObject({ status: 400 });
  });

  it("preserves the image limit and rejects empty documents and missing names", async () => {
    await expect(uploadRequest("empty.txt", [])).rejects.toMatchObject({ status: 400 });
    await expect(uploadRequest(undefined, [Buffer.from("x")], "text/plain")).rejects.toMatchObject({ status: 400 });
    await expect(uploadRequest(undefined, [Buffer.alloc(IMAGE_MAX_BYTES + 1)], "image/png")).rejects.toMatchObject({ status: 413 });
    const image = await uploadRequest(undefined, [Buffer.from("png")], "image/png");
    expect(image.mime).toBe("image/png");
    expect(readAttachment(basename(image.path))?.bytes.toString()).toBe("png");
  });
});

describe("extensionForMime", () => {
  it("maps the accepted image mimes to extensions", () => {
    expect(extensionForMime("image/png")).toBe(".png");
    expect(extensionForMime("image/jpeg")).toBe(".jpg");
    expect(extensionForMime("image/gif")).toBe(".gif");
    expect(extensionForMime("image/webp")).toBe(".webp");
  });

  it("tolerates parameters and casing", () => {
    expect(extensionForMime("Image/PNG; charset=binary")).toBe(".png");
    expect(extensionForMime("  image/webp  ")).toBe(".webp");
  });

  it("refuses everything else — including svg, which executes script", () => {
    expect(extensionForMime("image/svg+xml")).toBeNull();
    expect(extensionForMime("text/plain")).toBeNull();
    expect(extensionForMime(undefined)).toBeNull();
  });
});

describe("saveImage", () => {
  beforeEach(() => {
    removeTestData(ATTACHMENTS_DIR);
  });
  afterEach(() => {
    removeTestData(ATTACHMENTS_DIR);
  });

  it("persists bytes under the attachments dir with a generated name", () => {
    const saved = saveImage(Buffer.from("png-bytes"), "image/png");
    expect(saved.path.startsWith(ATTACHMENTS_DIR)).toBe(true);
    expect(saved.path.endsWith(".png")).toBe(true);
    expect(saved.bytes).toBe(9);
    expect(saved.mime).toBe("image/png");
  });

  it.skipIf(process.platform === "win32")("POSIX: keeps the attachment and its directory private", () => {
    const saved = saveImage(Buffer.from("png-bytes"), "image/png");
    expect(statSync(ATTACHMENTS_DIR).mode & 0o777).toBe(0o700);
    expect(statSync(saved.path).mode & 0o777).toBe(0o600);
  });

  it("round-trips through readAttachment with the right mime", () => {
    const saved = saveImage(Buffer.from("gif!"), "image/gif");
    const name = saved.path.split(/[\\/]/).pop()!;
    const back = readAttachment(name);
    expect(back?.bytes.toString()).toBe("gif!");
    expect(back?.mime).toBe("image/gif");
  });

  it("rejects unsupported mimes, empty bodies, and oversize bodies", () => {
    expect(() => saveImage(Buffer.from("x"), "image/svg+xml")).toThrow(/unsupported image type/);
    expect(() => saveImage(Buffer.alloc(0), "image/png")).toThrow(/empty/);
    expect(() => saveImage(Buffer.alloc(IMAGE_MAX_BYTES + 1), "image/png")).toThrow(/exceeds/);
  });
});

describe("readAttachment name lock", () => {
  beforeEach(() => {
    removeTestData(ATTACHMENTS_DIR);
  });
  afterEach(() => {
    removeTestData(ATTACHMENTS_DIR);
  });

  it("refuses traversal, dotfiles, and names the saver never writes", () => {
    expect(readAttachment("..%2F..%2Fconfig.json")).toBeNull();
    expect(readAttachment(".env")).toBeNull();
    expect(readAttachment("a/b.png")).toBeNull();
    expect(readAttachment("no-extension")).toBeNull();
    expect(readAttachment("uuid.jpeg")).toBeNull(); // saved as .jpg
  });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);

describe("sniffImageMime", () => {
  it("reads the format from magic bytes", () => {
    expect(sniffImageMime(PNG)).toBe("image/png");
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(Buffer.from("GIF89a..."))).toBe("image/gif");
    expect(sniffImageMime(Buffer.from("RIFF....WEBPVP8 "))).toBe("image/webp");
  });

  it("refuses text and svg", () => {
    expect(sniffImageMime(Buffer.from("not an image"))).toBeNull();
    expect(sniffImageMime(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImageMime(Buffer.alloc(0))).toBeNull();
  });
});

describe("importLocalImage", () => {
  const src = join(DATA_ROOT, "src");
  const outside = join(DATA_ROOT, "outside");
  const roots = [src];
  beforeEach(() => {
    removeTestData(ATTACHMENTS_DIR);
    mkdirSync(src, { recursive: true });
    mkdirSync(outside, { recursive: true });
  });
  afterEach(() => {
    removeTestData(ATTACHMENTS_DIR);
    removeTestData(src);
    removeTestData(outside);
  });

  it("copies a real PNG into the store under a generated name", () => {
    const file = join(src, "mockup.png");
    writeFileSync(file, PNG);
    const saved = importLocalImage(file, roots);
    expect(saved.mime).toBe("image/png");
    expect(saved.path.startsWith(ATTACHMENTS_DIR)).toBe(true);
    expect(saved.name).not.toContain("mockup");
    expect(readAttachment(saved.name)?.bytes.equals(PNG)).toBe(true);
  });

  it("accepts a file nested inside any allowed root", () => {
    mkdirSync(join(outside, "shots"), { recursive: true });
    const file = join(outside, "shots", "a.png");
    writeFileSync(file, PNG);
    expect(importLocalImage(file, [src, outside]).mime).toBe("image/png");
  });

  it("stores by sniffed format, not by extension", () => {
    const file = join(src, "shot.jpg");
    writeFileSync(file, PNG);
    expect(importLocalImage(file, roots).name.endsWith(".png")).toBe(true);
  });

  it("rejects a text file named .png", () => {
    const file = join(src, "fake.png");
    writeFileSync(file, "hello");
    expect(() => importLocalImage(file, roots)).toThrow(/not a PNG, JPEG, GIF, or WebP/);
  });

  it("rejects missing, relative, directory, empty, and oversized paths", () => {
    expect(() => importLocalImage(join(src, "nope.png"), roots)).toThrow(/file not found/);
    expect(() => importLocalImage("mockup.png", roots)).toThrow(/absolute/);
    expect(() => importLocalImage(src, roots)).toThrow(/regular file/);
    const empty = join(src, "empty.png");
    writeFileSync(empty, "");
    expect(() => importLocalImage(empty, roots)).toThrow(/empty/);
    const big = join(src, "big.png");
    writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(IMAGE_MAX_BYTES)]));
    expect(() => importLocalImage(big, roots)).toThrow(/exceeds/);
  });

  it("rejects UNC and device paths before touching the filesystem", () => {
    const calls = [fs.realpathSync, fs.realpathSync.native, fs.statSync, fs.readFileSync].map((fn) => vi.mocked(fn));
    for (const path of ["\\\\server\\share\\a.png", "//server/share/a.png", "\\\\?\\C:\\a.png", "\\\\.\\C:\\a.png"]) {
      calls.forEach((fn) => fn.mockClear());
      expect(() => importLocalImage(path, roots)).toThrow(expect.objectContaining({ status: 403 }));
      calls.forEach((fn) => expect(fn).not.toHaveBeenCalled());
    }
  });

  it("accepts an outside image on Auto while still checking local paths and image contents", () => {
    const file = join(outside, "preview.png");
    writeFileSync(file, PNG);
    expect(importLocalImage(file, "any-local").mime).toBe("image/png");
    expect(() => importLocalImage(file, roots)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => importLocalImage("//server/share/file.png", "any-local")).toThrow(expect.objectContaining({ status: 403 }));
    writeFileSync(file, "not an image");
    expect(() => importLocalImage(file, "any-local")).toThrow(/not a PNG/);
  });

  it("rejects a file outside every root with a 403 that says where to save", () => {
    const file = join(outside, "private.png");
    writeFileSync(file, PNG);
    expect(() => importLocalImage(file, roots)).toThrow(
      expect.objectContaining({ status: 403, message: expect.stringContaining("project or workspace folder") }),
    );
    expect(() => importLocalImage(file, roots)).toThrow(roots.join(", "));
    expect(() => importLocalImage(file, roots)).toThrow(file);
    expect(() => importLocalImage(file, [])).toThrow(expect.objectContaining({ status: 403 }));
  });

  it("names the submitted path in missing and relative path errors", () => {
    const missing = join(src, "nope.png");
    expect(() => importLocalImage(missing, roots)).toThrow(`${missing}: file not found`);
    expect(() => importLocalImage("mockup.png", roots)).toThrow("mockup.png");
    expect(() => importLocalImage("mockup.png", roots)).toThrow(roots.join(", "));
  });

  it("rejects a link inside a root that resolves outside it", () => {
    writeFileSync(join(outside, "private.png"), PNG);
    symlinkSync(outside, join(src, "escape"), "junction");
    expect(() => importLocalImage(join(src, "escape", "private.png"), roots)).toThrow(
      expect.objectContaining({ status: 403 }),
    );
  });
});

describe("sharableLocalFile", () => {
  const project = join(DATA_ROOT, "project");
  beforeEach(() => mkdirSync(join(project, ".secretdir"), { recursive: true }));
  afterEach(() => removeTestData(project));
  const shortName = (dir: string, name: string) => execFileSync("cmd.exe", ["/d", "/c", "dir", "/x", "/a"], { cwd: dir, encoding: "utf8", windowsHide: true })
    .split(/\r?\n/).find((line) => line.trim().endsWith(` ${name}`))?.match(/\s(\S*~\d+\S*)\s+\S+$/)?.[1];

  it.runIf(process.platform === "win32")("refuses dot files named by their Windows short names", (context) => {
    writeFileSync(join(project, ".env"), "SECRET=1");
    writeFileSync(join(project, ".secretdir", "credentials.json"), "{}");
    writeFileSync(join(project, "notes.txt"), "ok");
    const env = shortName(project, ".env");
    const dir = shortName(project, ".secretdir");
    const creds = shortName(join(project, ".secretdir"), "credentials.json");
    if (!env || !dir || !creds) return context.skip();
    expect(sharableLocalFile(join(project, "notes.txt"), [project]).size).toBe(2);
    for (const path of [join(project, env), join(project, dir, creds)]) {
      expect(() => sharableLocalFile(path, [project]), path).toThrow(expect.objectContaining({ status: 403 }));
    }
  });
});

describe("show-image route", () => {
  const indexSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8").replace(/\r\n/g, "\n");
  const internalSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "internal-routes.ts"), "utf8");
  const route = internalSource.slice(internalSource.indexOf("showImage: async ("), internalSource.indexOf("generateImage: async ("));

  it("publishes into the sender's own thread as a screen message", () => {
    expect(route).toContain("connectorThread(from.id, fromThreadId)");
    expect(route).toContain('from.autoApprove ? "any-local" : roots');
    expect(route).toContain("workspaceDir(from.id)");
    expect(route).toContain('kind: "screen"');
    expect(route).toMatch(/shared \? \{[^}]*roomFiles: shared\.roomFiles[^}]*\} : \{ image: saved\.name \}/);
    expect(route).toContain("shown: true");
    expect(route).not.toContain("png:");
    expect(route).toContain("url: shared?.url ?? `/api/attachments/${saved.name}`");
  });

  it("tells bots about show_image only when the agents integration is mounted", () => {
    expect(indexSource).toContain('const showImagePrompt = canMessage ? ` ${slimStaticText(SHOW_IMAGE_GUIDANCE, instance.driverKind)}` : "";');
    expect(indexSource).toContain("canMessage && SHOW_IMAGE_GUIDANCE");
  });
});
