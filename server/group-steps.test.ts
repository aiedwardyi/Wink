import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createInternalRoutes } from "./internal-routes.ts";
import { groupPlans, putPlan, saveGroupPlan, sharedPlan } from "./group-steps.ts";
import { Store } from "./store.ts";
import { taskRecordBlock } from "./turn-context.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import { readTaskResumePacket, serializeBounded, TASK_STATE_DIR } from "./task-state.ts";

it("keeps two bots' plans in one group without changing the resume record", async () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const a = store.createBot(), b = store.createBot();
  const group = store.createGroup("Film", [a.id, b.id]);
  const { threadId } = group;
  const path = join(TASK_STATE_DIR, threadId + ".steps.json");
  store.writeTaskPacket(seedTaskResumePacket({ threadId, botId: a.id, text: "Make a film", messageId: "m1", now: 1, turnsAtWrite: 0 }));
  const route = createInternalRoutes({
    store, readOnlyTurn: () => false, planTurn: () => ({ lineId: "m1", askId: "e1" }),
    taskPacketForWrite: store.taskPacket.bind(store), persistTaskPacket: store.writeTaskPacket.bind(store),
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
  async function save(fromBotId: string, fields: object) {
    const req = new EventEmitter() as IncomingMessage;
    let code = 0;
    const res = { writeHead(status: number) { code = status; }, end() {} } as unknown as ServerResponse;
    const pending = route.taskState(req, res);
    req.emit("data", JSON.stringify({ fromBotId, fromThreadId: threadId, ...fields }));
    req.emit("end");
    await pending;
    expect(code).toBe(200);
  }
  await save(a.id, { next_action: "private" });
  expect(existsSync(path)).toBe(false);
  await save(a.id, { goal: "A film", plan: [{ step: "Film", status: "done" }] });
  const before = readTaskResumePacket(threadId)!;
  const plan = [{ step: "Edit", status: "active" as const }];
  await save(b.id, { plan });
  const after = readTaskResumePacket(threadId)!;
  const expected = { ...before, plan, updatedAt: after.updatedAt };
  expect(readFileSync(join(TASK_STATE_DIR, threadId + ".json"), "utf8")).toBe(serializeBounded(expected));
  expect(taskRecordBlock(after)).toBe(taskRecordBlock(expected));
  expect(Buffer.byteLength(taskRecordBlock(after))).toBe(Buffer.byteLength(taskRecordBlock(expected)));
  const plans = () => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
  expect(plans()).toMatchObject([{ botId: a.id, askId: "e1", goal: "A film", plan: [{ step: "Film", doneAt: before.updatedAt, lineId: "m1" }] }, { botId: b.id, plan }]);
  await save(a.id, { plan: [{ step: "Film", status: "done" }] });
  expect(readFileSync(path, "utf8")).not.toContain("private");
  expect(plans().find((p: { botId: string }) => p.botId === a.id).plan[0].doneAt).toBe(before.updatedAt);
  store.deleteGroup(group.id);
  expect(existsSync(path)).toBe(false);
});

it("never saves over a plans file that is locked, and puts a damaged one aside", () => {
  const plan = (botId: string) => ({ botId, updatedAt: 1, plan: [{ step: "Edit", status: "active" as const }] });
  const stored = (thread: string, text: string) => {
    mkdirSync(TASK_STATE_DIR, { recursive: true });
    const file = join(TASK_STATE_DIR, thread + ".steps.json");
    writeFileSync(file, text);
    return file;
  };
  const file = stored("locked", JSON.stringify([plan("a")]));
  // a folder in its place fails every read and every write, as a lock does
  renameSync(file, `${file}.held`);
  mkdirSync(file);
  expect(groupPlans("locked")).toEqual([]);
  expect(() => putPlan("locked", plan("b"))).toThrow();
  rmdirSync(file);
  renameSync(`${file}.held`, file);
  putPlan("locked", plan("b"));
  expect(groupPlans("locked").map((each) => each.botId)).toEqual(["a", "b"]);

  stored("damaged", "[{");
  putPlan("damaged", plan("b"));
  const aside = readdirSync(TASK_STATE_DIR).filter((name) => name.startsWith("damaged.steps.bad-"));
  expect(aside.map((name) => readFileSync(join(TASK_STATE_DIR, name), "utf8"))).toEqual(["[{"]);
});

it("projects only room fields and filters secrets and paths from both goal and steps", () => {
  const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789";
  saveGroupPlan("local", "bot", 5, {
    goal: `Finish ${secret} in C:\\Private Files\\draft.pdf`,
    plan: [{ step: `Edit ${secret} in /home/studio/clip`, status: "active" }],
  }, "private");
  const [plan] = groupPlans("local");
  expect(JSON.stringify(plan)).not.toContain(secret);
  const more = { ...plan!, asks: ["private"], nextAction: "private", evidence: ["private"], blockers: ["private"] };
  const result = sharedPlan(more);
  expect(result.goal).toMatch(/^Finish .*redacted/);
  expect(result.plan[0]?.step).toMatch(/^Edit .*redacted/);
  expect(JSON.stringify(result)).not.toMatch(/private|Files|draft|studio|home|clip|asks|nextAction|evidence|blockers|lineId/i);
});

it.each([
  ["Write EN/KO captions", "Write EN/KO captions"],
  ["Test on Mac/Windows 24/7 and/or the phone", "Test on Mac/Windows 24/7 and/or the phone"],
  ["영상/자막 편집", "영상/자막 편집"],
  ["Check the /evals page by 12/17/2026", "Check the /evals page by 12/17/2026"],
  ["Edit src/lib/clip.ts, then render", "Edit …, then render"],
  ["Read https://example.com/a?key=1 first", "Read … first"],
  ["Copy (C:\\My Files\\clip one.mp4) over", "Copy …"],
  ["Copy 자료\\clip one.mp4 over", "Copy …"],
  ["Open ~/clips/one two.mp4", "Open …"],
  ["Open file:///c:/clips/one two.mp4", "Open …"],
])("shares %s as %s", (step, shown) => {
  const plan = { botId: "bot", goal: step, updatedAt: 1, plan: [{ step, status: "active" as const }] };
  expect(sharedPlan(plan)).toMatchObject({ goal: shown, plan: [{ step: shown }] });
  expect(sharedPlan(sharedPlan(plan))).toEqual(sharedPlan(plan));
});

it("keeps goal time on plan-only updates and resets completion after reopening", () => {
  const step = "Edit";
  saveGroupPlan("cut", "bot", 1, { goal: "Ship", plan: [{ step, status: "done" }] });
  saveGroupPlan("cut", "bot", 2, { plan: [{ step, status: "active" }] });
  expect(groupPlans("cut")[0]?.plan[0]?.doneAt).toBeUndefined();
  saveGroupPlan("cut", "bot", 3, { plan: [{ step, status: "done" }] });
  saveGroupPlan("cut", "bot", 4, { plan: [{ step, status: "done" }] });
  expect(groupPlans("cut")[0]).toMatchObject({ goalAt: 1, plan: [{ step, doneAt: 3 }] });
});
