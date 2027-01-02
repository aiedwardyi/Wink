import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { reportOwnerHash } from "../../shared/team-report.ts";
import { listDevices } from "../device-sync.ts";
import { isForeignReport } from "../pane-wake.ts";
import { loadOrCreateIdentity } from "../phone-relay/store.ts";
import { TestCa } from "../phone-relay/testing/pki.ts";
import { loadProfileSyncSettings, saveProfileSyncSettings } from "../profile-sync.ts";
import { Store } from "../store.ts";
import { claimTeamReports, reportOwnerPost } from "../team-report-owner.ts";
import { harnessFetch, spawnHarness, stopHarness } from "../testing/harness-auth.ts";
import { freePortBlock } from "../testing/ports.ts";
import { evalSlice, sliceBetween } from "../testing/source-slice.ts";
import { createFixtureHome, removeTestData, testHome } from "../testing/test-home.ts";

const server = join(import.meta.dirname, "..");
const source = readFileSync(join(server, "index.ts"), "utf8");
const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 100 });

function pc(name: string) {
  const home = createFixtureHome("omb-known-");
  const dataDir = join(home, ".orbit");
  let child: ChildProcess;
  let base = "";
  let stderr = "";
  const api = async (method: string, path: string, body?: object) => {
    const response = await harnessFetch(base + "/api/" + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await response.text();
    if (!response.ok) throw new Error(name + " " + method + " " + path + ": " + response.status + " " + text + " " + stderr);
    return JSON.parse(text);
  };
  return {
    dataDir, api,
    async start(ca: TestCa, host: string, port: number, peer: number) {
      const { keyPem, certPem } = await ca.issue(host);
      writeFileSync(join(home, "relay.json"), JSON.stringify({ host, key: keyPem, cert: certPem, ca: ca.certPem, port: port + 2, peer: peer + 2 }));
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, "config.json"), JSON.stringify({ profile: { name }, features: { memoryNotes: false } }));
      base = "http://127.0.0.1:" + port;
      child = spawnHarness(process.execPath, ["--import", new URL("../testing/team-room-hook.ts", import.meta.url).href, join(server, "index.ts")], {
        cwd: join(server, ".."),
        env: {
          ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec"].map((key) => [key, process.env[key]])),
          HOME: home, USERPROFILE: home, OMB_PORT: String(port), CODEX_HOME: join(home, ".codex"),
          APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
        },
      });
      child.stdout!.resume();
      child.stderr!.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
      await until(async () => expect((await harnessFetch(base + "/api/health").catch(() => null))?.ok, stderr).toBe(true));
    },
    async stop() {
      await stopHarness(child);
      removeTestData(home);
    },
  };
}

const owner = pc("Ada");
const member = pc("Ben");
let folder: string;
let label: string;

beforeAll(async () => {
  folder = mkdtempSync(join(testHome(), "known-sync-"));
  for (const side of [owner, member]) mkdirSync(side.dataDir, { recursive: true });
  saveProfileSyncSettings(owner.dataDir, { ...loadProfileSyncSettings(owner.dataDir), deviceId: "owner-home", folder });
  label = loadOrCreateIdentity(member.dataDir).label;
  const port = await freePortBlock([0, 1, 2, 3, 4, 5]);
  const ca = await TestCa.create();
  await Promise.all([owner.start(ca, "abcdefghijklmnop.wink.test", port, port + 3), member.start(ca, "ponmlkjihgfedcba.wink.test", port + 3, port)]);
  await owner.api("PUT", "devices/name", { name: "Ada's PC" });
}, 60_000);
afterAll(async () => { await Promise.all([owner.stop(), member.stop()]); });

const record = () => JSON.parse(readFileSync(join(folder, "devices", "owner-home.json"), "utf8"));

/** The owner's laptop, which holds no group, files a report the link service proved to come from the member's PC. */
async function startsNormalTurn(): Promise<boolean> {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const chief = store.createBot({ name: "Chief" }, { seedMessages: false });
  store.setChiefOfStaff(chief.id);
  const ownDevices = evalSlice<() => { host: string }[]>({
    phoneAccess: { presenceHost: () => null }, thisPcName: () => "Laptop", hostedMemberLabels: () => [], listDevices, googleSync: {},
    profileSyncSettings: { folder, deviceId: "owner-laptop" },
  }, sliceBetween(source, "const ownDevices =", "startTeamSnagOwner({", "server/index.ts") + "return ownDevices;", "ownDevices");
  const email = "ada@example.test", hash = reportOwnerHash(email);
  const report = {
    id: "a".repeat(32), owner: hash, at: 1, bot: { id: "helper", name: "Helper" }, threadId: "t", branchId: "b", selectedMessageId: "a", requestMessageId: "r",
    summary: "Export stopped", diagnosis: "Unknown", originals: [], images: [], diagnostics: "", incident: { engine: "unknown", model: "unknown", version: "unknown" },
    current: { engine: "fixture", model: "fixture", version: "fixture" }, missing: [],
  };
  await claimTeamReports({
    dir: mkdtempSync(join(testHome(), "known-inbox-")), base: () => "wink.test", baked: null, owner: hash, email: () => email,
    tokens: { idToken: () => null, freshIdToken: async () => "token" }, ownDevices, ...reportOwnerPost(store, "owner-laptop"),
    fetchImpl: async (url) => Response.json(String(url).endsWith("/claim") ? { reports: [{ report, label, subHash: "sender", received: 1, filed: false }] } : {}),
  });
  return !isForeignReport(store.messagesFor(chief.threadId).at(-1)!);
}

it("knows a member's PC on every PC of the owner, only while the member is in the group and may make bots work", async () => {
  const { bot } = await owner.api("POST", "bots", { notifications: false });
  const { group } = await owner.api("POST", "groups", { name: "Crew", memberIds: [bot.id], hosted: true });
  const rooms = "rooms/" + group.hosted.roomId;
  const join = async () => {
    const { code } = await owner.api("POST", rooms + "/invites");
    const { room } = await member.api("POST", "joined/join", { code });
    await until(async () => expect((await member.api("GET", "joined/rooms/" + room.roomId)).room.link).toBe("live"));
    return room.me.id as string;
  };
  const person = await join();
  const works = (on: boolean) => owner.api("POST", rooms + "/people/" + person + "/works", { on });

  expect(record().memberLabels).toBeUndefined();
  expect(await startsNormalTurn()).toBe(false);

  await works(true);
  await until(() => expect(record().memberLabels).toEqual([label]));
  expect(await startsNormalTurn()).toBe(true);

  const shown = await Promise.all([
    owner.api("GET", "bots"), owner.api("GET", "threads/" + group.threadId + "/messages"),
    member.api("GET", "joined/rooms/" + group.hosted.roomId), member.api("GET", "joined/rooms"),
  ]);
  expect(shown[0].groups).toHaveLength(1);
  expect(JSON.stringify(shown)).not.toContain(label);

  await works(false);
  await until(() => expect(record().memberLabels).toBeUndefined());
  expect(await startsNormalTurn()).toBe(false);

  await works(true);
  await until(() => expect(record().memberLabels).toEqual([label]));
  await member.api("POST", "joined/rooms/" + group.hosted.roomId + "/leave");
  await until(() => expect(record().memberLabels).toBeUndefined());

  const again = await join();
  await owner.api("POST", rooms + "/people/" + again + "/works", { on: true });
  await until(() => expect(record().memberLabels).toEqual([label]));
  await owner.api("DELETE", rooms + "/people/" + again);
  await until(() => expect(record().memberLabels).toBeUndefined());
  expect(await startsNormalTurn()).toBe(false);
}, 60_000);

it("starts the normal turn for a new member once the owner shared one bot there, never for a teammate's shared bot alone", async () => {
  const { bot } = await owner.api("POST", "bots", { notifications: false });
  const { group } = await owner.api("POST", "groups", { name: "Shared", memberIds: [bot.id], hosted: true });
  const room = "rooms/" + group.hosted.roomId, joined = "joined/" + room;
  const { code } = await owner.api("POST", room + "/invites");
  await member.api("POST", "joined/join", { code });
  await until(async () => expect((await member.api("GET", joined)).room.link).toBe("live"));
  const share = (side: typeof owner, path: string, id: string, on: boolean) => side.api("POST", path + "/bots/" + id + "/share", { on });

  const mine = (await member.api("POST", "bots", { notifications: false })).bot;
  await member.api("PATCH", "bots/" + mine.id, { name: "Beta" });
  const { bot: beta } = await member.api("POST", joined + "/bots", { botId: mine.id });
  await share(member, joined, beta.id, true);
  await until(async () => expect((await member.api("GET", joined)).room.state.teamBots[0]?.shared).toBe(true));
  expect(record().memberLabels).toBeUndefined();
  expect(await startsNormalTurn()).toBe(false);

  await share(owner, room, bot.id, true);
  await until(() => expect(record().memberLabels).toEqual([label]));
  expect(await startsNormalTurn()).toBe(true);

  await share(owner, room, bot.id, false);
  await until(() => expect(record().memberLabels).toBeUndefined());
  expect(await startsNormalTurn()).toBe(false);
}, 60_000);
