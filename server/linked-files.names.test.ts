import { join } from "node:path";
import { expect, it } from "vitest";

import { fileHref, fileTarget } from "../shared/markdown-file-target.ts";
import { markdownPictureTargets } from "../shared/markdown-pictures.ts";
import { linkedFileSrc } from "../src/lib/chat-media.ts";
import { serveLinkedFile, type LinkAsker, type ServeLinkedFileOptions } from "./linked-files.ts";
import { botFiles, linkedFetch } from "./testing/linked-fetch.ts";
import { setTestTime } from "./testing/test-time.ts";

const PHONE = { who: { from: "phone", id: "p1" } satisfies LinkAsker, bearerOk: false, phoneSession: true };
const START = Date.UTC(2031, 0, 1);
const MINUTE = 60_000;

/** Asks for a line's link the way its chat does. */
function tap(root: string, text: string, options: Partial<ServeLinkedFileOptions> = {}, nth = 0) {
  const target = fileTarget(markdownPictureTargets(text)[nth]!.href, root, true);
  if (target === "web" || !target.path) throw new Error(`no file in ${text}`);
  return linkedFetch(root, text, { own: true, ...options })(linkedFileSrc("t1", target.path));
}

it.each([
  ["README.md#package.json", "README.md"],
  ["docs.md#app.ts", "docs.md"],
  ["app.py#os.path", "app.py"],
  ["style.css?v=1.0.rc1", "style.css"],
  ["Makefile#build", "Makefile"],
  ["LICENSE#a/b", "LICENSE"],
  ["guide.html#install", "guide.html"],
  ["C#/guide.html#install", "C#/guide.html"],
  ["Invoice #12.pdf#page=2", "Invoice #12.pdf"],
  ["app.ts:120:7", "app.ts"],
  ["C#/app.cs:12", "C#/app.cs"],
  ["my dir/app.ts:120", "my dir/app.ts"],
  ["보고서 #2.md:120", "보고서 #2.md"],
  ["my dir/page.html?tab=2", "my dir/page.html"],
])("a link to %s opens %s", async (link, name) => {
  const res = await tap(botFiles({ [name]: "its text" }), `[it](${link})`);
  expect([res.status, await res.text()]).toEqual([200, "its text"]);
});

it.each(["C#/app.cs", "Invoice #12.pdf", "보고서 최종 #2 (50%).pdf", "archive.v1#2.7z", "v1.0#draft", "notes.d#1/a.txt"])("a link to %s opens that file", async (name) => {
  const root = botFiles({ [name]: "its text" });
  const res = await tap(root, `[it](<${name}>)`);
  expect([res.status, await res.text()]).toEqual([200, "its text"]);
  const said = res.headers.get("x-file-path");
  if (said) expect(decodeURIComponent(said)).toBe(join(root, name));
});

it("a # before an ending with a line number is part of the name", () => {
  expect(fileHref("app#2.ts:120")).toBe("app%232.ts:120");
  expect(fileHref("보고서 #2.md:120:7")).toBe("보고서 %232.md:120:7");
  expect(fileHref("Invoice #12.pdf:12")).toBe("Invoice %2312.pdf:12");
});

it("of two numbered files in one line, each link opens its own", async () => {
  const root = botFiles({ "보고서 #1.md": "first", "보고서 #2.md": "second" });
  const res = await tap(root, "[one](보고서 #1.md:10) and [two](보고서 #2.md:20)", {}, 1);
  expect([res.status, await res.text()]).toEqual([200, "second"]);
});

it.each([["this PC", {}], ["a phone", PHONE]])("a page linked with a line number opens with its pictures on %s", async (_name, who) => {
  const root = botFiles({ "guide.html": "<img src=a.png>", "a.png": "picture" });
  const page = await tap(root, "[guide](guide.html:12)", who);
  expect(page.status).toBe(200);
  const picture = await linkedFetch(root, "[guide](guide.html:12)", { own: true, ...who })(new URL("a.png", page.url));
  expect(await picture.text()).toBe("picture");
});

it.each([
  ["notes.d#1/a.txt", "notes.d#1/a.txt", "notes.d/other.txt"],
  ["docs/#readme", "docs/#readme", "docs/other.txt"],
  ["app#2.ts:120", "app#2.ts", "app/other.txt"],
])("a link to %s opens %s beside a folder with the short name", async (link, name, other) => {
  const res = await tap(botFiles({ [name]: "its text", [other]: "another file" }), `[it](${link})`);
  expect([res.status, await res.text()]).toEqual([200, "its text"]);
});

it("a folder with the short name opens no hidden or sign-in file", async () => {
  for (const [link, folder] of [[".env#1", ".env"], [".npmrc#1", ".npmrc"], ["opencode/auth.json#1", "opencode/auth.json"], [".ssh/config#1", ".ssh/config"], [".git/config#1", ".git/config"], [".git#1/config", ".git"]] as const) {
    const root = botFiles({ [link]: "secret", [`${folder}/other.txt`]: "another file" });
    expect((await tap(root, `[it](${link})`)).status, link).toBe(404);
  }
});

it("a line number opens no sign-in file", async () => {
  const root = botFiles({ ".ssh/config": "secret", ".git/config": "secret", "opencode/auth.json": "secret", ".env": "secret" });
  for (const name of [".ssh/config", ".git/config", "opencode/auth.json", ".env"]) {
    expect((await tap(root, `[it](${name}:1)`)).status, name).toBe(404);
  }
});

it.each([
  ["opencode", "auth.json"], ["codex", "auth.json"], ["grok", "auth.json"], ["muse", "auth.json"], [".docker", "config.json"],
])("a page in %s cannot read the %s beside it", async (folder, name) => {
  const root = botFiles({ [`${folder}/report.html`]: "report", [`${folder}/${name}`]: "{}" });
  const text = `[report](${folder}/report.html)`;
  const page = await tap(root, text);
  expect(page.status).toBe(200);
  const read = linkedFetch(root, text, { bearerOk: false, who: { from: "page" } });
  expect((await read(new URL(name, page.url))).status).toBe(404);
});

it("a page in an ordinary folder under a hidden home folder still reads its own files", async () => {
  const root = join(botFiles({ ".work/home/site/report.html": "report", ".work/home/site/config.json": "settings" }), ".work/home");
  const text = "[report](site/report.html)";
  const page = await tap(root, text);
  expect(page.status).toBe(200);
  const read = linkedFetch(root, text, { bearerOk: false, who: { from: "page" } });
  expect(await (await read(new URL("config.json", page.url))).text()).toBe("settings");
});

it("a page closed after more than an hour stays closed when its last renewal comes late", async () => {
  setTestTime(START);
  const root = botFiles({ "one.html": "one", "two.html": "two" });
  const read = linkedFetch(root, "[one](one.html) [two](two.html)");
  const open = (name: string) => read(linkedFileSrc("t1", join(root, name)));
  const renew = async (name: string, page: Response) => (await read(linkedFileSrc("t1", join(root, name)), { headers: { "x-page-grant": page.headers.get("x-page-grant")! } })).status;
  const close = async (page: Response) => (await read(`${page.url}?wink-end`)).status;

  const kept = await open("one.html");
  for (const minutes of [30, 60, 90]) {
    setTestTime(START + minutes * MINUTE);
    expect(await renew("one.html", kept)).toBe(204);
  }
  expect(await close(kept)).toBe(204);
  expect(await close(await open("two.html"))).toBe(204);
  expect(await renew("one.html", kept)).toBe(404);

  const stalled = await open("one.html");
  setTestTime(START + 200 * MINUTE);
  expect(await close(stalled)).toBe(204);
  expect(await renew("one.html", stalled)).toBe(404);
  expect((await read(stalled.url)).status).toBe(404);
});

/** The owner's desk PC, asking the studio PC that has the files. */
function desk(text: string, studio: string, here: string, who: LinkAsker): typeof fetch {
  return linkedFetch(here, text, (req, res) => ({
    who, own: true, deviceId: "desk", writerDeviceId: () => "studio",
    elsewhere: async (_pc, ask, redirect) => {
      const head = res.writeHead.bind(res);
      res.writeHead = ((status: number, fields: Record<string, string>) => {
        if (status === 302) expect(redirect(fields.location!)).toBe(true);
        return head(status, fields);
      }) as typeof res.writeHead;
      serveLinkedFile(req, res, {
        bearerOk: true, remoteKey: undefined, who: { from: "pc", ask }, threadId: "t1", deviceId: "studio", own: true,
        messages: () => [{ id: "m1", role: "bot", text }], writerDeviceId: () => "studio", rootsFor: () => [studio],
      });
      return true;
    },
  }));
}

it("a page from another PC keeps its pictures after an hour, whatever page opens next", async () => {
  setTestTime(START);
  const studio = botFiles({ "one.html": "<img src=a.png>", "two.html": "two", "a.png": "picture" }), here = botFiles({});
  const text = "[one](one.html) [two](two.html)";
  const app = desk(text, studio, here, { from: "app" }), page = desk(text, studio, here, { from: "page" });
  const src = (name: string) => `${linkedFileSrc("t1", join(here, name))}&elsewhere=studio`;
  const one = await app(src("one.html"));
  for (const minutes of [30, 60, 90]) {
    setTestTime(START + minutes * MINUTE);
    expect((await app(src("one.html"), { headers: { "x-page-grant": one.headers.get("x-page-grant")! } })).status).toBe(204);
  }
  expect((await app(src("two.html"))).status).toBe(200);
  expect(await (await page(new URL("a.png", one.url))).text()).toBe("picture");
});

it.each(["app.ts:120", "guide.html:12", "v1.0#draft"])("%s opens from another PC whose bot folder is another one", async (link) => {
  const studio = botFiles({ "app.ts": "code", "guide.html": "page", "v1.0#draft": "draft" }), here = botFiles({});
  const text = `[it](${link})`;
  const target = fileTarget(markdownPictureTargets(text)[0]!.href, here, true);
  if (target === "web") throw new Error("no file");
  const res = await desk(text, studio, here, { from: "app" })(`${linkedFileSrc("t1", target.path!)}&elsewhere=studio`);
  expect(res.status).toBe(200);
  expect(["code", "page", "draft"]).toContain(await res.text());
});
