import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { IMAGE_MAX_BYTES } from "../attachments.ts";
import { screenFiles } from "./screen-files.mjs";
import { screenRoute } from "./screen.mjs";
import { screenSocket } from "./screen-socket.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#e6b325"/></svg>');

function capture() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  let headers;
  res.writeHead = (_status, value) => { headers = value; };
  return { res, result: () => ({ headers, body: Buffer.concat(chunks) }) };
}

function fixture(cwd) {
  const frames = [], replies = [];
  const res = Object.assign(new EventEmitter(), { end() {}, write(line) { replies.push(JSON.parse(line.slice(5))); } });
  const socket = { send(data) { frames.push(JSON.parse(data)); }, close() { this.closed = true; }, closed: false };
  const screen = { host: { origin: "http://127.0.0.1:8799", access: { rpc: () => socket } },
    t3ThreadId: "native", projectId: "project", current: () => ({ cwd }) };
  const channel = screenSocket(screen, res, "?orchestrationProtocol=2", () => {});
  function request(tag, payload = {}, id = "1") {
    return channel.receive([JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] })]);
  }
  return { frames, replies, request, screen };
}

test("the page is told it may read files, and the engine session keeps its own two permissions", async () => {
  const permissions = ["orchestration:read", "orchestration:operate"];
  const session = { authenticated: true, permissions, sessionMethod: "bearer-access-token", sessionId: "sid",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
  const scope = { t3ThreadId: "native", cwd: "folder", projectId: "project", host: { origin: "http://127.0.0.1:9",
    access: { session: async () => session } }, current: () => ({ cwd: "folder" }), reconnect() {} };
  const chat = { screen: async () => scope };
  const url = new URL("http://localhost/api/t3/screen/one/" + encodeURIComponent("native") + "/api/auth/session");
  const ask = async () => {
    const response = { setHeader() {}, writeHead() {}, end(value) { this.body = JSON.parse(value); } };
    await screenRoute({ method: "GET" }, response, url, "owner", () => ({ threadId: "one" }),
      () => ({ chat, run: fn => fn() }));
    return response.body;
  };
  const first = await ask();
  const second = await ask();
  assert.deepEqual(first.permissions, ["orchestration:read", "orchestration:operate", "filesystem:read"]);
  assert.deepEqual(second.permissions, first.permissions);
  assert.equal(session.permissions, permissions);
  assert.deepEqual(session.permissions, ["orchestration:read", "orchestration:operate"]);
  assert.equal(first.sessionId, "sid");
  assert.equal("scopes" in first, false);
});

test("a png and an svg in the bot folder load by absolute path, relative path and file link", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "named-pictures-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mine = join(root, "mine");
  const other = join(root, "other");
  await mkdir(mine);
  await mkdir(other);
  await writeFile(join(mine, "shot.png"), PNG);
  await writeFile(join(mine, "chart.svg"), SVG);
  await writeFile(join(mine, "notes.txt"), "hello");
  await writeFile(join(mine, "fake.png"), "not a picture");
  await writeFile(join(mine, "page.svg"), "<html><body>not a drawing</body></html>");
  await writeFile(join(other, "shot.png"), PNG);
  const huge = join(mine, "huge.png");
  const handle = await open(huge, "w");
  await handle.write(PNG);
  await handle.truncate(IMAGE_MAX_BYTES + 1);
  await handle.close();
  const files = screenFiles({ t3ThreadId: "native", current: () => ({ cwd: mine }) });
  const named = [
    ["absolute png", join(mine, "shot.png"), "image/png", PNG],
    ["relative png", "shot.png", "image/png", PNG],
    ["file link png", "./shot.png", "image/png", PNG],
    ["absolute svg", join(mine, "chart.svg"), "image/svg+xml", SVG],
    ["relative svg", "chart.svg", "image/svg+xml", SVG],
    ["file link svg", "./chart.svg", "image/svg+xml", SVG],
  ];
  for (const [label, path, mime, bytes] of named) {
    const link = await files.project({ _tag: "media-file", threadId: "native", path });
    const out = capture();
    await files.serve({ method: "GET" }, out.res, link.relativeUrl);
    const { headers, body } = out.result();
    assert.equal(headers["content-type"], mime, label);
    assert.equal(headers["x-content-type-options"], "nosniff", label);
    assert.equal(headers["content-security-policy"], "default-src 'none'; sandbox", label);
    assert.deepEqual(body, bytes, label);
  }
  const notes = await files.project({ _tag: "workspace-file", threadId: "native", path: join(mine, "notes.txt") });
  assert.match(notes.relativeUrl, /^\/api\/assets\//);
  for (const path of [
    join(other, "shot.png"),
    join(mine, "..", "other", "shot.png"),
    join(mine, "notes.txt"),
    join(mine, "fake.png"),
    join(mine, "page.svg"),
    huge,
  ]) {
    await assert.rejects(() => files.project({ _tag: "media-file", threadId: "native", path }), path);
  }
});

test("the page's picture request is answered here, and browsing, search, diffs and repository lists stay unanswered", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "named-grant-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "shot.png"), PNG);
  await writeFile(join(cwd, "chart.svg"), SVG);
  await writeFile(join(cwd, "note.txt"), "hello");
  const { frames, replies, request, screen } = fixture(cwd);
  await request("projects.readFile", { cwd, relativePath: "note.txt" });
  assert.equal(replies[0].exit.value?.contents, "hello");
  assert.equal(frames.length, 0);
  for (const [name, path] of [["shot.png", "shot.png"], ["chart.svg", "./chart.svg"]]) {
    await request("assets.createUrl", { resource: { _tag: "media-file", threadId: "native", path } }, name);
    assert.equal(frames.length, 0, name);
    assert.equal(replies.at(-1).exit._tag, "Success", name);
    const out = capture();
    await screen.files.serve({ method: "GET" }, out.res, replies.at(-1).exit.value.relativeUrl);
    assert.equal(out.result().headers["content-type"], name.endsWith(".svg") ? "image/svg+xml" : "image/png", name);
    assert.equal(out.result().headers["content-security-policy"], "default-src 'none'; sandbox", name);
  }
  for (const [tag, payload] of [
    ["filesystem.browse", { partialPath: cwd }],
    ["filesystem.getMetadata", { paths: [join(cwd, "note.txt")] }],
    ["workspace.listFolders", {}],
    ["workspace.scanFolders", {}],
    ["workspace.addTaskFolderRepository", { threadId: "native" }],
    ["projects.listEntries", { cwd }],
    ["projects.searchEntries", { cwd, query: "note" }],
    ["projects.searchContents", { cwd, query: "hello" }],
    ["vcs.refreshStatus", { cwd }],
    ["subscribeVcsStatus", { cwd }],
    ["review.getDiffPreview", { cwd }],
    ["sourceControl.lookupRepository", { cwd }],
  ]) {
    const before = frames.length;
    await request(tag, payload, tag);
    assert.equal(frames.length, before, tag);
    assert.equal(replies.at(-1).exit._tag, "Failure", tag);
  }
});

for (const source of ["file", "attachment", "saved picture"]) {
  test(`adding a ${source} link retires expired links even without uploads`, async t => {
    const cwd = await mkdtemp(join(tmpdir(), "chat-links-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "note.txt"), "hello");
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const files = screenFiles({ t3ThreadId: "native", current: () => ({ cwd }),
      media: { picture: () => ({ bytes: PNG, mime: "image/png" }) } });
    const picture = name => files.project({ _tag: "media-file", threadId: "native", path: "/api/attachments/" + name });
    const old = await picture("old.png");
    now = old.expiresAt;
    files.remember([{ threadId: "native", attachments: [{ id: "wink-new-png" }] }]);
    const current = source === "file" ? await files.project({ _tag: "workspace-file", threadId: "native", path: "note.txt" })
      : source === "attachment" ? await picture("current.png") : files.saved({ _tag: "attachment", attachmentId: "wink-new-png" });
    // Turning the clock back distinguishes a removed entry from one denied only by age.
    now--;
    const read = link => files.serve({ method: "GET" }, capture().res, link.relativeUrl);
    await assert.rejects(read(old), /File unavailable/);
    await read(current);
  });
}
