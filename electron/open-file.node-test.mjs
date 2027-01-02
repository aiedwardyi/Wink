import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";

import { localMediaFile } from "./media-file.mjs";
import { fileMenuFor, imageBytes, imageFetchFor, imageSaveName, openLocalFile, saveImageCopy, saveLocalFile, showLocalFile } from "./open-file.mjs";

// Creating a symlink on Windows needs elevation or developer mode, so the
// symlink case only runs where the runner can actually make one.
const canSymlink = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), "omb-symlink-probe-"));
  try {
    fs.symlinkSync(path.join(probe, "target"), path.join(probe, "link"), "file");
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

let dir;

const fakeShell = () => {
  const calls = [];
  return {
    calls,
    openPath: async (p) => {
      calls.push(["open", p]);
      return "";
    },
    showItemInFolder: (p) => calls.push(["reveal", p]),
  };
};

const file = (name) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, "x");
  return p;
};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-open-file-"));
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("open-file policy", () => {
  it("opens an allowlisted type in its default app", async () => {
    for (const name of ["report.docx", "Scan.PDF", "photo.jpeg"]) {
      const shell = fakeShell();
      const p = file(name);
      assert.equal(await openLocalFile(p, { shell }), "open");
      assert.deepEqual(shell.calls, [["open", await fs.promises.realpath(p)]]);
    }
  });

  it("opens HTML in its default app and keeps Show in folder separate", async () => {
    for (const name of ["page.html", "Page.HTM"]) {
      const shell = fakeShell();
      const p = file(name);
      const real = await fs.promises.realpath(p);
      assert.equal(await openLocalFile(p, { shell }), "open");
      await showLocalFile(p, { shell });
      assert.deepEqual(shell.calls, [["open", real], ["reveal", real]]);
    }
  });

  it("only reveals executables, scripts and extensionless files", async () => {
    for (const name of ["setup.exe", "run.ps1", "go.bat", "README"]) {
      const shell = fakeShell();
      const p = file(name);
      assert.equal(await openLocalFile(p, { shell }), "reveal");
      assert.deepEqual(shell.calls, [["reveal", await fs.promises.realpath(p)]]);
    }
  });

  it("reveals a .pdf symlink that points at an .exe", { skip: !canSymlink }, async () => {
    const exe = file("payload.exe");
    const link = path.join(dir, "invoice.pdf");
    fs.symlinkSync(exe, link, "file");
    const shell = fakeShell();
    assert.equal(await openLocalFile(link, { shell }), "reveal");
    assert.deepEqual(shell.calls, [["reveal", await fs.promises.realpath(exe)]]);
  });

  it("judges the real path, not the link's name", async () => {
    const exe = file("real.exe");
    const fsp = { realpath: async () => exe, stat: fs.promises.stat };
    const shell = fakeShell();
    assert.equal(await openLocalFile(path.join(dir, "invoice.pdf"), { shell, fsp }), "reveal");
    assert.deepEqual(shell.calls, [["reveal", exe]]);
  });

  it("opens a folder in File Explorer", async () => {
    const shell = fakeShell();
    assert.equal(await openLocalFile(dir, { shell }), "folder");
    assert.deepEqual(shell.calls, [["open", await fs.promises.realpath(dir)]]);
  });

  it("only reveals a folder named as a shell view", async () => {
    const view = path.join(dir, "panel.{21EC2020-3AEA-1069-A2DD-08002B30309D}");
    fs.mkdirSync(view);
    const shell = fakeShell();
    assert.equal(await openLocalFile(view, { shell, platform: "win32" }), "reveal");
    assert.deepEqual(shell.calls, [["reveal", await fs.promises.realpath(view)]]);
  });

  it("opens a shell-view named folder as a plain folder off Windows", async () => {
    const view = path.join(dir, "panel.{21EC2020-3AEA-1069-A2DD-08002B30309E}");
    fs.mkdirSync(view);
    const shell = fakeShell();
    assert.equal(await openLocalFile(view, { shell, platform: "linux" }), "folder");
    assert.deepEqual(shell.calls, [["open", await fs.promises.realpath(view)]]);
  });

  it("only reveals a folder that is a program on a Mac", async () => {
    for (const name of ["Notes.app", "TOOLS.APP", "Setup.pkg", "Clean.workflow"]) fs.mkdirSync(path.join(dir, name));
    fs.mkdirSync(path.join(dir, "Panel.prefPane", "Contents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Panel.prefPane", "Contents", "Info.plist"), "x");
    fs.mkdirSync(path.join(dir, "Helper.custom", "Contents"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Helper.custom", "Contents", "Info.plist"), "x");
    for (const name of ["Notes.app", "TOOLS.APP", "Setup.pkg", "Clean.workflow", "Panel.prefPane", "Helper.custom"]) {
      const shell = fakeShell();
      const p = path.join(dir, name);
      assert.equal(await openLocalFile(p, { shell, platform: "darwin" }), "reveal", name);
      assert.deepEqual(shell.calls, [["reveal", await fs.promises.realpath(p)]]);
    }
  });

  it("judges the real folder, not the link's name, on a Mac", async () => {
    const program = path.join(dir, "Linked.app");
    fs.mkdirSync(program);
    const shell = fakeShell();
    assert.equal(await openLocalFile(path.join(dir, "reports"), { shell, platform: "darwin", fsp: { ...fs.promises, realpath: async () => program } }), "reveal");
    assert.deepEqual(shell.calls, [["reveal", program]]);
  });

  it("still opens an ordinary folder on a Mac, and a .app folder elsewhere", async () => {
    for (const [name, platform] of [["site.v2", "darwin"], ["my.application", "darwin"], ["server.app", "linux"], ["server.app", "win32"]]) {
      const p = path.join(dir, name);
      fs.mkdirSync(p, { recursive: true });
      const shell = fakeShell();
      assert.equal(await openLocalFile(p, { shell, platform }), "folder", name);
      assert.deepEqual(shell.calls, [["open", await fs.promises.realpath(p)]]);
    }
  });

  it("rejects a missing file and a relative path", async () => {
    const shell = fakeShell();
    await assert.rejects(openLocalFile(path.join(dir, "gone.docx"), { shell }), { message: "That file no longer exists" });
    await assert.rejects(openLocalFile("report.docx", { shell }), { message: "That file path is invalid" });
    assert.deepEqual(shell.calls, []);
  });

  it("rejects UNC paths and alternate data streams on Windows", async () => {
    const shell = fakeShell();
    for (const p of ["\\\\evil\\share\\a.pdf", "//evil/share/a.pdf", "C:\\x\\a.exe:s.pdf"]) {
      await assert.rejects(openLocalFile(p, { shell, platform: "win32" }), { message: "That file path is invalid" });
    }
    assert.deepEqual(shell.calls, []);
  });

  it("shows any file in its folder, a type that could run too, and never a UNC path", async () => {
    const shell = fakeShell();
    const p = file("tool.exe");
    await showLocalFile(p, { shell });
    assert.deepEqual(shell.calls, [["reveal", await fs.promises.realpath(p)]]);
    await assert.rejects(showLocalFile("\\\\evil\\share\\a.pdf", { shell, platform: "win32" }), { message: "That file path is invalid" });
    assert.equal(shell.calls.length, 1);
  });

  it("keeps a relative link's file inside its bot folder", async () => {
    const bot = path.join(dir, "bot");
    fs.mkdirSync(bot);
    const own = path.join(bot, "notes.md");
    fs.writeFileSync(own, "x");
    const shell = fakeShell();
    assert.equal(await openLocalFile(own, { shell, base: bot }), "open");
    await assert.rejects(openLocalFile(file("other.md"), { shell, base: bot }), {
      message: "That file is outside the bot's folder",
    });
  });

  it("keeps a linked folder inside its bot folder", async () => {
    const bot = path.join(dir, "bot2");
    fs.mkdirSync(path.join(bot, "shots"), { recursive: true });
    fs.mkdirSync(path.join(dir, "elsewhere"));
    const shell = fakeShell();
    assert.equal(await openLocalFile(path.join(bot, "shots"), { shell, base: bot }), "folder");
    await assert.rejects(openLocalFile(path.join(dir, "elsewhere"), { shell, base: bot }), {
      message: "That file is outside the bot's folder",
    });
  });

  it("says so when the default app cannot open the file", async () => {
    const shell = { openPath: async () => "No application is associated", showItemInFolder: () => {} };
    await assert.rejects(openLocalFile(file("deck.pptx"), { shell }), { message: "That file could not be opened" });
  });

  it("says so when File Explorer cannot open the folder", async () => {
    const shell = { openPath: async () => "Access is denied", showItemInFolder: () => {} };
    await assert.rejects(openLocalFile(dir, { shell }), { message: "That folder could not be opened" });
  });
});

describe("file link menu", () => {
  for (const platform of ["darwin", "win32"]) {
    it(`opens, shows and copies the same file for a line link on ${platform}`, async () => {
      const base = file("app.ts"), real = await fs.promises.realpath(base);
      const dest = path.join(dir, "copy.ts");
      const dialog = { showSaveDialog: async () => ({ filePath: dest }) };
      for (const link of [base + ":120", base + ":120:7"]) {
        const fsp = { ...fs.promises, realpath: async p => {
          if (p === link) throw Object.assign(new Error("missing"), { code: "ENOENT" });
          return fs.promises.realpath(p);
        } };
        const shell = fakeShell(), options = { platform, shell, fsp, dialog, downloads: dir };
        assert.equal(await localMediaFile({ path: link }, options), real);
        await openLocalFile(link, options);
        await showLocalFile(link, options);
        await saveLocalFile(link, options);
        assert.deepEqual(shell.calls, [["reveal", real], ["reveal", real]]);
        assert.equal(fs.readFileSync(dest, "utf8"), "x");
      }
    });
  }

  it("uses the exact Mac name for all three actions and never substitutes a file on access denied", async () => {
    const base = file("notes.txt"), exact = base + ":12", dest = path.join(dir, "copy.txt");
    const named = file("named.txt");
    fs.writeFileSync(named, "requested");
    const shell = fakeShell();
    const fsp = { ...fs.promises, realpath: async p => p === exact ? exact : fs.promises.realpath(p),
      stat: p => fs.promises.stat(p === exact ? named : p), copyFile: (from, to) => fs.promises.copyFile(from === exact ? named : from, to) };
    const options = { platform: "darwin", shell, fsp, downloads: dir, dialog: { showSaveDialog: async () => ({ filePath: dest }) } };
    assert.equal(await localMediaFile({ path: exact }, options), exact);
    await openLocalFile(exact, options);
    await showLocalFile(exact, options);
    await saveLocalFile(exact, options);
    assert.deepEqual(shell.calls, [["reveal", exact], ["reveal", exact]]);
    assert.equal(fs.readFileSync(dest, "utf8"), "requested");
    fsp.realpath = async p => {
      if (p === exact) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return fs.promises.realpath(p);
    };
    await assert.rejects(showLocalFile(exact, options));
  });

  const menuFor = (p, overrides = {}) => {
    const calls = [];
    const options = {
      text: (key) => key,
      shell: { showItemInFolder: (target) => calls.push(["reveal", target]) },
      clipboard: { writeText: (value) => calls.push(["clip", value]) },
      dialog: { showSaveDialog: async () => ({ canceled: true }) },
      downloads: dir,
      onSaveError: (error) => calls.push(["error", error.message]),
      ...overrides,
    };
    return { calls, menu: fileMenuFor(p, options) };
  };
  const click = (items, label) => items.find((item) => item.label === label).click();

  it("offers show, save and copy for a file", async () => {
    const p = file("clip.mp4");
    const real = await fs.promises.realpath(p);
    const { calls, menu } = menuFor(p);
    const items = await menu;
    assert.deepEqual(items.map((item) => item.label), ["native.showInFolder", "native.saveCopy", "native.copyPath"]);
    click(items, "native.showInFolder");
    click(items, "native.copyPath");
    assert.deepEqual(calls, [["reveal", real], ["clip", real]]);
  });

  it("leaves Save out for a folder", async () => {
    const { menu } = menuFor(dir);
    assert.deepEqual((await menu).map((item) => item.label), ["native.showInFolder", "native.copyPath"]);
  });

  it("copies to the chosen path and nothing on cancel", async () => {
    const p = file("report.pdf");
    const dest = path.join(dir, "copy-of-report.pdf");
    const asked = [];
    const pick = (result) => async (_window, options) => {
      asked.push(options.defaultPath);
      return result;
    };
    let items = await menuFor(p, { dialog: { showSaveDialog: pick({ canceled: true }) } }).menu;
    await click(items, "native.saveCopy");
    assert.equal(fs.existsSync(dest), false);
    items = await menuFor(p, { dialog: { showSaveDialog: pick({ canceled: false, filePath: dest }) } }).menu;
    await click(items, "native.saveCopy");
    assert.equal(fs.readFileSync(dest, "utf8"), "x");
    assert.deepEqual(asked, [path.join(dir, "report.pdf"), path.join(dir, "report.pdf")]);
  });

  it("copies nothing onto the file itself under another spelling", async () => {
    const p = file("same.pdf");
    const copies = [];
    const fsp = { ...fs.promises, copyFile: async (...args) => copies.push(args) };
    for (const dest of [p, process.platform === "win32" ? p.toUpperCase() : p]) {
      const { calls, menu } = menuFor(p, { fsp, dialog: { showSaveDialog: async () => ({ canceled: false, filePath: dest }) } });
      await click(await menu, "native.saveCopy");
      assert.deepEqual(calls, []);
    }
    assert.deepEqual(copies, []);
  });

  it("reports a failed copy instead of throwing", async () => {
    const p = file("locked.pdf");
    const dest = path.join(dir, "no-such-folder", "locked.pdf");
    const { calls, menu } = menuFor(p, { dialog: { showSaveDialog: async () => ({ canceled: false, filePath: dest }) } });
    await click(await menu, "native.saveCopy");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "error");
  });

  it("never builds a menu for a rejected path", async () => {
    const dialog = { showSaveDialog: async () => assert.fail("no dialog") };
    await assert.rejects(menuFor(path.join(dir, "gone.mp4"), { dialog }).menu, { message: "That file no longer exists" });
    await assert.rejects(menuFor("clip.mp4", { dialog }).menu, { message: "That file path is invalid" });
    await assert.rejects(menuFor("//evil/share/a.mp4", { dialog, platform: "win32" }).menu, { message: "That file path is invalid" });
    await assert.rejects(menuFor(file("other.mp4"), { dialog, base: path.join(dir, "bot") }).menu, { message: "That file is outside the bot's folder" });
  });
});

describe("page copy open", () => {
  const kit = new TextEncoder().encode("<style data-wink-kit></style>");

  it("opens a kit copy of an html page and leaves the page itself alone", async () => {
    const shell = fakeShell();
    const p = path.join(dir, "board.html");
    fs.writeFileSync(p, "<html class=wink>");
    assert.equal(await openLocalFile(p, { shell, copy: kit, tmp: dir }), "open");
    const [[, opened]] = shell.calls;
    assert.notEqual(opened, await fs.promises.realpath(p));
    assert.equal(path.basename(opened), "board.html");
    assert.equal(fs.readFileSync(opened, "utf8"), `<base href="${pathToFileURL(path.dirname(await fs.promises.realpath(p)) + path.sep).href}"><style data-wink-kit></style>`);
    assert.equal(fs.readFileSync(p, "utf8"), "<html class=wink>");
  });

  it("points the copy's relative files back at the page's own folder, unless the page sets its own base", async () => {
    const p = path.join(dir, "assets.html");
    fs.writeFileSync(p, "<html class=wink>");
    const shell = fakeShell();
    await openLocalFile(p, { shell, copy: new TextEncoder().encode('<!doctype html><style data-wink-kit></style><html class=wink><img src="logo.png">'), tmp: dir });
    const copy = fs.readFileSync(shell.calls[0][1], "utf8");
    assert.ok(copy.startsWith(`<!doctype html><base href="${pathToFileURL(path.dirname(await fs.promises.realpath(p)) + path.sep).href}"><style data-wink-kit>`), copy);
    const own = '<style data-wink-kit></style><html class=wink><base href="https://x.test/">';
    await openLocalFile(p, { shell, copy: new TextEncoder().encode(own), tmp: dir });
    assert.equal(fs.readFileSync(shell.calls[1][1], "utf8"), own);
  });

  it("opens any other file, or a page given no copy, as it is", async () => {
    for (const [name, copy] of [["board.html", undefined], ["notes.txt", kit], ["x.pdf", "<style>"]]) {
      const shell = fakeShell();
      const p = file(name);
      await openLocalFile(p, { shell, copy, tmp: dir });
      assert.deepEqual(shell.calls, [["open", await fs.promises.realpath(p)]]);
    }
  });
});

describe("file save", () => {
  it("copies a file outside any bot folder to the chosen path", async () => {
    const p = file("desktop-cert.docx");
    const dest = path.join(dir, "saved-cert.docx");
    const dialog = { showSaveDialog: async (_window, options) => ({ canceled: options.defaultPath !== path.join(dir, "desktop-cert.docx"), filePath: dest }) };
    assert.equal(await saveLocalFile(p, { dialog, downloads: dir }), true);
    assert.equal(fs.readFileSync(dest, "utf8"), "x");
  });

  it("writes the page copy it is handed, and still copies a file byte for byte without one", async () => {
    const p = path.join(dir, "week.html");
    fs.writeFileSync(p, Buffer.from([0x3c, 0xe9, 0x3e]));
    const dest = path.join(dir, "week-copy.html");
    const dialog = { showSaveDialog: async () => ({ canceled: false, filePath: dest }) };
    assert.equal(await saveLocalFile(p, { dialog, downloads: dir }), true);
    assert.deepEqual(fs.readFileSync(dest), fs.readFileSync(p));
    const kit = new TextEncoder().encode("<style data-wink-kit></style><html class=wink>");
    assert.equal(await saveLocalFile(p, { dialog, downloads: dir, copy: kit }), true);
    assert.equal(fs.readFileSync(dest, "utf8"), "<style data-wink-kit></style><html class=wink>");
    assert.deepEqual(fs.readFileSync(p), Buffer.from([0x3c, 0xe9, 0x3e]));
  });

  it("opens no dialog for a folder or a rejected path", async () => {
    const dialog = { showSaveDialog: async () => assert.fail("no dialog") };
    await assert.rejects(saveLocalFile(dir, { dialog, downloads: dir }), { message: "That path is not a file" });
    await assert.rejects(saveLocalFile(path.join(dir, "gone.pdf"), { dialog, downloads: dir }), { message: "That file no longer exists" });
  });
});

describe("image save", () => {
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const fetchImpl = async (url) => {
    assert.equal(url, "http://127.0.0.1:8799/api/attachments/shot.png?retry=1");
    return { ok: true, arrayBuffer: async () => bytes };
  };
  const saveWith = (result, asked) => saveImageCopy("http://127.0.0.1:8799/api/attachments/shot.png?retry=1", {
    dialog: {
      showSaveDialog: async (_window, options) => {
        asked.push(options.defaultPath);
        return result;
      },
    },
    downloads: dir,
    window: {},
    fetchImpl,
  });

  it("names the dialog after the image file", () => {
    assert.equal(imageSaveName("http://127.0.0.1:8799/api/attachments/shot.png?retry=1"), "shot.png");
    assert.equal(imageSaveName("http://127.0.0.1:8799/"), "image.png");
    assert.equal(imageSaveName("data:image/png;base64,iVBORw0KGgo="), "image.png");
    assert.equal(imageSaveName("not a url"), "image.png");
  });

  it("names a linked image after its file, not the route", async () => {
    const linked = (filePath) => `http://127.0.0.1:8799/api/threads/t-1/linked-file?path=${encodeURIComponent(filePath)}`;
    assert.equal(imageSaveName(linked("C:\\bots\\marketing\\banner.png")), "banner.png");
    assert.equal(imageSaveName(linked("/out/launch hero.jpg")), "launch hero.jpg");
    assert.equal(imageSaveName("http://127.0.0.1:8799/api/threads/t-1/linked-file"), "image.png");
    const asked = [];
    await saveImageCopy(linked("C:\\bots\\marketing\\banner.png"), {
      dialog: { showSaveDialog: async (_window, options) => (asked.push(options.defaultPath), { canceled: true }) },
      downloads: dir,
      window: {},
    });
    assert.deepEqual(asked, [path.join(dir, "banner.png")]);
  });

  it("names data URL saves from their media type", () => {
    assert.equal(imageSaveName("data:image/jpeg;base64,/9j/4AAQ"), "image.jpg");
    assert.equal(imageSaveName("data:image/png;base64,iVBORw0KGgo="), "image.png");
    assert.equal(imageSaveName("data:image/gif;base64,R0lGODdh"), "image.gif");
    assert.equal(imageSaveName("data:image/webp;base64,UklGRg=="), "image.webp");
    assert.equal(imageSaveName("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), "image.png");
    assert.equal(imageSaveName("data:;base64,aGk="), "image.png");
  });

  it("decodes data URLs without fetching", async () => {
    const raw = await imageBytes(`data:image/png;base64,${bytes.toString("base64")}`, async () => assert.fail("no fetch"));
    assert.deepEqual(Buffer.from(raw), bytes);
  });

  it("rejects when the fetch fails", async () => {
    await assert.rejects(imageBytes("http://127.0.0.1:8799/api/attachments/gone.png", async () => ({ ok: false, status: 404 })));
  });

  it("writes the fetched bytes to the chosen path and nothing on cancel", async () => {
    const asked = [];
    const dest = path.join(dir, "saved-shot.png");
    assert.equal(await saveWith({ canceled: true }, asked), false);
    assert.equal(fs.existsSync(dest), false);
    assert.equal(await saveWith({ canceled: false, filePath: dest }, asked), true);
    assert.deepEqual(fs.readFileSync(dest), bytes);
    assert.deepEqual(asked, [path.join(dir, "shot.png"), path.join(dir, "shot.png")]);
  });
});

describe("image save auth", () => {
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  let server;
  let origin;
  const seen = [];
  before(async () => {
    const { createServer } = await import("node:http");
    server = createServer((req, res) => {
      seen.push(req.headers.authorization ?? null);
      if (req.headers.authorization !== "Bearer secret") {
        res.writeHead(401, { "content-type": "application/json" });
        return res.end("{}");
      }
      res.writeHead(200, { "content-type": "image/png" });
      res.end(bytes);
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server?.close());

  it("carries the bearer for the local server origin", async () => {
    const raw = await imageBytes(`${origin}/api/attachments/shot.png`, imageFetchFor(`${origin}/api/attachments/shot.png`, { origin, token: "secret" }));
    assert.deepEqual(Buffer.from(raw), bytes);
    assert.deepEqual(seen.at(-1), "Bearer secret");
  });

  it("sends no bearer to a remote origin", async () => {
    let sent;
    const fetchImpl = async (_url, init) => {
      sent = init;
      return { ok: true, arrayBuffer: async () => bytes };
    };
    const raw = await imageBytes("https://example.com/shot.png", imageFetchFor("https://example.com/shot.png", { origin, token: "secret", fetchImpl }));
    assert.deepEqual(Buffer.from(raw), bytes);
    assert.equal(sent?.headers?.Authorization, undefined);
  });

  it("sends no bearer for a data URL", async () => {
    const fetchImpl = async () => assert.fail("no fetch");
    const raw = await imageBytes(`data:image/png;base64,${bytes.toString("base64")}`, imageFetchFor(`data:image/png;base64,${bytes.toString("base64")}`, { origin, token: "secret", fetchImpl }));
    assert.deepEqual(Buffer.from(raw), bytes);
  });

  it("rejects a 401 without the bearer", async () => {
    await assert.rejects(
      imageBytes(`${origin}/api/attachments/shot.png`, imageFetchFor(`${origin}/api/attachments/shot.png`, { origin })),
      { message: "That image could not be downloaded (401)" },
    );
  });
});
