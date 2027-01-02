import { afterEach, describe, expect, it, vi } from "vitest";

import { boxFiles, composeMessage, intakeFiles, uploadAttachmentFile, type FileAttachment } from "./composer-attachments";
import { applyLocale, t } from "./i18n";

type Fake = Pick<File, "name" | "size" | "type" | "text" | "arrayBuffer">;
const file = (name: string, type: string, size = 10): Fake => ({
  name,
  size,
  type,
  text: async () => "contents",
  arrayBuffer: async () => new ArrayBuffer(size),
});
const onDisk = (f: Fake) => `/Users/me/${f.name}`;

afterEach(() => {
  vi.unstubAllGlobals();
  applyLocale("en");
});

describe("browser document intake", () => {
  it.each(["pdf", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "txt", "md", "csv", "json"])("shows a pathless .%s as an upload chip before any byte is sent", async (ext) => {
    const saved = { path: `/host/attachments/random.${ext}`, name: `윙크.${ext}`, bytes: 8, mime: "application/octet-stream" };
    const fetcher = vi.fn(async () => Response.json(saved, { status: 201 }));
    vi.stubGlobal("fetch", fetcher);
    const picked = new File(["contents"], `윙크.${ext}`);
    const out = await intakeFiles([picked], { t, allowImages: false, getPath: () => "" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(out.attachments).toEqual([expect.objectContaining({ kind: "upload", name: picked.name, document: true, state: "uploading" })]);
    expect(out.uploads).toEqual([{ id: out.attachments[0]!.id, file: picked }]);
    expect(out.notice).toBeNull();
    expect(await uploadAttachmentFile(picked, true)).toEqual(saved);
    expect(fetcher).toHaveBeenCalledWith("/api/attachments", expect.objectContaining({
      method: "POST",
      headers: new Headers({ "content-type": "application/octet-stream", "x-attachment-name": encodeURIComponent(picked.name) }),
      body: new TextEncoder().encode("contents"),
    }));
  });

  it("takes a pathless file over 10 GB as an upload, with no notice", async () => {
    const huge = file("huge.iso", "", 10 * 1024 ** 3 + 1);
    const out = await intakeFiles([huge], { t, allowImages: true, getPath: () => "" });
    expect(out.attachments).toEqual([expect.objectContaining({ kind: "upload", name: "huge.iso", size: 10 * 1024 ** 3 + 1 })]);
    expect(out.uploads.map((upload) => upload.file)).toEqual([huge]);
    expect(out.notice).toBeNull();
  });

  it("keeps desktop paths even for unsupported types and large documents", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const out = await intakeFiles([file("big.docx", "", 30 * 1024 * 1024), file("script.html", "text/html")], {
      t, allowImages: false, getPath: onDisk,
    });
    expect(out.attachments.map((a) => a.kind)).toEqual(["file", "file"]);
    expect(out.notice).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps documents and pictures in order, each on the upload queue", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const out = await intakeFiles([file("plan.docx", ""), file("notes.txt", "text/plain"), file("shot.png", "image/png")], {
      t, allowImages: true, getPath: () => "",
    });
    expect(out.attachments.map((a) => "name" in a && a.name)).toEqual(["plan.docx", "notes.txt", "shot.png"]);
    expect(out.uploads.map((upload) => upload.id)).toEqual(out.attachments.map((a) => a.id));
    expect(fetcher).not.toHaveBeenCalled();
    expect(out.notice).toBeNull();
  });
});

describe("intakeFiles", () => {
  it("uploads images and keeps ordinary files as paths", async () => {
    const out = await intakeFiles([file("shot.png", "image/png"), file("notes.txt", "text/plain")], {
      t, allowImages: true,
      getPath: onDisk,
    });
    expect(out.attachments.map((a) => [a.kind, "name" in a ? a.name : ""])).toEqual([
      ["upload", "shot.png"],
      ["file", "notes.txt"],
    ]);
    expect(out.notice).toBeNull();
  });

  it("treats an image as an ordinary file when the engine cannot read one", async () => {
    const out = await intakeFiles([file("shot.png", "image/png")], {
      t, allowImages: false,
      getPath: onDisk,
    });
    expect(out.attachments).toHaveLength(1);
    expect(out.attachments[0].kind).toBe("file");
  });

  it("keeps a small pathless text file outside the document types as a paste chip", async () => {
    const out = await intakeFiles([file("notes.log", "text/plain")], { t, allowImages: false, getPath: () => "" });
    expect(out.attachments.map((attachment) => attachment.kind)).toEqual(["paste"]);
    expect(out.notice).toBeNull();
  });

  it("hands every picture to the upload queue in order", async () => {
    const out = await intakeFiles([file("ok.png", "image/png"), file("bad.png", "image/png")], {
      t, allowImages: true,
      getPath: onDisk,
    });
    expect(out.attachments.map((a) => "name" in a && a.name)).toEqual(["ok.png", "bad.png"]);
    expect(out.uploads.map((upload) => upload.id)).toEqual(out.attachments.map((a) => a.id));
    expect(out.notice).toBeNull();
  });

  it("uploads a pathless image for an engine that reads images inline", async () => {
    const out = await intakeFiles([file("shot.png", "image/png")], {
      t, allowImages: true,
      getPath: () => "",
    });
    expect(out.attachments).toEqual([expect.objectContaining({ kind: "upload", name: "shot.png", picture: "image", state: "uploading" })]);
    expect(out.notice).toBeNull();
  });

  it("uploads a pathless image as a file chip for an engine that cannot read images", async () => {
    const out = await intakeFiles([file("shot.png", "image/png")], {
      t, allowImages: false,
      getPath: () => "",
    });
    expect(out.attachments).toEqual([expect.objectContaining({ kind: "upload", name: "shot.png", picture: "file" })]);
    expect(out.notice).toBeNull();
  });
});

describe("a picture picked from disk for a bot that opens it as a file", () => {
  const MB = 1024 * 1024;
  const saves = () => {
    const fetcher = vi.fn(async () => Response.json({ path: "/data/attachments/whole.png", mime: "image/png", bytes: 10 }, { status: 201 }));
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  };
  const pick = (picked: Fake) => intakeFiles([picked], { t, allowImages: false, getPath: onDisk, shrunkPath: async () => "/data/attachments/small.webp" });

  it("is a chip at once, goes by its own path and names the copy saved for the person's other PCs", async () => {
    const fetcher = saves();
    const { attachments, copies } = await pick(file("cat.png", "image/png"));
    expect(attachments).toEqual([{ kind: "file", id: expect.any(String), path: "/Users/me/cat.png", local: true, name: "cat.png", size: 10, type: "image/png" }]);
    expect(fetcher).not.toHaveBeenCalled();
    expect(copies.map(({ id }) => id)).toEqual([attachments[0]!.id]);
    const sent = [{ ...attachments[0], copy: await copies[0]!.save() } as FileAttachment];
    expect(composeMessage("look", sent)).toBe('look\n\n<attached-file path="/Users/me/cat.png" name="cat.png" size="10" type="image/png" preview="/data/attachments/whole.png" />');
    expect(boxFiles(sent)).toEqual([{ path: "/Users/me/cat.png", name: "cat.png" }]);
  });

  it("saves a smaller copy over 10 MB, and none of a GIF that big", async () => {
    const fetcher = saves();
    expect(await (await pick(file("cat.png", "image/png", 11 * MB))).copies[0]!.save()).toBe("/data/attachments/small.webp");
    expect((await pick(file("cat.gif", "image/gif", 11 * MB))).copies).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("goes without a copy when none can be saved", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "disk full" }, { status: 507 }));
    expect(await (await pick(file("cat.png", "image/png"))).copies[0]!.save()).toBeUndefined();
  });
});

describe("a shared group's files", () => {
  it("keeps a pathless text file as a file, for teammates get what was picked", async () => {
    const out = await intakeFiles([file("run.log", "text/plain")], { t, allowImages: true, getPath: () => "", keepFiles: true });
    expect(out.attachments).toEqual([expect.objectContaining({ kind: "upload", name: "run.log" })]);
  });

  it("names a desktop file by its own path without reading it", async () => {
    const out = await intakeFiles([file("clip.mp4", "video/mp4")], { t, allowImages: true, getPath: onDisk, keepFiles: true });
    expect(boxFiles(out.attachments)).toEqual([{ path: "/Users/me/clip.mp4", name: "clip.mp4" }]);
  });
});
