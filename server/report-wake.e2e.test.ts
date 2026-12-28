// Who may start the host's other bots from a group turn that a helper's report wakes, on the
// real server with fake engines. Helpers are opened over the terminal host's own launch route.
import { expect, it } from "vitest";
import { until, SENT, REFUSED, lead, side, api, newGroup, teammate, hostSays, held, idle, letGo, end, prompts, promptOf, notices, tool, messages, rebootWith, claim, earlierWebhookPane, recover, report, woken, reaches, reachesNobody, ownHelper, sharedHelper, routine } from "./testing/report-wake-host.ts";

it.each([["a group with teammates", true], ["a group of only the host's bots", false]])("in %s, a bot woken by its helper's report can message the other bots", async (_where, hosted) => {
  const tag = hosted ? "shared" : "own";
  const group = await newGroup(tag, hosted);
  await hostSays(group, `@Lead open a helper hold:${tag}-typed`);
  const typed = await held(`${tag}-typed`);
  const pane = await claim(typed);
  await end(typed);
  // the same helper again: a second report is still the host's
  for (const name of [`${tag}-first`, `${tag}-second`]) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(SENT);
    await end(turn);
    await until(() => expect(prompts().filter((text) => text.includes(`ask from ${name}`) || text.includes(`job from ${name}`)).length).toBeGreaterThanOrEqual(2));
    await idle();
  }
  const turn = await woken(await recover(pane), `${tag}-recovered`);
  expect(await messages(turn)).toEqual(SENT);
  await end(turn);
  expect(await notices(group)).toBe(0);
}, 180_000);

it("gives the host's report its own request when a teammate's report waits with it, and the teammate's none", async () => {
  const group = await newGroup("both");
  const petra = teammate(group);
  await hostSays(group, "@Lead open a helper hold:both-host");
  const host = await held("both-host");
  const own = await claim(host);
  await end(host);
  await petra("@Lead count the files hold:both-petra");
  const theirs = await held("both-petra");
  const other = await claim(theirs);
  await end(theirs);
  await hostSays(group, "@Lead wait hold:both-busy");
  const busy = await held("both-busy");
  await report(own, "DONE own-report hold:both-own");
  await report(other, "DONE other-report hold:both-other");
  letGo(busy);
  const first = await held("both-own");
  expect(promptOf(first)).not.toContain("other-report");
  expect(await messages(first)).toEqual(SENT);
  letGo(first);
  const second = await held("both-other");
  expect(await messages(second)).toEqual(REFUSED);
  await end(second);
  expect(prompts().filter((text) => text.includes("from both-other") && !text.includes("hold:"))).toEqual([]);
}, 180_000);

it("starts none of the host's other bots for a teammate who can make bots work, from their line or from a helper's report after it", async () => {
  const group = await newGroup("petra");
  const petra = teammate(group);
  await petra("@Lead have Mate look hold:petra-typed");
  const typed = await held("petra-typed");
  expect(await messages(typed)).toEqual(REFUSED);
  const pane = await claim(typed);
  await end(typed);
  for (const name of ["petra-first", "petra-second"]) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(REFUSED);
    await end(turn);
  }
  expect(prompts().filter((text) => /(ask|job) from petra-/.test(text) && !text.includes("hold:"))).toEqual([]);
  expect(await notices(group)).toBe(0);
}, 180_000);

it.each([["a teammate's", REFUSED], ["the host's", SENT]])("an alarm that %s turn set in the group: its messages to the host's other bots are %o", async (who, expected) => {
  const tag = expected === SENT ? "alarm-host" : "alarm-petra";
  const group = await newGroup(tag);
  const line = `@Lead check back later hold:${tag}-typed`;
  if (expected === SENT) await hostSays(group, line);
  else await teammate(group)(line);
  const typed = await held(`${tag}-typed`);
  expect(await tool(typed, "wake_me", { at: new Date(Date.now() + 1_800_000).toISOString(), note: `check hold:${tag}-rings` })).not.toMatch(/error/i);
  await end(typed);
  await rebootWith((routines) => {
    const alarm = routines.find((routine) => routine.sourceThreadId === group.threadId);
    expect(Boolean(alarm.guest), who).toBe(expected === REFUSED);
    alarm.nextRunAt = alarm.schedule.at = Date.now();
  });
  const rings = await held(`${tag}-rings`);
  expect(await messages(rings)).toEqual(expected);
  await end(rings);
  expect(await notices(group)).toBe(0);
}, 180_000);

it("gives no report of the host's helper a request once a teammate's turn used it, also under a new id", async () => {
  const group = await newGroup("used");
  const petra = teammate(group);
  await hostSays(group, "@Lead open a helper hold:used-host");
  const host = await held("used-host");
  const pane = await claim(host);
  await end(host);
  const before = await woken(pane, "used-before");
  expect(await messages(before)).toEqual(SENT);
  await end(before);
  await petra("@Lead have the helper count hold:used-petra");
  const theirs = await held("used-petra");
  await claim(theirs, pane);
  await end(theirs);
  for (const name of ["used-first", "used-second", "used-third"]) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(REFUSED);
    // the host's own work on it later doesn't make it theirs alone again
    if (name === "used-second") await claim(turn, pane);
    await end(turn);
  }
  const turn = await woken(await recover(pane), "used-recovered");
  expect(await messages(turn)).toEqual(REFUSED);
  await end(turn);
}, 180_000);

it("gives a webhook's helper no request, nor the host's helper a webhook used", async () => {
  const group = await newGroup("hook");
  await hostSays(group, "@Lead open a helper hold:hook-host");
  const host = await held("hook-host");
  const own = await claim(host);
  await end(host);
  const now = Date.now();
  await rebootWith((routines) => routines.push({ id: "hook-wake", name: "Wake", prompt: "hold:hook-turn", botId: lead.id, runOn: "maus", enabled: true, schedule: { type: "once", at: now },
    durationMinutes: 30, sourceThreadId: group.threadId, wake: true, webhook: true, nextRunAt: now, createdAt: now, updatedAt: now }));
  const hook = await held("hook-turn");
  const theirs = earlierWebhookPane(hook, group);
  earlierWebhookPane(hook, group, own);
  await end(hook);
  for (const [pane, name] of [[theirs, "hook-report"], [own, "hook-used"]] as const) {
    const turn = await woken(pane, name);
    expect(await messages(turn)).toEqual(REFUSED);
    await end(turn);
  }
}, 180_000);

it("lets the owner's typed line message the other bots while a shared helper's report waits", async () => {
  const { group, pane } = await sharedHelper("fold");
  await report(pane, "DONE folded-report");
  await hostSays(group, "@Lead ask Mate hold:fold-typed");
  const typed = await held("fold-typed");
  expect(promptOf(typed)).toContain("folded-report");
  const opened = await claim(typed);
  await reaches(group, typed);
  // the shared report had a part in that turn, so its new helper is not the owner's alone
  for (const name of ["fold-child", "fold-later"]) await reachesNobody(await woken(opened, name));
}, 180_000);

it("gives a helper opened while two bots answer side by side no request when a shared helper's report is in that answer", async () => {
  const { group, pane } = await sharedHelper("side");
  const own = await ownHelper(group, "side-own");
  await report(pane, "DONE side-report hold:side-typed");
  await hostSays(group, "@Lead @Mate what did the helper find?");
  const typed = await held("side-typed");
  expect(promptOf(typed)).toContain("what did the helper find?");
  expect(typed.terminal.env.OMB_THREAD_ID).not.toBe(group.threadId);
  const opened = await claim(typed);
  await claim(typed, own);
  await reaches(group, typed);
  for (const name of ["side-child", "side-later"]) await reachesNobody(await woken(opened, name));
  await reachesNobody(await woken(own, "side-used"));
}, 180_000);

it("gives the report of a helper the owner's question opened while two bots answer side by side its own request", async () => {
  const group = await newGroup("pair");
  await report(await ownHelper(group, "pair-own"), "DONE pair-report hold:pair-typed");
  await hostSays(group, "@Lead @Mate what did the helper find?");
  const typed = await held("pair-typed");
  expect(typed.terminal.env.OMB_THREAD_ID).not.toBe(group.threadId);
  const opened = await claim(typed);
  await reaches(group, typed);
  await reaches(group, await woken(opened, "pair-child"));
}, 180_000);

it.each([["alarm", { wake: true }], ["routine", {}]] as const)("lets the owner's own %s message the other bots while a shared helper's report waits", async (kind, extra) => {
  const id = "waiting-" + kind;
  const { group, pane } = await sharedHelper(id);
  await rebootWith((routines) => routines.push(routine(group, id, Date.now() + 1_800_000, extra)));
  await report(pane, "DONE report-" + id);
  await api(`routines/${id}/run`, "POST", {});
  const turn = await held(id);
  expect(promptOf(turn)).toContain("report-" + id);
  await reaches(group, turn);
}, 180_000);

it("lets the owner's line from their other PC message the other bots, and the report of the helper it opened", async () => {
  const group = await newGroup("seat");
  await teammate(group, "Edna", true)("@Lead ask Mate hold:seat-typed");
  const typed = await held("seat-typed");
  const pane = await claim(typed);
  await reaches(group, typed);
  await reaches(group, await woken(pane, "seat-report"));
}, 180_000);

it("gives a helper opened on a shared helper's second report no request", async () => {
  const { pane } = await sharedHelper("twice");
  await reachesNobody(await woken(pane, "twice-first"));
  const second = await woken(pane, "twice-second");
  const next = await claim(second);
  await reachesNobody(second);
  await reachesNobody(await woken(next, "twice-child"));
}, 180_000);

it("gives a helper opened on the report of an owner's helper that a webhook used no request", async () => {
  const group = await newGroup("hooked");
  const pane = await ownHelper(group, "hooked-host");
  await rebootWith((routines) => routines.push(routine(group, "hooked-turn", Date.now(), { wake: true, webhook: true })));
  const hook = await held("hooked-turn");
  earlierWebhookPane(hook, group, pane);
  await end(hook);
  const first = await woken(pane, "hooked-first");
  const next = await claim(first);
  await reachesNobody(first);
  await reachesNobody(await woken(next, "hooked-child"));
}, 180_000);

it("says on a reply in the bot's own chat that a helper's report began its turn", async () => {
  await api(`bots/${side.id}/messages`, "POST", { text: "open a helper hold:chat-typed" });
  const typed = await held("chat-typed");
  const pane = await claim(typed, undefined, side);
  await end(typed);
  await report(pane, "DONE chat-report", side);
  await until(async () => {
    const { messages: rows } = await api(`threads/${side.threadId}/messages`);
    expect(rows.flatMap((row: any) => (row.role === "bot" && row.kind === "text" ? [row.turnStart] : []))).toEqual(["typed", "note"]);
  });
}, 180_000);
