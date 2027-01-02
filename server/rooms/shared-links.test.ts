import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { markdownPictureTargets } from "../../shared/markdown-pictures.ts";
import { DATA_DIR } from "../config.ts";
import { stageLinks } from "../shared-files.ts";
import { Store } from "../store.ts";
import { createFixtureHome, removeTestData } from "../testing/test-home.ts";
import type { HostedGroup } from "./asks.ts";
import { closeRoomsDb, createRoom } from "./db.ts";
import type { GuestClient } from "./guest-client.ts";
import type { JoinedEntry } from "./joined.ts";
import { writeRoomEntry } from "./mirror.ts";
import { shareHostLinks, shareMemberLinks } from "./shared-links.ts";

vi.mock("../../shared/markdown-pictures.ts", { spy: true });
vi.mock("node:worker_threads", { spy: true });

let project = "";
beforeEach(() => {
  project = createFixtureHome("links-");
});
afterEach(() => {
  closeRoomsDb();
  removeTestData(project);
});

it("reads an answer once for its 20 links, off the server's thread", async () => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot();
  const group = store.createGroup("Team", [bot.id], false, undefined, undefined, { roomId: createRoom("Team").id }) as HostedGroup;
  const names = Array.from({ length: 20 }, (_, at) => `part-${at}.csv`);
  for (const name of names) writeFileSync(join(project, name), name);
  const { entry, message } = writeRoomEntry(store, group, { author: { kind: "bot", id: bot.id, name: "Wink" }, text: names.map((name) => `| [${name}](./${name}) |`).join("\n") });
  vi.clearAllMocks();
  await shareHostLinks(store, group, entry.id, stageLinks(entry.text, { botId: bot.id, roots: [project] }));
  expect(Object.values(store.row(group.threadId, message.id)!.roomLinks!).map((file) => file.name)).toEqual(names);
  expect(markdownPictureTargets).not.toHaveBeenCalled();
  expect(Worker).toHaveBeenCalledTimes(1);
});

const copies = () => readdirSync(join(DATA_DIR, "link-copies"));
const line = (id: string, text: string): JoinedEntry => ({ seq: 1, id, at: 1, author: { kind: "bot", id: "tb", name: "Wink" }, text });
function door(takes: boolean | undefined = true) {
  const uploads: string[] = [];
  return {
    uploads,
    takesLinks: () => takes,
    resend: ((_room, post) => post()) as GuestClient["resend"],
    upload: vi.fn<GuestClient["upload"]>(async (_room, body, name) => {
      uploads.push(Buffer.concat(await (body as Readable).toArray()).toString());
      return { ok: true, value: { id: "file-" + uploads.length, name, type: "text/plain", bytes: 1, sha256: "0" } };
    }),
    linkFiles: vi.fn<GuestClient["linkFiles"]>(async () => ({ ok: true, value: { ok: true } })),
    linksOver: vi.fn<GuestClient["linksOver"]>(async () => ({ ok: true, value: { ok: true } })),
    discard: vi.fn<GuestClient["discard"]>(async () => ({ ok: true, value: { ok: true } })),
  };
}

it("puts each part's own files on that part, in the version of the answer, whenever the host takes it", async () => {
  const [a, b] = ["a.csv", "b.csv"].map((name) => join(project, name).replaceAll("\\", "/"));
  for (const path of [a!, b!]) writeFileSync(path, "then");
  const client = door();
  const parts = [`[a](${a})`, `[b](${b})`];
  let take = (_line?: JoinedEntry) => {};
  const second = new Promise<JoinedEntry | undefined>((resolve) => (take = resolve));
  const staging = stageLinks(parts.join(" "), { botId: "bot", roots: [project] });
  const sharing = shareMemberLinks(client, "r1", staging, [Promise.resolve(line("e1", parts[0]!)), second]);
  await vi.waitFor(() => expect(client.linkFiles).toHaveBeenCalledWith("r1", "e1", { [a!]: "file-1" }));
  writeFileSync(b!, "later");
  take(line("e2", parts[1]!));
  await sharing;
  expect(client.linkFiles.mock.calls.slice(1)).toEqual([["r1", "e2", { [b!]: "file-2" }]]);
  expect(client.linksOver.mock.calls).toEqual([["r1", "e1"], ["r1", "e2"]]);
  expect(client.uploads).toEqual(["then", "then"]);
  expect(copies()).toEqual([]);
});

it("sends a file and its link again when the host was only busy", async () => {
  writeFileSync(join(project, "a.csv"), "words");
  const client = door();
  client.resend = async (_room, post) => {
    for (;;) {
      const reply = await post();
      if (reply.ok || reply.status < 500) return reply;
    }
  };
  client.upload.mockImplementationOnce(async () => ({ ok: false, status: 503, error: "busy" }));
  client.linkFiles.mockImplementationOnce(async () => ({ ok: false, status: 503, error: "busy" }));
  await shareMemberLinks(client, "r1", stageLinks("[a](a.csv)", { botId: "bot", roots: [project] }), [Promise.resolve(line("e1", "[a](a.csv)"))]);
  expect(client.uploads).toEqual(["words"]);
  expect(client.linkFiles.mock.calls).toEqual([["r1", "e1", { "a.csv": "file-1" }], ["r1", "e1", { "a.csv": "file-1" }]]);
  expect(client.discard).not.toHaveBeenCalled();
});

it("ends the wait for a file the host can't take twice, and for copies that failed here, and says nothing of a line with no link", async () => {
  writeFileSync(join(project, "a.csv"), "words");
  const client = door();
  let tries = 0;
  client.resend = async (_room, post) => {
    for (;;) {
      const reply = await post();
      if (reply.ok || ++tries === 3) return reply;
    }
  };
  client.upload.mockImplementation(async () => ({ ok: false, status: 507, error: "this room is out of space for files" }));
  const posted = () => [Promise.resolve(line("e1", "[a](a.csv)")), Promise.resolve(line("e2", "All done."))];
  await shareMemberLinks(client, "r1", stageLinks("[a](a.csv)", { botId: "bot", roots: [project] }), posted());
  // after the second and the third miss, and at the end
  expect(client.linksOver.mock.calls).toEqual([["r1", "e1"], ["r1", "e1"], ["r1", "e1"]]);
  client.linksOver.mockClear();
  await expect(shareMemberLinks(client, "r1", Promise.reject(new Error("disk full")), posted())).rejects.toThrow("disk full");
  expect(client.linksOver.mock.calls).toEqual([["r1", "e1"]]);
});

it.each([
  ["the host never took", true, undefined],
  ["an older host took", false, line("e1", "[a](a.csv)")],
] as const)("uploads nothing for a line %s, and keeps no copy", async (_name, takes, posted) => {
  writeFileSync(join(project, "a.csv"), "words");
  const client = door(takes);
  await shareMemberLinks(client, "r1", stageLinks("[a](a.csv)", { botId: "bot", roots: [project] }), [Promise.resolve(posted)]);
  expect(client.upload).not.toHaveBeenCalled();
  expect(copies()).toEqual([]);
});

it("keeps no copy behind a name every object has", async () => {
  const store = new Store(() => ({ instanceId: "fake", model: "m" }));
  const bot = store.createBot();
  const group = store.createGroup("Odd", [bot.id], false, undefined, undefined, { roomId: createRoom("Odd").id }) as HostedGroup;
  const names = ["__proto__", "constructor", "toString", "plan.csv"];
  for (const name of names) writeFileSync(join(project, name), name);
  const { entry, message } = writeRoomEntry(store, group, { author: { kind: "bot", id: bot.id, name: "Wink" }, text: names.map((name) => `[x](${name})`).join(" ") });
  await shareHostLinks(store, group, entry.id, stageLinks(entry.text, { botId: bot.id, roots: [project] }));
  expect(Object.keys(store.row(group.threadId, message.id)!.roomLinks!)).toEqual(["plan.csv"]);
});
