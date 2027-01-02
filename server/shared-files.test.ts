import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Worker } from "node:worker_threads";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { markdownPictureTargets } from "../shared/markdown-pictures.ts";
import { DATA_DIR } from "./config.ts";
import { linkPaths, SHARED_PAGE_MAX } from "./linked-files.ts";
import { selfContained } from "./page-files.ts";
import { openSite, sitePage } from "./page-site.ts";
import { PROFILE_SYNC_FORMAT, PROFILE_SYNC_WORKSPACE_FILE } from "./profile-sync.ts";
import { secretInZip } from "./secret-files.ts";
import { copyLinks, endLinkCopies, stageLinks, type StagedLinks } from "./shared-files.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import { IMPORT_FILE, workspaceDir } from "./workspace.ts";

vi.mock("node:fs", { spy: true });
vi.mock("../shared/markdown-pictures.ts", { spy: true });
vi.mock("./page-files.ts", { spy: true });
vi.mock("./secret-files.ts", { spy: true });

const BOT = "bot-share";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const threads: Worker[] = [];
process.on("worker", (worker) => threads.push(worker));
const data = (type: string, body: string | Buffer) => `data:${type};base64,${Buffer.from(body).toString("base64")}`;
let root = "";
let project = "";
let staged: StagedLinks | undefined;

beforeEach(() => {
  root = mkdtempSync(join(testHome(), "share-"));
  project = join(root, "project");
  mkdirSync(project);
});
afterEach(async () => {
  await staged?.done();
  staged = undefined;
  removeTestData(root);
  vi.unstubAllEnvs();
});

/** A zip of uncompressed files. */
function zipOf(files: Record<string, string | Buffer>) {
  const bodies: Buffer[] = [], rows: Buffer[] = [];
  let offset = 0;
  for (const [name, body] of Object.entries(files)) {
    const [title, bytes] = [Buffer.from(name), Buffer.from(body)];
    const local = Buffer.alloc(30), row = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0);
    row.writeUInt32LE(0x02014b50, 0);
    for (const [head, at] of [[local, 14], [row, 16]] as const) {
      head.writeUInt32LE(crc32(bytes), at);
      head.writeUInt32LE(bytes.length, at + 4);
      head.writeUInt32LE(bytes.length, at + 8);
      head.writeUInt16LE(title.length, at + 12);
    }
    row.writeUInt32LE(offset, 42);
    bodies.push(local, title, bytes);
    rows.push(row, title);
    offset += local.length + title.length + bytes.length;
  }
  const list = Buffer.concat(rows), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(rows.length / 2, 8);
  end.writeUInt16LE(rows.length / 2, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...bodies, list, end]);
}
const zip = (name: string, body: string) => zipOf({ [name]: body });

const linkTo = (file: string) => `[x](<${file.replaceAll("\\", "/")}>)`;

function put(path: string, body: string | Buffer = "words") {
  const file = join(project, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
  return file;
}

async function share(...paths: string[]) {
  await staged?.done();
  staged = await stageLinks(paths.map((path, at) => `[f${at}](<${path.replaceAll("\\", "/")}>)`).join(" "), { botId: BOT, roots: [project, workspaceDir(BOT)] });
  return staged.links;
}
const names = async (...paths: string[]) => (await share(...paths)).map((link) => link.name);
const page = async (path: string) => readFileSync((await share(path))[0]!.path, "utf8");

it("copies a file as it was when the bot answered, by an absolute or a relative link", async () => {
  const file = put("Cookies and cakes.md", "# Cakes");
  const [byPath, byName] = await share(file, "Cookies and cakes.md");
  writeFileSync(file, "# Later");
  expect(readFileSync(byPath!.path, "utf8")).toBe("# Cakes");
  expect(byPath).toMatchObject({ href: file.replaceAll("\\", "/").replaceAll(" ", "%20"), name: "Cookies and cakes.md", bytes: 7 });
  // the same bytes take one place in the room
  expect(byName!.uploadId).toBe(byPath!.uploadId);
  await staged!.done();
  expect(existsSync(byPath!.path)).toBe(false);
});

it.each([["README#app.ts", "README"], ["app.ts:120", "app.ts"]])("copies the file a bot linked as %s", async (href, name) => {
  put(name);
  const dir = mkdtempSync(join(root, "copies-"));
  const links = await copyLinks(`[doc](${href})`, { botId: BOT, roots: [project] }, dir);
  expect(links.map((link) => [link.href, link.name])).toEqual([[href, name]]);
});

it("copies only the first file a link can mean", async () => {
  put("README");
  put("README#app.ts");
  expect(await names("README#app.ts")).toEqual(["README#app.ts"]);
});

it("copies the file when the shorter name is a folder", async () => {
  put("notes.d/other.txt");
  put("notes.d#1/a.txt");
  expect(await names("notes.d#1/a.txt")).toEqual(["a.txt"]);
});

it.each([".env", "id_rsa", "opencode/auth.json", ".git/config"].flatMap((name) =>
  ["#x", ":12", "?v=1"].map((end) => [name, end]),
))("keeps %s%s here", async (name, end) => {
  const path = put(name, "{}");
  expect(await names(name + end, path + end)).toEqual([]);
});

it("never tries a second file when the first must stay here", async () => {
  put("opencode/auth.json", "{}");
  put("opencode/auth.json#x");
  expect(await names("opencode/auth.json#x")).toEqual([]);
});

it("keeps a file outside the bot's folders here with a section, line or query", async () => {
  const file = join(root, "outside.md");
  writeFileSync(file, "words");
  expect(await names(file + "#x", file + ":12", file + "?v=1")).toEqual([]);
});

it("leaves a web link with a line and a section on the web", () => {
  expect(linkPaths("[code](https://example.org/app.ts:120#x)", [project]).size).toBe(0);
});

it("leaves out a file that changed between the answer and its copy, and shares the ones beside it", async () => {
  const [changed, same] = [put("dates.md", "Monday"), put("plan.md", "Plan")];
  const dir = join(root, "copies");
  mkdirSync(dir);
  // past one tick of the disk's clock
  await vi.waitFor(() => {
    writeFileSync(changed, "Friday");
    expect(lstatSync(changed, { bigint: true }).ctimeNs).toBeGreaterThan(lstatSync(dir, { bigint: true }).birthtimeNs);
  }, { interval: 5 });
  expect((await copyLinks([changed, same].map(linkTo).join(" "), { botId: BOT, roots: [project] }, dir)).map((link) => link.name)).toEqual(["plan.md"]);
});

it("shares a file from a drive that keeps no creation times, and still leaves out one that changed", async () => {
  const [changed, same] = [put("dates.md", "Monday"), put("plan.md", "Plan")];
  const dir = join(root, "copies");
  mkdirSync(dir);
  await vi.waitFor(() => {
    writeFileSync(changed, "Friday");
    expect(lstatSync(changed, { bigint: true }).ctimeNs).toBeGreaterThan(lstatSync(dir, { bigint: true }).ctimeNs);
  }, { interval: 5 });
  const { lstatSync: stat } = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(lstatSync).mockImplementation(((path, options) => {
    const info = stat(path, options as { bigint: true });
    return Object.assign(info, { birthtimeNs: 0n });
  }) as typeof lstatSync);
  try {
    expect((await copyLinks([changed, same].map(linkTo).join(" "), { botId: BOT, roots: [project] }, dir)).map((link) => link.name)).toEqual(["plan.md"]);
  } finally {
    vi.mocked(lstatSync).mockImplementation(stat);
  }
});

it("copies for two answers at once", async () => {
  put("plan.md");
  const [first, second] = [stageLinks("[x](plan.md)", { botId: BOT, roots: [project] }), stageLinks("[x](plan.md)", { botId: BOT, roots: [project] })];
  for (const links of await Promise.all([first, second])) {
    expect(links.links).toHaveLength(1);
    await links.done();
  }
});

it("never shares a sign-in, a key, an unknown binary, a hard link or a file outside the bot's folders", async () => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "plan.md"), "# Plan");
  symlinkSync(outside, join(project, "away"), "junction");
  linkSync(join(outside, "plan.md"), join(project, "second-name.md"));
  const refused = [
    put(".env", "A=1"), put("id_rsa", "key"), put(".codex/auth.json", "{}"), put(".git-credentials", "x"),
    put("notes.txt", `-----BEGIN OPENSSH PRIVATE KEY-----\n${"A".repeat(80)}\n`), put("photos.7z", Buffer.from("377abcaf271c0004", "hex")),
    join(outside, "plan.md"), join(project, "away", "plan.md"), join(project, "second-name.md"), join(project, "missing.md"), project,
  ];
  expect(await names(...refused, put("fine.md"))).toEqual(["fine.md"]);
});

/** Made up, and put together here so no scanner takes one for a leaked key. */
const RUN = "Zq7Lm2Xv9Kp4Rt8Wn3Bc6Hd1Jf5Gs0Ya2Ue7Io4Pl";
const KEY = `sk-${"ant"}-api03-${RUN}`;
/** A picture whose words are packed, as an image program keeps a long comment. */
const packed = (words: string) => {
  const body = Buffer.concat([Buffer.from("Comment\0\0"), deflateSync(words)]), size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([PNG.subarray(0, 33), size, Buffer.from("zTXt"), body, Buffer.alloc(4), PNG.subarray(33)]);
};

it("keeps an ordinary file that holds a key here, whatever its name and whichever key", async () => {
  const files = {
    "config.json": JSON.stringify({ port: 80, apiKey: KEY }, null, 2), "setup.sh": `export GITHUB_TOKEN=ghp_${RUN.slice(0, 36)}\n`, "notes.md": `# Notes\n\nsk-estimator-doc-link, then the key: ${KEY}`,
    "settings.py": `AWS_ID = "AKIA${"QRSTUVWMNBVC3KLP"}"\n`, "nine.py": `AWS_ID = "AKIA${"ZYQPONMLKJIHGFE9"}"\n`, "aws.ini": `[default]\naws_access_key_id = AKIA${"QWERTYUIOPLKJH08"}\n`, "plan.html": `<!doctype html><script>const key = "AIza${RUN.slice(0, 35)}"</script>`,
    "windows.txt": Buffer.from(`\ufeffkey ${KEY}`, "utf16le"), "book.ipynb": JSON.stringify({ source: [`KEY:\n${KEY}\n`] }), "chat.log": `hf_${RUN.replace(/\d/g, "x").slice(0, 34)}`,
    "slack.yml": `token: xoxb-${"248113905512"}-${RUN.slice(0, 24)}`, "full.csv": `key\n${KEY}\n`.padEnd(1024 * 1024, "word,"),
    "big-endian.txt": Buffer.from(`\ufeffkey ${KEY}`, "utf16le").swap16(), "shot.png": Buffer.concat([PNG.subarray(0, 33), Buffer.from(`\0\0\0\x7ftEXtComment\0made with ${KEY} `), PNG.subarray(33)]), "packed.png": packed(`made with ${KEY}`),
    "host.txt": Buffer.from(`\ufeff-----BEGIN ${"RSA"} PRIVATE KEY-----\r\n${RUN}\r\n-----END RSA PRIVATE KEY-----\r\n`, "utf16le"),
    "slanted.md": `Use _${KEY}_ here`, "named.txt": `OPENAI_${KEY}`, "address.md": `https://login.example.com/?next=https%3A%2F%2Fapi.example.com%2F%3Fkey%3D${KEY}`,
    "small-letters.log": `GET /?next=https%3a%2f%2fapi.example.com%2f%3fkey%3d${KEY}`, "putty.txt": `PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\nPublic-Lines: 2\n${RUN}\nPrivate-Lines: 1\n${RUN}\n`,
    "spaced.txt": `-----BEGIN ${"EC"} PRIVATE KEY-----\n\n  \n\n${RUN}\n`, "escaped.json": JSON.stringify({ key: `-----BEGIN ${"RSA"} PRIVATE KEY-----\r\n${RUN}\r\n` }),
    "kubeconfig.yaml": `users:\n- user:\n    client-key-data: ${Buffer.from(`-----BEGIN ${"RSA"} PRIVATE KEY-----\n${RUN}\n-----END RSA PRIVATE KEY-----\n`).toString("base64")}\n`,
  };
  for (const [name, body] of Object.entries(files)) expect([name, await names(put(name, body), put("fine.md"))]).toEqual([name, ["fine.md"]]);
});

it("reads a file that only repeats a key's first line in no time, whatever follows it", async () => {
  const lines = (line: string) => line.repeat(Math.floor((1024 * 1024 - 64) / line.length));
  const files = {
    "blank.md": `-----BEGIN PRIVATE KEY-----${lines("\n")}`, "again.md": `-----BEGIN ${lines("PRIVATE KEY ")}`,
    "putty.log": lines("PuTTY-User-Key-File-\n"), "first-lines.log": lines("-----BEGIN PRIVATE KEY-----\n"),
  };
  expect(await names(...Object.entries(files).map(([name, body]) => put(name, body)))).toEqual(Object.keys(files));
}, 15_000);

const GOOGLE = `AIza${RUN.slice(0, 35)}`;
const jwt = (payload: object) => [{ alg: "HS256", typ: "JWT" }, payload].map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).concat(RUN).join(".");
const FIREBASE = `const firebaseConfig = { apiKey: "${GOOGLE}", authDomain: "cake-shop.firebaseapp.com", projectId: "cake-shop" };`;
const ANON = jwt({ iss: "supabase", ref: "cakeshop", role: "anon", name: "빵집?>" });

it("shares a file whose keys are the public ones of a website, in the page, its script and beside it", async () => {
  const map = `<script src="https://maps.googleapis.com/maps/api/js?libraries=places&amp;key=${GOOGLE}"></script><iframe src="https://www.google.com/maps/embed/v1/place?key=${GOOGLE}&q=Seoul"></iframe>`;
  const files = {
    "shop.html": `<!doctype html>${map}<script>${FIREBASE} createClient(url, "${ANON}")</script>`, "shop.js": `${FIREBASE}\nexport const anon = "${ANON}";`,
    "firebase.json": JSON.stringify({ messagingSenderId: "1035", appId: "1:1035:web:af", apiKey: GOOGLE }, null, 2), "app.js": `init({apiKey:'${GOOGLE}',appId:'1:1035:web:af'})`,
    "env.example": `VITE_SUPABASE_ANON_KEY=${ANON}\nVITE_SUPABASE_KEY=sb_publishable_${RUN.slice(0, 31)}\nVITE_FIREBASE_API_KEY=${GOOGLE}\nVITE_FIREBASE_AUTH_DOMAIN=cake-shop.firebaseapp.com\n`,
  };
  expect(await names(...Object.entries(files).map(([name, body]) => put(name, body)))).toEqual(Object.keys(files));
  const html = '<h1>Shop</h1><script src="shop.js"></script>';
  expect(await page(put("index.html", html))).toBe(html.replace("shop.js", data("text/javascript;charset=utf-8", files["shop.js"])));
});

it("keeps a key here that nothing proves public, also beside one that is", async () => {
  const files = {
    "service.js": `const anon = "${ANON}", admin = "${jwt({ iss: "supabase", role: "service_role" })}";`, "login.js": `const session = "${jwt({ sub: "ada", meta: { role: "anon" } })}";`, "broken.js": `const session = "${"eyJhbGciOiJIUzI1NiJ9"}.${RUN}.${RUN}";`,
    "alone.js": `const apiKey = "${GOOGLE}";`, "gemini.txt": `FIREBASE_AUTH_DOMAIN=cake-shop.firebaseapp.com\nGEMINI_API_KEY=${GOOGLE}\n`, "both.js": `${FIREBASE}\nconst GEMINI_API_KEY = "${GOOGLE}";`,
    "model.js": `${FIREBASE} const ai = new GoogleGenAI({ apiKey: "${GOOGLE}" });`, "same.js": `start({ apiKey: "${GOOGLE}", appId: "cakes" })`, "one.js": FIREBASE.replace(" }", `, geminiApiKey: "${GOOGLE}" }`),
    "ask.js": `fetch("https://generativelanguage.googleapis.com/v1beta/models?key=${GOOGLE}")`, "openai.js": FIREBASE + KEY,
  };
  for (const [name, body] of Object.entries(files)) expect([name, await names(put(name, body), put("fine.md"))]).toEqual([name, ["fine.md"]]);
});

it("shares a file whose words only look like a key", async () => {
  const files = {
    "model.html": '<!doctype html><div class="sk-top-container"><a class="sk-estimator-doc-link" id="sk-container-id-12">SVC</a><i class="sk-toggleable__label-arrow"></i></div>',
    "spin.css": ".sk-bounce-dot-animation,.sk-circle-fade-dot-12{animation:sk-fading-circle-delay-1200ms}", "guide.md": "Use sk-xxxxxxxxxxxxxxxxxxxxxxxx, sk-1234567890abcdef1234567890abcdef or AKIAIOSFODNN7EXAMPLE, or your own YOUR_API_KEY.",
    "terms.md": "Private-Lines: how many lines of the secret part follow.\nPuTTY-User-Key-File-3: the first line of the file, with its version.\n",
    "app.js": "const key = process.env.API_KEY; const ak_primary_button_2026 = 1", "setup.sh": 'export OPENAI_API_KEY="sk-your-openai-api-key-here"\n', "aws.md": `aws_access_key_id = AKIA${"REPLACEWITHYOURS"}\n`, "rows.json": '{"id":"sk-0f8fad5b-d9cb-469f-a165-70867728950e","card":"sk-card-3f9a8b7c-2026-12-24"}',
    "jwt.md": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "logo.svg": `<svg><image href="${data("image/png", PNG)}"/></svg>`,
  };
  expect(await names(...Object.entries(files).map(([name, body]) => put(name, body)))).toEqual(Object.keys(files));
});

it("shares what a bot saved in its own workspace, never its memory or the rest of Wink's data", async () => {
  const own = workspaceDir(BOT);
  const other = workspaceDir("bot-other");
  for (const dir of [own, join(own, "memory"), other]) mkdirSync(dir, { recursive: true });
  const files = ["report.md", "MEMORY.md", "decisions.md", IMPORT_FILE, join("memory", "peter.md")].map((name) => join(own, name)).concat(join(other, "theirs.md"), join(DATA_DIR, "config.json"));
  for (const file of files) writeFileSync(file, "words");
  staged = await stageLinks(files.map((file) => `[x](<${file.replaceAll("\\", "/")}>)`).join(" "), { botId: BOT, roots: [project, own, DATA_DIR] });
  expect(staged.links.map((link) => link.name)).toEqual(["report.md"]);
});

it("keeps the memory lines an older build moved out and a copy of MEMORY.md here, and shares a file about memory", async () => {
  const own = workspaceDir("bot-copies");
  const save = (path: string) => {
    const file = join(own, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "words");
    return file;
  };
  const kept = ["memory-history/2026-10.md", "Memory-History/2026-11.md", "MEMORY.md.bak", "MEMORY (1).md", "MEMORY - Copy.md", "Copy of MEMORY.md", "MEMORY.md~"].map(save);
  const open = ["memory-tips.md", "memory-history.md", "decisions (1).md", "site/MEMORY.md", "site/memory/cards.md"].map(save);
  staged = await stageLinks([...kept, ...open].map(linkTo).join(" "), { botId: "bot-copies", roots: [own] });
  expect(staged.links.map((link) => link.name)).toEqual(open.map((file) => basename(file)));
});

const NOTES = { "MEMORY.md": "- Likes tea\n", "memory/health.md": "- Sleeps late\n", "memory-history/2026-10.md": "- Liked coffee\n" };
function ownFolder(botId: string) {
  const own = workspaceDir(botId);
  for (const [name, body] of Object.entries({ ...NOTES, "report.md": "# Report\n", "site/index.html": "<h1>Hi</h1>" })) {
    mkdirSync(dirname(join(own, name)), { recursive: true });
    writeFileSync(join(own, name), body);
  }
  return own;
}

it("keeps a zip that holds the bot's own notes here, wherever it lies and however deep they are", async () => {
  const own = ownFolder("bot-zip");
  const under = (folder: string, files: Record<string, string | Buffer>) => Object.fromEntries(Object.entries(files).map(([name, body]) => [folder + name, body]));
  const older = { "MEMORY.md": "- Liked milk\n" };
  const zips: Record<string, Record<string, string | Buffer>> = {
    "all.zip": { "report.md": "# Report\n", ...NOTES },
    "memory.zip": { "MEMORY.md": NOTES["MEMORY.md"] },
    "topic.zip": { "memory/health.md": NOTES["memory/health.md"] },
    "topics-only.zip": { "health.md": NOTES["memory/health.md"] },
    "history.zip": { "memory-history/2026-10.md": NOTES["memory-history/2026-10.md"] },
    "copy.zip": { "MEMORY (1).md": NOTES["MEMORY.md"] },
    "windows.zip": { "memory\\health.md": NOTES["memory/health.md"] },
    "folder.zip": under("bot-zip/", older),
    "deep.zip": under("backup/bot-zip/", older),
    "renamed.zip": under("my work/", NOTES),
    // MEMORY.md grew since the zip was made
    "older.zip": { ...older, "report.md": "# Report\n" },
    "older-renamed.zip": under("./my work/", { ...older, "site/index.html": "<h1>Hi</h1>" }),
    "inner.zip": { "readme.md": "words", "packed/all.zip": zipOf(NOTES) },
  };
  for (const folder of [own, project]) {
    const files = Object.entries(zips).map(([name, held]) => {
      writeFileSync(join(folder, name), zipOf(held));
      return join(folder, name);
    });
    staged = await stageLinks(files.map(linkTo).join(" "), { botId: "bot-zip", roots: [own, project] });
    expect(staged.links.map((link) => link.name)).toEqual([]);
    await staged.done();
  }
});

it("shares a zip of a project with a memory folder or a MEMORY.md of its own, and every ordinary file", async () => {
  const own = ownFolder("bot-plain");
  writeFileSync(join(own, "empty.md"), "");
  writeFileSync(join(own, "memory", "empty.md"), "");
  const files: Record<string, string | Buffer> = {
    "page.html": "<h1>Hi</h1>",
    "photo.png": PNG, "packed.png": packed("made on Monday with sk-estimator-doc-link-fix-and-more"),
    "paper.pdf": "%PDF-1.4\n%%EOF\n",
    "letter.docx": zipOf({ "[Content_Types].xml": "<Types/>", "word/document.xml": "<w:document/>" }),
    "report.zip": zipOf({ "report.md": "# Report\n", "site/index.html": "<h1>Hi</h1>" }),
    "project.zip": zipOf({ "MEMORY.md": "# How the game uses memory\n", "memory/": "", "memory/health.md": "# Health bar\n", "memory/empty.md": "", "empty.md": "", "src/memory/pool.ts": "export {};\n" }),
    "project-folder.zip": zipOf({ "game/MEMORY.md": "# How the game uses memory\n", "game/memory/cards.md": "# Cards\n", "game/README.md": "# Game\n" }),
  };
  for (const folder of [own, project]) {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(folder, name), body);
    staged = await stageLinks(Object.keys(files).map((name) => linkTo(join(folder, name))).join(" "), { botId: "bot-plain", roots: [own, project] });
    expect(staged.links.map((link) => link.name)).toEqual(Object.keys(files));
    await staged.done();
  }
});

it("shares nothing once the bot is gone, and no bot's notes for a bot without an id", async () => {
  const notes = join(workspaceDir("bot-other"), "MEMORY.md");
  mkdirSync(dirname(notes), { recursive: true });
  writeFileSync(notes, "words");
  for (const roots of [[], [project]]) {
    staged = await stageLinks([notes, put("report.md")].map(linkTo).join(" "), { botId: "", roots });
    expect(staged.links).toEqual([]);
    await staged.done();
  }
});

it("keeps a backup, a copy of Wink's data and a sync folder in a bot's own folder here, and shares the files beside them", async () => {
  const own = workspaceDir("Bot-Keeper");
  const save = (path: string, body = "words") => {
    const file = join(own, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
    return file;
  };
  save("2026-12-23-120000/summary.json", "{}");
  save("copy/messages.db");
  save(`sync/${PROFILE_SYNC_WORKSPACE_FILE}`, JSON.stringify({ format: PROFILE_SYNC_FORMAT }));
  const files = [save("2026-12-23-120000/bots/b1/notes.md"), save("copy/bots.json"), save("copy/files/plan.md"), save("sync/changes/001.json"), save("report.md"), save("site/changes/log.md")];
  staged = await stageLinks(files.map(linkTo).join(" "), { botId: process.platform === "win32" ? "bot-keeper" : "Bot-Keeper", roots: [own] });
  expect(staged.links.map((link) => link.name)).toEqual(["report.md", "log.md"]);
});

it("shares a bot's file when the app's own data holds the bot's folder, never that data in the folder", async () => {
  const own = workspaceDir("bot-app");
  mkdirSync(join(own, "app"), { recursive: true });
  const files = ["report.md", "app/state.md"].map((name) => join(own, name));
  for (const file of files) writeFileSync(file, "words");
  for (const [folder, shared] of [[DATA_DIR, ["report.md", "state.md"]], [join(own, "app"), ["report.md"]]] as const) {
    vi.stubEnv("OMB_USER_DATA", folder);
    staged = await stageLinks(files.map(linkTo).join(" "), { botId: "bot-app", roots: [own] });
    expect(staged.links.map((link) => link.name)).toEqual(shared);
    await staged.done();
  }
});

it("judges a zip by the copy it sends, not by the file that changed after it", async () => {
  const [secret, clean] = [zip(".env", "KEY=made-up"), zip("note", "KEY=made-up")];
  const file = put("bundle.zip", secret);
  utimesSync(file, 1_700_000_000, 1_700_000_000);
  const { secretInZip: judge } = await vi.importActual<typeof import("./secret-files.ts")>("./secret-files.ts");
  vi.mocked(secretInZip).mockImplementationOnce(async (...args) => {
    // the same size in the same tick of the disk's clock
    writeFileSync(file, clean);
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    return judge(...args);
  });
  const dir = join(root, "copies");
  mkdirSync(dir);
  expect(await copyLinks(linkTo(file), { botId: BOT, roots: [project] }, dir)).toEqual([]);
  expect(readFileSync(file)).toEqual(clean);
  const next = join(root, "next");
  mkdirSync(next);
  expect((await copyLinks(linkTo(file), { botId: BOT, roots: [project] }, next)).map((link) => link.name)).toEqual(["bundle.zip"]);
});

it("keeps a folder Start fresh set aside here, whatever its letter case", async () => {
  const aside = join(dirname(DATA_DIR), `${basename(DATA_DIR).toUpperCase()}-Backup-20261223`);
  mkdirSync(aside);
  try {
    writeFileSync(join(aside, "plan.md"), "words");
    staged = await stageLinks(linkTo(join(aside, "plan.md")), { botId: BOT, roots: [aside] });
    expect(staged.links).toEqual([]);
  } finally {
    removeTestData(aside);
  }
});

it("puts a page's own css, scripts, fonts and pictures inside it", async () => {
  put("site/img/logo.png", PNG);
  put("site/font.woff2", "font");
  put("site/css/base.css", "body{color:red}");
  put("site/css/main.css", "@import \"base.css\";\n@font-face{src:url('../font.woff2')}\n.a{background:url(../img/logo.png)}");
  put("site/lib/draw.js", "export const logo = 'img/logo.png';");
  put("site/app.js", "import { logo } from './lib/draw.js';\nconsole.log(logo);");
  const html = await page(put("site/index.html", `<!doctype html><!-- <img src="img/logo.png"> --><link rel="stylesheet" href="css/main.css"><style>.b{background:url("img/logo.png")}</style>
<img src="img/logo.png?v=2" srcset="img/logo.png 2x" alt="a > b"><script type="module" src="./app.js"></script><a href="about.html">About</a><img src="https://example.com/x.png">`));
  const png = data("image/png", PNG);
  const css = `@import url(${data("text/css;charset=utf-8", "body{color:red}")});\n@font-face{src:url(${data("font/woff2", "font")})}\n.a{background:url(${png})}`;
  const app = `import { logo } from '${data("text/javascript;charset=utf-8", `export const logo = '${png}';`)}';\nconsole.log(logo);`;
  expect(html).toContain('<!-- <img src="img/logo.png"> -->');
  expect(html).toContain(`href="${data("text/css;charset=utf-8", css)}"`);
  expect(html).toContain(`.b{background:url(${png})}`);
  expect(html).toContain(`<img src="${png}" srcset="${png} 2x" alt="a > b">`);
  expect(html).toContain(`src="${data("text/javascript;charset=utf-8", app)}"`);
  expect(html).toContain('<a href="about.html">About</a><img src="https://example.com/x.png">');
});

it("reads the links and prepares a page off the server's thread", async () => {
  vi.clearAllMocks();
  put("site/logo.png", PNG);
  expect(await page(put("site/index.html", '<img src="logo.png">'))).toBe(`<img src="${data("image/png", PNG)}">`);
  expect(markdownPictureTargets).not.toHaveBeenCalled();
  expect(selfContained).not.toHaveBeenCalled();
});

it("keeps the words of a page's data blocks, and still fills its scripts", async () => {
  put("site/photo.png", PNG);
  const block = (type: string) => `<script${type}>{"caption": "photo.png"}</script>`;
  const kept = [' type="application/json"', " type='application/ld+json' id=\"d\"", " type=text/template", ' data-type="module" type="importmap"'].map(block).join("");
  const run = ["", ' type="module"', " type=text/javascript", ' type="text/babel"', ' data-type="application/json"'].map(block).join("");
  expect(await page(put("site/index.html", kept + run))).toBe(kept + run.replaceAll("photo.png", data("image/png", PNG)));
});

it("puts every picture of a srcset inside the page, with or without a space after the comma", async () => {
  put("site/photo.png", PNG);
  put("site/large.png", Buffer.concat([PNG, PNG]));
  const [photo, large] = [data("image/png", PNG), data("image/png", Buffer.concat([PNG, PNG]))];
  const set = (value: string) => `<img srcset="${value}">`;
  const sets = (one: string, two: string) => [`${one} 1x,${two} 2x`, `${one} 1x, ${two} 2x`, `${one}, ${two} 2x`, `${two} 640w,\n ${one}`].map(set).join("");
  expect(await page(put("site/index.html", sets("photo.png", "large.png")))).toBe(sets(photo, large));
  expect(await page(put("site/index.html", set(`${photo} 1x,large.png 2x`)))).toBe(set(`${photo} 1x,${large} 2x`));
});

it("leaves out of a page what may not be shared, and still shares the page", async () => {
  writeFileSync(join(root, "secret.png"), PNG);
  put("site/.private/a.png", PNG);
  put("site/key.css", `/* -----BEGIN PRIVATE KEY-----\n${"A".repeat(80)}\n */`);
  const html = '<h1>Hi</h1><img src="../../secret.png"><img src=".private/a.png"><link rel="stylesheet" href="key.css"><img src="gone.png">';
  expect(await page(put("site/index.html", html))).toBe(html);
});

it("leaves a page's script, css and second page that hold a key here, and shares the page without them", async () => {
  put("site/app.js", `const key = "${KEY}";`);
  put("site/key.css", `/* ${KEY} */`);
  put("site/next.html", `<p>${KEY}</p>`);
  put("site/fine.html", "fine");
  const html = '<h1>Hi</h1><script src="app.js"></script><link rel="stylesheet" href="key.css"><a href="next.html">next</a><a href="fine.html">fine</a>';
  const bytes = readFileSync((await share(put("site/index.html", html)))[0]!.path);
  expect(bytes.includes(Buffer.from(KEY).toString("base64").slice(4, 40))).toBe(false);
  const site = openSite(bytes)!;
  expect([site.main.toString(), [...site.pages.keys()]]).toEqual([html, ["fine.html"]]);
});

it("brings the pages a page links to, one deep or more, each with its own files, and none that may not be shared", async () => {
  put("site/.git/HEAD", "ref");
  put("site/logo.png", PNG);
  put("site/docs/more.html", '<a href="../index.html">home</a><a href="deep/last.html">last</a>');
  put("site/docs/deep/last.html", "last");
  put("site/second page.html", '<img src="logo.png"><a href="docs/more.html">more</a></script>');
  put("site/.private/a.html", "private");
  put("site/notes.html", `-----BEGIN PRIVATE KEY-----\n${"A".repeat(80)}\n`);
  writeFileSync(join(root, "outside.html"), "outside");
  const html = '<a href="second%20page.html#top">second</a><a href=".private/a.html">a</a><a href="notes.html">b</a><a href="../../outside.html">c</a><a href="gone.html">d</a><a href="https://example.com/x.html">e</a>';
  const site = openSite((await share(put("site/index.html", html))).map((link) => readFileSync(link.path))[0]!)!;
  expect([site.main.toString(), site.at]).toEqual([html, "index.html"]);
  expect([...site.pages.keys()].map((at) => [at, sitePage(site, at)])).toEqual([
    ["second page.html", `<img src="${data("image/png", PNG)}"><a href="docs/more.html">more</a></script>`],
    ["docs/more.html", '<a href="../index.html">home</a><a href="deep/last.html">last</a>'],
    ["docs/deep/last.html", "last"],
  ]);
  // a page below the folder of the one it links to keeps its place
  const inner = openSite(readFileSync((await share(join(project, "site/docs/more.html")))[0]!.path))!;
  expect([inner.at, [...inner.pages.keys()]]).toEqual(["docs/more.html", ["index.html", "docs/deep/last.html", "second page.html"]]);
});

it("stops reading a site at the first page that no longer fits", async () => {
  put("site/small.html", "small");
  put("site/big.html", Buffer.alloc(SHARED_PAGE_MAX, "a"));
  put("site/after.html", "after");
  const file = put("site/index.html", '<a href="small.html">small</a><a href="big.html">big</a><a href="after.html">after</a>');
  const [link] = await share(file);
  expect([...openSite(readFileSync(link!.path))!.pages.keys()]).toEqual(["small.html"]);
  expect(link!.bytes).toBeLessThan(1000);
});

it("brings the nearest pages of a big site, and keeps the css and font they share once", async () => {
  put("site/font.woff2", Buffer.alloc(100 * 1024, 7));
  put("site/style.css", "@font-face{src:url(font.woff2)}");
  const head = '<link rel="stylesheet" href="style.css">';
  for (let n = 0; n < 1000; n++) put(`site/p${n}.html`, `${head}<p>${n}</p><a href="p${n + 1}.html">next</a>`);
  const [link] = await share(put("site/index.html", `${head}<a href="p0.html">first</a><a href="p500.html">middle</a>`));
  const site = openSite(readFileSync(link!.path))!;
  expect([...site.pages.keys()].slice(0, 4)).toEqual(["p0.html", "p500.html", "p1.html", "p501.html"]);
  expect([site.pages.size, site.files.length]).toEqual([400, 1]);
  expect(link!.bytes).toBeLessThan(600_000);
  const css = data("text/css;charset=utf-8", `@font-face{src:url(${data("font/woff2", Buffer.alloc(100 * 1024, 7))})}`);
  expect(sitePage(site, "p1.html")).toBe(`<link rel="stylesheet" href="${css}"><p>1</p><a href="p2.html">next</a>`);
});

it("shares the page alone when its files don't fit inside it", async () => {
  put("site/big.png", Buffer.concat([PNG, Buffer.alloc(SHARED_PAGE_MAX - PNG.length)]));
  const html = '<h1>Hi</h1><img src="big.png">';
  expect(await page(put("site/index.html", html))).toBe(html);
});

// last in this file: the reader is gone after it
it("ends the reader at a quit in the middle of a copy, then saves, then clears the copies", async () => {
  const links = Array.from({ length: 50 }, (_, at) => linkTo(put(`day-${at}.txt`, "day ".repeat(60_000)))).join(" ");
  const copies = join(DATA_DIR, "link-copies");
  const told = vi.fn();
  void stageLinks(links, { botId: BOT, roots: [project] }).then(told, told);
  const [answer] = readdirSync(copies);
  await vi.waitFor(() => expect(readdirSync(join(copies, answer!)).length).toBeGreaterThan(0), { timeout: 10_000, interval: 1 });
  expect(threads.map((worker) => worker.threadId > 0)).toEqual([true]);
  let atSave: unknown[] = [];
  await endLinkCopies(() => { atSave = [threads.map((worker) => worker.threadId), readdirSync(join(copies, answer!)).length > 0]; });
  // an ended thread has no id
  expect(atSave).toEqual([[-1], true]);
  expect(existsSync(copies)).toBe(false);
  expect(told).not.toHaveBeenCalled();
});
