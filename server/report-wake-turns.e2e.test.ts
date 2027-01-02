// The second half of report-wake.e2e: guests, routines and turns that run side by side.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { JoinedEntry, JoinedState } from "./rooms/joined.ts";
import { until, SENT, REFUSED, type Bot, type Group, type Turn, home, dir, lead, mate, side, api, newBot, newGroup, inApp, teammate, nova, hostSays, held, letGo, end, prompts, promptOf, notices, tool, messages, rebootWith, claim, report, woken, started, reachesNobody, ownHelper, sharedHelper, routine } from "./testing/report-wake-host.ts";

it.each([["the owner's other PC", true], ["a teammate's PC", false]])("gives no request to a bot of %s that hands Lead a teammate's work, nor to the helpers Lead uses for it", async (_whose, ownersPc) => {
  const tag = ownersPc ? "handed-own" : "handed-petra";
  const group = await newGroup(tag);
  const earlier = await ownHelper(group, tag + "-host");
  teammate(group, "Petra", ownersPc);
  const robin = teammate(group, "Robin");
  const bot = await nova(group, "Petra");
  await bot(`@Lead check the notes hold:${tag}-turn`, await robin("@Nova have Lead check the notes"));
  const turn = await held(tag + "-turn");
  const opened = await claim(turn);
  await claim(turn, earlier);
  await reachesNobody(turn);
  await reachesNobody(await woken(opened, tag + "-opened"));
  await reachesNobody(await woken(earlier, tag + "-earlier"));
}, 180_000);

/** A guest of a group this PC joined has a bot here ask `bot`, whose turn uses the helper. */
const guestUses = async (tag: string, bot: Bot, line: string, pane: string) => {
  const clerk = await newBot("River");
  await api("joined/rooms");
  const roomId = tag + "-room", team = "tb-" + tag.padEnd(16, "A").slice(0, 15).replace(/[^A-Za-z]/g, "A") + "3", me = { id: "p1", name: "Sam" }, guest = { id: "p2", name: "Robin" };
  const door = async (name: string, command: { op: "seed"; roomId: string; bots: { id: string; botId: string }[]; state: JoinedState } | { op: "line"; roomId: string; entry: Omit<JoinedEntry, "seq" | "at"> }) => {
    const file = join(home, "door", name), log = join(home, "door", "out.ndjson");
    writeFileSync(file, JSON.stringify(command));
    renameSync(file, join(home, "door", "in", name));
    await until(() => {
      const ack = existsSync(log) && readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((line) => line.ack === name);
      expect(ack).toEqual({ ack: name });
    });
  };
  await door(tag + "-seed.json", { op: "seed", roomId, bots: [{ id: team, botId: clerk.id }], state: { version: 1, roomName: "Joined", instructions: "", host: "Host", me, people: [me, guest],
    bots: [{ id: "b1", name: "HostBot", color: "blue" }], teamBots: [{ id: team, name: "Clerk", color: "teal", owner: me.id }] } });
  await inApp({ group: line, joinedWorks: roomId, person: guest.id });
  await door(tag + "-line.json", { op: "line", roomId, entry: { id: tag + "-asked", author: { ...guest, kind: "person" }, text: `@Clerk ask them hold:${tag}-guest` } });
  const asked = await held(tag + "-guest");
  const answer = tool(asked, "ask_bot", { bot_id: bot.id, message: `give your helper work hold:${tag}-peer` });
  const peer = await held(tag + "-peer");
  await claim(peer, pane, bot);
  letGo(peer);
  expect(await answer).toContain("replied");
  await end(asked);
};

it("gives the owner's helper no request once a guest of a joined group had it work through another bot", async () => {
  const group = await newGroup("bridge");
  const pane = await ownHelper(group, "bridge-host");
  await guestUses("bridge", lead, group.id, pane);
  await reachesNobody(await woken(pane, "bridge-report"));
}, 180_000);

it("gives a helper opened on the second report of a helper from a teammate's alarm no request", async () => {
  const group = await newGroup("rings");
  await teammate(group)("@Lead check back later hold:rings-typed");
  const typed = await held("rings-typed");
  expect(await tool(typed, "wake_me", { at: new Date(Date.now() + 1_800_000).toISOString(), note: "check hold:rings-alarm" })).not.toMatch(/error/i);
  await end(typed);
  await rebootWith((routines) => {
    const alarm = routines.find((each) => each.sourceThreadId === group.threadId);
    alarm.nextRunAt = alarm.schedule.at = Date.now();
  });
  const alarm = await held("rings-alarm");
  const pane = await claim(alarm);
  await reachesNobody(alarm);
  await reachesNobody(await woken(pane, "rings-first"));
  const second = await woken(pane, "rings-second");
  const next = await claim(second);
  await reachesNobody(second);
  await reachesNobody(await woken(next, "rings-child"));
}, 180_000);

it("gives a helper from before this version no request", async () => {
  const group = await newGroup("older");
  const pane = randomUUID();
  const db = new DatabaseSync(join(dir, "messages.db"), { timeout: 5_000 });
  try { db.prepare("INSERT INTO pane_origins VALUES (?, ?, ?, NULL)").run(pane, lead.id, group.threadId); } finally { db.close(); }
  await reachesNobody(await woken(pane, "older-report"));
}, 180_000);

it.each(["a teammate's line", "a line of that PC's bot"])("gives a turn that answers the owner's line from their other PC together with %s no request", async (rider) => {
  const tag = rider === "a teammate's line" ? "one-petra" : "one-nova";
  const group = await newGroup(tag, true, [lead]);
  const owner = teammate(group, "Edna", true), petra = teammate(group);
  const bot = await nova(group, "Edna");
  await hostSays(group, `@Lead wait hold:${tag}-busy`);
  const busy = await held(tag + "-busy");
  await owner("@Lead count the owner-files");
  if (tag === "one-petra") await petra(`@Lead count the petra-files hold:${tag}-both`);
  else await bot(`@Lead count the petra-files hold:${tag}-both`, await petra("@Nova have Lead count"));
  letGo(busy);
  const both = await held(tag + "-both");
  expect(promptOf(both)).toMatch(/asked you: "[^"]*owner-files.*asked you: "[^"]*petra-files/);
  const pane = await claim(both);
  await reachesNobody(both);
  await reachesNobody(await woken(pane, tag + "-report"));
}, 180_000);

it("gives a report of the owner's helper no request while a shared helper's report comes with it, and one when it comes alone", async () => {
  const { group, pane } = await sharedHelper("mixed");
  const own = await ownHelper(group, "mixed-own");
  const work = async (id: string, panes: string[]) => {
    await hostSays(group, "@Lead give them work hold:" + id);
    const turn = await held(id);
    for (const each of panes) await claim(turn, each);
    await end(turn);
  };
  await work("mixed-line", [pane, own]);
  await report(pane, "DONE shared-one");
  await report(own, "DONE own-one hold:mixed-first");
  const first = await held("mixed-first");
  expect(promptOf(first)).toContain("shared-one");
  await reachesNobody(first);
  await work("mixed-next", [own]);
  await report(pane, "DONE shared-two hold:mixed-second");
  await report(own, "DONE own-two hold:mixed-alone");
  const second = await held("mixed-second");
  expect(promptOf(second)).not.toContain("own-two");
  expect(await messages(second)).toEqual(REFUSED);
  letGo(second);
  const alone = await held("mixed-alone");
  expect(promptOf(alone)).not.toContain("shared-two");
  expect(await messages(alone)).toEqual(SENT);
  await end(alone);
}, 180_000);

const asks = async (turn: Turn, expected: typeof SENT) => expect(await messages(turn), turn.name).toEqual(expected);
const works = (group: Group, bots: Bot[]) => until(async () => {
  const now = (await api("bots?messages=0")).groups.find((each: any) => each.id === group.id);
  expect([...new Set([now.busyBotId, ...now.replying.map((run: any) => run.id)].filter(Boolean))].sort()).toEqual(bots.map((bot) => bot.id).sort());
});

it("keeps each bot's own request while the owner's bot works and a teammate's line starts another beside it", async () => {
  const group = await newGroup("beside", true, [lead, side, mate]);
  const petra = teammate(group);
  await hostSays(group, "@Lead open a helper hold:beside-lead");
  const mine = await held("beside-lead");
  await petra("@Side open a helper hold:beside-side");
  const theirs = await held("beside-side");
  const own = await claim(mine), other = await claim(theirs, undefined, side);
  await asks(theirs, REFUSED);
  await asks(mine, SENT);
  letGo(theirs);
  await end(mine);

  // both helpers report in the same second
  await Promise.all([report(own, "DONE own hold:beside-own"), report(other, "DONE other hold:beside-other", side)]);
  const [first, second] = await Promise.all([held("beside-own"), held("beside-other")]);
  await Promise.all([asks(first, SENT), asks(second, REFUSED)]);
  const ownChild = await claim(first), otherChild = await claim(second, undefined, side);

  // the teammate's ends first, and its helper reports while the owner's works on
  letGo(second);
  await works(group, [lead]);
  const later = await woken(otherChild, "beside-other-later", side);
  await asks(later, REFUSED);
  await asks(first, SENT);
  // then the owner's ends first
  letGo(first);
  await works(group, [side]);
  const last = await woken(ownChild, "beside-own-later");
  await asks(last, SENT);
  await asks(later, REFUSED);
  letGo(later);
  await end(last);
  expect(await notices(group)).toBe(0);
  for (const name of ["beside-side", "beside-other", "beside-other-later"]) expect(started(name), name).toEqual([0, 0]);
}, 180_000);

it("gives a line the owner adds to a working bot to that bot alone, never to a teammate's turn in the main chat", async () => {
  const group = await newGroup("joins", true, [lead, side, mate]);
  await teammate(group)("@Lead count the files hold:joins-lead");
  const theirs = await held("joins-lead");
  await hostSays(group, "@Side draw it hold:joins-side");
  const mine = await held("joins-side");
  await hostSays(group, "@Side make it blue");
  await until(() => expect(prompts().filter((text) => text.includes("make it blue")).length).toBe(1));
  const pane = await claim(theirs);
  await asks(theirs, REFUSED);
  await asks(mine, SENT);
  letGo(mine);
  await end(theirs);
  await reachesNobody(await woken(pane, "joins-report"));
}, 180_000);

it.each(["their bot", "a webhook", "an alarm a teammate set", "a helper two people used", "a guest of another group"])("gives a turn that %s starts beside the owner's bot none of the owner's request, nor its helper, and leaves the owner's whole", async (who) => {
  const tag = "next-" + who.replace(/\W/g, "").slice(-6);
  const group = await newGroup(tag, true, [lead, side, mate]);
  const petra = teammate(group);
  const name = tag + "-side";
  // the owner's own routine: it may message the bots itself, its helper may not
  const itself = who === "a webhook";
  let start = async () => {};
  if (who === "their bot") {
    const robin = teammate(group, "Robin");
    const bot = await nova(group, "Petra");
    start = async () => { await bot(`@Side check the notes hold:${name}`, await robin("@Nova have Side check the notes")); };
  } else if (who === "a webhook") {
    await rebootWith((routines) => routines.push({ ...routine(group, name, Date.now() + 1_800_000, { webhook: true }), botId: side.id }));
    start = () => api(`routines/${name}/run`, "POST", {});
  } else if (who === "an alarm a teammate set") {
    await petra(`@Side check back later hold:${tag}-typed`);
    const typed = await held(tag + "-typed");
    expect(await tool(typed, "wake_me", { at: new Date(Date.now() + 1_800_000).toISOString(), note: "check hold:" + name })).not.toMatch(/error/i);
    await end(typed);
    const alarm = JSON.parse(readFileSync(join(dir, "routines.json"), "utf8")).routines.find((each: any) => each.sourceThreadId === group.threadId);
    expect(alarm.guest).toBe(true);
    start = () => api(`routines/${alarm.id}/run`, "POST", {});
  } else {
    const pane = await ownHelper(group, tag + "-host", side);
    if (who === "a guest of another group") await guestUses(tag, side, group.id, pane);
    else {
      await petra(`@Side give the helper work hold:${tag}-petra`);
      const used = await held(tag + "-petra");
      await claim(used, pane, side);
      await end(used);
    }
    start = () => report(pane, "DONE again hold:" + name, side);
  }
  await hostSays(group, `@Lead open a helper hold:${tag}-lead`);
  const mine = await held(tag + "-lead");
  await start();
  const theirs = await held(name);
  await works(group, [lead, side]);
  const own = await claim(mine), other = await claim(theirs, undefined, side);
  await asks(theirs, itself ? SENT : REFUSED);
  await asks(mine, SENT);
  letGo(theirs);
  await works(group, [lead]);
  const child = await woken(other, tag + "-child", side);
  await asks(child, REFUSED);
  letGo(child);
  await end(mine);
  await asks(await woken(own, tag + "-own"), SENT);
  expect(started(name), name).toEqual(itself ? [1, 1] : [0, 0]);
  expect(started(tag + "-child")).toEqual([0, 0]);
}, 180_000);
