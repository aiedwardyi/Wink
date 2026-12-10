import { existsSync } from "node:fs";
import { join } from "node:path";
import { startVitest } from "vitest/node";

const breaks = [
  ["A1", "server/fragile-turns.test.ts", "a newer Stop prevents a model Switch from restarting work"],
  ["A2", "src/components/fragile-queue.test.ts", "recovers a queued send when the Stop response is lost"],
  ["A3", "src/fragile-pane.test.ts", "does not send a held room line when Stop comes from a 1:1"],
  ["A4", "server/fragile-turns.test.ts", "a delayed Stop leaves the next answer running"],
  ["A5", "src/fragile-pane.test.ts", "leaves the pane closed when another chat's folder listing arrives"],
  ["B1", "src/components/ChatView.paging.test.ts", "a pending edit in one chat does not block another chat's edit"],
  ["B2", "src/components/ChatView.paging.test.ts", "rapid duplicate Regenerate clicks only post one fork"],
  ["B3", "server/fragile-turns.test.ts", "a direct Stop cancels the rest of the room responders"],
  ["B4", "src/components/fragile-queue.test.ts", "keeps Stop available when new work starts after a successful Stop"],
  ["B5", "server/no-reply-switch.test.ts", "Stop cancels a send held in route preparation before it can start"],
  ["B6", "src/fragile-pane.test.ts", "Ctrl+F does not open group Find behind Themes"],
  ["B7a", "scripts/fragile-browser.test.mjs", "paints a one-pixel theme transition without a negative arc"],
  ["B7b", "scripts/fragile-browser.test.mjs", "paints a transition whose backing canvas rounds to zero height"],
  ["B7c", "src/fragile-pane.test.ts", "does not poll an unavailable terminal host in a web chat"],
  ["G1", "src/components/fragile-queue.test.ts", "Switch puts all five waiting lines back in the box"],
  ["G1b", "src/components/fragile-queue.test.ts", "Switch puts the typed line after all five waiting lines"],
  ["G2", "src/lib/group-jobs.test.ts", "paging in an unrelated cancelled ask leaves the current room question waiting"],
  ["G3", "src/App.team-rooms.test.ts", "a group lists a live helper launched in a member's chat"],
];

const keep = [
  ["K1", "server/fragile-turns.test.ts", "K1 sends one line and receives its answer"],
  ["K2", "src/components/Composer.stop.test.ts", "shows stopping at once and sends one interrupt for repeat clicks"],
  ["K3", "server/no-reply-switch.test.ts", "K3 an empty-queue Switch reruns the original prompt once on the new model"],
  ["K4", "server/steer-queue.test.ts", "takes waiting sends in order for a dispatching turn so drain cannot run them again"],
  ["K5a", "src/components/ChatView.paging.test.ts", "keeps a failed edit open with the new words and closes it once the edit is taken"],
  ["K5b", "src/components/ChatView.paging.test.ts", "regenerates the request its answer belongs to, not a later send with no answer"],
  ["K6", "src/components/ApprovalCard.test.ts", "records the exact routine action after confirmation"],
  ["K7", "src/fragile-pane.test.ts", "K7 releases a closed room's held line once on natural finish"],
  ["K8a", "src/components/WorkerRows.test.ts", "lists a group's workers as flat rows with a hairline between them, not in slots"],
  ["K8b", "src/App.team-rooms.test.ts", "updates local People in place as members and the Lead change"],
  ["K9", "src/components/WorkerRows.test.ts", "opens the one live pane that matches a note-only run"],
  ["K10", "server/rooms/phone-relay.test.ts", "creates a listed room and sends its first line from the phone"],
  ["K11", "server/fragile-turns.test.ts", "K11 delayed Stop catches the drained reply and returns the rest"],
  ["K12", "server/fragile-turns.test.ts", "K12 Stop with no body interrupts the running reply"],
  ["K13a", "src/components/fragile-queue.test.ts", "K13a Stop interrupts immediately while the first Send is posting"],
  ["K13b", "src/components/fragile-queue.test.ts", "K13b approval Cancel posts Stop without a reply target"],
  ["K14a", "src/components/fragile-queue.test.ts", "K14a plain Stop restores the first line ahead of typing and lists the rest"],
  ["K14b", "src/components/Composer.stop-queue.test.ts", "clears a queued row when another client's Stop hands it back"],
  ["K15", "server/steer-queue.test.ts", "K15 an old waiting queue loads and writes the same plain array"],
  ["K16a", "src/state/store.set-model.test.ts", "checks a returned follow-up after the switch stop"],
  ["K16b", "server/no-reply-switch.test.ts", "K16b Switch after the answer finished keeps the answer"],
  ["K16c", "server/fragile-turns.test.ts", "K16c Switch refuses to interrupt a reply in a group"],
  ["K16d", "server/no-reply-switch.test.ts", "answers not stopped when the driver never lets go, with the bot idle and no rerun"],
  ["K17", "server/fragile-turns.test.ts", "K17 the legacy pick Stop and edit requests rerun once"],
  ["K18", "src/lib/no-reply-switch.test.ts", "holds the fork-to-start gap, then clears a rerun that ended before busy was seen"],
  ["K19", "server/fragile-turns.test.ts", "K19 Send starts immediately after a plain Stop"],
  ["K20", "src/components/fragile-queue.test.ts", "K20 Stop releases its hold after ten seconds without an end frame"],
  ["K21", "server/fragile-turns.test.ts", "K21 group Stop cancels queued room turns while direct Stop leaves them queued"],
  ["K22", "src/fragile-pane.test.ts", "K22 legacy room holds wait for the whole group to become idle"],
  ["K23a", "server/no-reply-switch.test.ts", "acknowledges the composer's existing routine cancellation path"],
  ["K23b", "server/fragile-turns.test.ts", "K23 deleting or removing an active group member releases its reply and keeps the other member"],
  ["K23c", "server/rooms/my-room-bots.test.ts", "stops only this room's own turn on the owner's Stop, without a failure row"],
  ["K24a", "src/components/fragile-queue.test.ts", "K24a ordinary Send makes just one request"],
  ["K24b", "server/fragile-turns.test.ts", "K24b ordinary Send leaves the waiting queue untouched"],
  ["K25a", "src/fragile-pane.test.ts", "K25a folder links open before and after the desktop pane follows a chat"],
  ["K25b", "src/lib/show-pane.test.ts", "the header button opens the tab last picked in each chat"],
  ["K26", "server/fragile-turns.test.ts", "K26 legacy Edit works with only text"],
  ["K27a", "src/fragile-pane.test.ts", "Ctrl+F focuses group Find beside desktop Group details"],
  ["K27b", "src/fragile-pane.test.ts", "shows workers in an open web chat after the terminal host registers"],
  ["K27c", "src/fragile-pane.test.ts", "opens Find in a 1:1 chat"],
];

const knownBreaks = new Set(["A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3", "B4", "B5", "G1", "G1b", "G2", "G3"]);
const cases = [
  ...breaks.map(([id, file, title]) => ({ id, file, title: `${id} ${title}`, group: "BREAKS" })),
  ...keep.map(([id, file, title]) => ({ id, file, title, group: "KEEP" })),
];

const globalPlaywright = process.env.APPDATA && join(process.env.APPDATA, "npm", "node_modules", "playwright");
const browsers = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "ms-playwright");
process.env.OMB_FRAGILE = "1";
if (globalPlaywright && existsSync(globalPlaywright)) process.env.PLAYWRIGHT ||= globalPlaywright;
if (browsers) process.env.PLAYWRIGHT_BROWSERS_PATH ||= browsers;

const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const files = [...new Set(cases.map(({ file }) => file))];
const testNamePattern = `(?:^| )(${cases.map(({ title }) => escape(title)).join("|")})$`;

function printResults(modules, unhandledErrors, reason) {
  const tests = modules.flatMap((module) => [...module.children.allTests()]);
  const errors = [...unhandledErrors, ...modules.flatMap((module) =>
    [module, ...module.children.allSuites()].flatMap((suite) => suite.errors()))];
  let expectedFailures = 0;
  let failed = reason === "interrupted" || errors.length > 0;
  console.log("Case   Group   Result");
  for (const { id, file, title, group } of cases) {
    const matches = tests.filter((test) => test.module.relativeModuleId === file && test.name === title);
    const result = matches[0]?.result();
    const failure = result?.errors?.[0];
    let status;
    if (matches.length !== 1) {
      status = `fail (found ${matches.length} matching tests)`;
    } else if (result.state === "passed") {
      status = knownBreaks.has(id) ? "pass (remove this ID from knownBreaks)" : "pass";
    } else if (knownBreaks.has(id) && result.state === "failed" && result.errors.length === 1 &&
      failure.name === "AssertionError" && failure.message.startsWith(`[known break ${id}]:`)) {
      expectedFailures++;
      status = "known break";
    } else {
      status = `fail (${result.state})`;
    }
    console.log(`${id.padEnd(7)}${group.padEnd(8)}${status}`);
    if (status !== "pass" && status !== "known break") {
      failed = true;
      errors.push(...(result?.errors ?? []));
    }
  }
  for (const error of errors) console.error(error.stack ?? error.message);
  const totalFailures = tests.filter((test) => test.result().state === "failed").length;
  return failed || totalFailures !== expectedFailures ? null : expectedFailures;
}

const start = performance.now();
let expectedFailures = null;
await startVitest("test", files, {
  run: true,
  testNamePattern,
  reporters: [{ onTestRunEnd: (...result) => { expectedFailures = printResults(...result); } }],
});
console.log(`${((performance.now() - start) / 1000).toFixed(1)} s`);
process.exitCode = expectedFailures !== null && (process.exitCode ?? 0) === (expectedFailures ? 1 : 0) ? 0 : 1;
