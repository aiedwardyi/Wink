import { createServer } from "node:http";
import { mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { linkedFileSrc } from "../src/lib/chat-media.ts";
import { serveLinkedFile } from "./linked-files.ts";
import { botFiles } from "./testing/linked-fetch.ts";
import { openSse } from "./testing/sse.ts";

async function chat(files: Record<string, string>, text: (dir: string) => string) {
  const dir = realpathSync.native(botFiles(files));
  const server = createServer((req, res) => serveLinkedFile(req, res, {
    bearerOk: true, remoteKey: undefined, who: { from: "app" }, threadId: "t1", deviceId: "home",
    messages: () => [{ id: "m1", role: "bot", text: text(dir) }], writerDeviceId: () => "home", rootsFor: () => [dir],
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const src = (path: string) => at + linkedFileSrc("t1", path);
  const open = async (path: string) => {
    const stream = await openSse(src(path));
    onTestFinished(stream.close);
    return stream;
  };
  return { dir, src, open };
}
const link = (name: string) => (dir: string) => `[file](<${join(dir, name)}>)`;

it("tells an open file's state at once and after each change, also when it goes and comes back", async () => {
  const { dir, src, open } = await chat({ "docs/노트.md": "one" }, link("docs/노트.md"));
  const path = join(dir, "docs/노트.md");
  const mark = async () => (await fetch(src(path))).headers.get("x-file-mark");
  const stream = await open(path);
  const first = await mark();
  expect(first).toMatch(/^\d+-3$/);
  await stream.until((state) => state === first);
  writeFileSync(path, "one, two");
  await stream.until((state) => /-8$/.test(state));
  await vi.waitFor(async () => expect(stream.frames.at(-1)).toBe(await mark()));
  unlinkSync(path);
  await stream.until((state) => state === null);
  expect((await fetch(src(path))).headers.get("x-file-gone")).toBe("1");
  writeFileSync(join(dir, "docs/next.tmp"), "saved whole");
  renameSync(join(dir, "docs/next.tmp"), path);
  await stream.until((state) => /-11$/.test(state));
});

it("says nothing about the files beside it, and lets everybody rename the folders above it", async () => {
  const { dir, open } = await chat({ "a/b/plan.txt": "plan", "a/b/other.txt": "1" }, link("a/b/plan.txt"));
  const stream = await open(join(dir, "a/b/plan.txt"));
  await stream.until((state) => state !== null);
  writeFileSync(join(dir, "a/b/other.txt"), "22");
  mkdirSync(join(dir, "a/c"));
  renameSync(join(dir, "a"), join(dir, "z"));
  await stream.until((state) => state === null);
  expect(stream.frames).toHaveLength(2);
});

it("opens no line for a file no message links", async () => {
  const { dir, src } = await chat({ "plan.txt": "plan", "private.txt": "no" }, () => "nothing");
  expect((await fetch(src(join(dir, "private.txt")), { headers: { accept: "text/event-stream" } })).status).toBe(404);
});
