import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { githubStartKey, reviewedKeys, startsAcrossPcs } from "./routine-github.ts";
import { RoutineManager } from "./routines.ts";

const pulls = [7, 8, 9];
const shaOf = (number: number) => String(number).repeat(40);
let now: number;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "routine-github-receipt-"));
  now = Math.floor(Date.now() / 1000) * 1000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// What a PC on 1.0.359 tells the person's other PCs once its bot has started on the finished checks of a commit.
const receipt359 = (syncId: string, commit: string) => createHash("sha256").update(["reviewed", syncId, commit].join("\0")).digest("hex").slice(0, 16);

it("does not repeat reviews the other PC did on 1.0.359 once that PC is switched off", async () => {
  const from = now;
  const when = (ms: number) => new Date(from + ms).toISOString();
  const routes: Record<string, unknown> = {
    user: { login: "current" }, "repos/org/app": { private: false }, "repos/org/app/actions/runs": { workflow_runs: [] },
    "repos/org/app/pulls": pulls.map(number => ({
      number, user: { login: "writer" }, author_association: "MEMBER", title: "A made-up change",
      created_at: when(1000), updated_at: when(1000), state: "open", head: { sha: shaOf(number) },
    })),
  };
  for (const number of pulls) {
    const commit = "repos/org/app/commits/" + shaOf(number);
    routes[commit] = { author: { login: "writer" }, committer: { login: "writer" } };
    routes[commit + "/status"] = { statuses: [] };
    routes[commit + "/check-runs"] = { check_runs: [{ status: "completed", completed_at: when(20_000), conclusion: "success", app: { slug: "some-ci" } }] };
  }
  const desk = {
    deviceId: "desk", current: false, offline: false,
    prStarts: {
      [githubStartKey("shared", { event: "checks", repo: "org/app" })]: from,
      ...Object.fromEntries(pulls.map(number => [receipt359("shared", `org/app/${number}/checks/${shaOf(number)}`), 0])),
    },
  };
  const start = vi.fn(async () => {});
  let task = 0;
  const laptop = new RoutineManager({
    file: join(dir, "routines.json"), now: () => now,
    github: {
      device: "laptop",
      gh: async (_cwd, args) => `HTTP/2.0 200 OK\r\ndate: ${new Date(now).toUTCString()}\r\n\r\n${JSON.stringify(routes[args.at(-1)!.split("?")[0]!] ?? [])}`,
      ...startsAcrossPcs({ own: () => "laptop", syncId: () => "shared", owner: () => "desk", devices: () => [desk], publish: () => true }),
    },
    botState: () => "ready", createTask: () => ({ threadId: "task-" + task++ }), startTurn: start, startChatTurn: start,
  });
  laptop.create({ name: "Review", prompt: "Review it.", botId: "bot", schedule: { type: "github", event: "checks", repo: "org/app" } });
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      now += 60_000;
      await laptop.pollGithub();
      await laptop.tick();
      await new Promise(setImmediate);
    }
  };
  await minutes(3);
  expect(start).not.toHaveBeenCalled();
  desk.offline = true;
  await minutes(3);
  expect(laptop.listRuns().map(run => run.deliveryId)).toEqual([]);
  expect(start).not.toHaveBeenCalled();
});

it.each([
  ["1.0.359 reviewed this commit", [359], 1, "reviewed"],
  ["this version reviewed this outcome", [1], 1, "reviewed"],
  ["this version reviewed an earlier outcome of this commit", [1], 2, false],
  ["both told of this commit, this version of an earlier outcome", [359, 1], 2, false],
] as const)("%s", (_, told, asked, answer) => {
  const commit = "org/app/7/checks/" + shaOf(7);
  const prStarts = Object.fromEntries(told.flatMap(by => by === 359 ? [receipt359("shared", commit)] : reviewedKeys("shared", commit + "/" + by)).map(key => [key, 0]));
  const pcs = startsAcrossPcs({ own: () => "laptop", syncId: () => "shared", devices: () => [{ deviceId: "desk", current: false, prStarts }], publish: () => true });
  expect(pcs.elsewhere([{ botId: "bot", repo: "org/app", event: "checks", from: 0, at: asked, id: commit + "/" + asked }])).toEqual([answer]);
});

it("tells a PC on 1.0.359 of a review in the words it knows", () => {
  const commit = "org/app/7/checks/" + shaOf(7);
  expect(reviewedKeys("shared", commit + "/1")).toContain(receipt359("shared", commit));
});
