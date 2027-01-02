import { describe, expect, it } from "vitest";
import type { Message } from "@/state/store";
import type { JoinedEntry } from "./team-rooms";
import { groupJobs, type JobPage } from "./group-jobs";
import { hostActivity, joinedActivity, updateActivity } from "./activity-pages";

const bot = { kind: "bot", id: "nova", name: "Nova" } as const;
const person = { kind: "person", id: "p1", name: "Mina" } as const;
const local = (n: number): Message => ({ id: `m${n}`, at: n, role: "bot", kind: "text", text: "Answer", from: { botId: bot.id, name: bot.name, color: "blue" }, turnEnd: true });
const remote = (n: number): JoinedEntry => ({ id: `m${n}`, seq: n, at: n, author: bot, text: "Answer" });

describe.each(["host", "joined"])("%s activity history", kind => {
  const page = (start: number, count: number) => {
    const range = Array.from({ length: count }, (_, i) => start + i);
    return kind === "host" ? hostActivity("chat", range.map(local), "") : joinedActivity("room", range.map(remote));
  };
  const ids = (page: JobPage) => page.lines.map(line => line.id);
  it("keeps its opening page and older cursor when chat prepends rows while answers arrive", async () => {
    const held = page(11, 207);
    const changed = updateActivity(held, page(1, 220));
    expect(ids(changed)).toEqual([...ids(held), "m218", "m219", "m220"]);
    expect(ids(await changed.older!())).toEqual(ids(page(11, 7)));
  });

  it("starts again at the fresh page when no shared row bridges a long absence", async () => {
    const held = page(1, 250);
    const fresh = page(1, 510);
    const resumed = updateActivity(held, fresh);
    expect(ids(resumed)).toEqual(ids(fresh));
    expect(ids(await resumed.older!())).toEqual(ids(page(111, 200)));
  });

  it("covers all 5,000 messages once with no extra fetch", async () => {
    let current = page(1, 5000);
    const seen = new Set(ids(current));
    expect(seen.size).toBe(200);
    while (current.older) {
      current = await current.older();
      for (const id of ids(current)) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
    }
    expect(seen.size).toBe(5000);
  });
});

it("does not repeat replies when a temporary last message is replaced", () => {
  const pending: Message = { ...local(3), placeholder: true };
  const held = hostActivity("chat", [local(2), pending], "");
  const fresh = hostActivity("chat", [local(1), local(2), local(4)], "");
  expect(updateActivity(held, fresh).lines.map(row => row.id)).toEqual(["m2", "m4"]);
  const finished = hostActivity("chat", [local(1), local(2), local(3)], "");
  expect(updateActivity(held, finished).lines.map(row => row.id)).toEqual(["m2", "m3"]);
});

it("finds a live ask by a reply or the group default when the host sends no target", () => {
  const entries = [remote(1), { ...remote(2), author: person, text: "Which day?", replyToId: "m1" }];
  const room = { ...joinedActivity("room", entries), bots: [bot], people: [person], host: "", me: person, working: [{ id: bot.id, since: 3 }] };
  expect(groupJobs(room)[0]).toMatchObject({ askId: "m2", asker: null });
  const page = joinedActivity("room", [{ ...remote(2), author: person, text: "Check Friday." }]);
  expect(groupJobs({ ...room, ...page, answers: { kind: "member", botId: bot.id } })[0]?.askId).toBe("m2");
  expect(groupJobs({ ...room, ...page, answers: { kind: "mentions" } })[0]?.askId).toBeUndefined();
});

it("finishes a held row in place and ignores previously unseen older posts", () => {
  const progress = { ...local(12), turnLineId: "m11", turnEnd: undefined };
  const held = hostActivity("chat", [progress], "");
  const changed = updateActivity(held, hostActivity("chat", [local(10), local(11), { ...progress, turnEnd: true }], ""));
  expect(changed.lines).toHaveLength(1);
  expect(changed.lines[0]!.progress).toBeUndefined();
});

it("keeps a waiting answer through a different cancellation and includes posts from departed bots", () => {
  const lines = [
    { id: "first", at: 1, author: person },
    { id: "later", at: 2, author: person },
    { id: "reply", at: 3, author: bot, tie: "first" },
    { id: "stop", at: 4, author: bot, tie: "later", end: "cancelled" as const },
    { id: "post", at: 5, author: { ...bot, id: "left" } },
  ];
  const jobs = groupJobs({ lines, bots: [bot], people: [person], host: "", me: person, working: [], needs: new Set([bot.id]) });
  expect(jobs.map(job => [job.id, job.state, job.asker])).toEqual([
    ["post", "done", undefined], ["stop", "cancelled", null], ["reply", "waiting", null],
  ]);
});

it("lists the files a bot linked in a joined group's History", () => {
  const file = (id: string, name: string, type = "text/plain") => ({ id, name, type, bytes: 9, sha256: "0" });
  const links = { "C:/w/report.html": file("A", "report.html"), "data.csv": file("B", "data.csv"), "logo.svg": file("C", "logo.svg"), "clip.mp4": file("D", "clip.mp4", "video/mp4") };
  const base = "/api/rooms/r1";
  const joined = joinedActivity(base, [{ ...remote(1), links }]).lines[0]!.files!();
  expect(joined.map(({ name, src, image, video }) => [name, src, image, video])).toEqual([
    ["report.html", base + "/files/A/page", false, false], ["data.csv", base + "/files/B", false, false], ["logo.svg", base + "/files/C/page", true, false], ["clip.mp4", base + "/files/D", false, true],
  ]);
  // an attached file opens the same way
  expect(joinedActivity(base, [{ ...remote(1), files: Object.values(links) }]).lines[0]!.files!()).toEqual(joined);
});
