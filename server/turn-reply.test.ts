import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { EventBus } from "./harness/bus.ts";
import type { Message } from "./store.ts";
import { ownTurnReply, turnSummaries, unrestated } from "./turn-reply.ts";

function rig(staleTurns: string[]) {
  const bus = new EventBus(() => {});
  const stale = (_threadId: string, turnId: string | undefined) => Boolean(turnId && staleTurns.includes(turnId));
  const shown: string[] = [];
  bus.subscribe((e) => {
    if (stale(e.threadId, e.turnId)) return;
    if (e.type === "item.completed" && e.itemType === "assistant_text") shown.push(e.text);
  });
  const reply = ownTurnReply(stale);
  let text = "";
  let completed = false;
  bus.subscribe((e) => {
    const step = reply.fold(e);
    if (step === "completed") completed = true;
    else if (step) text = step.replace ? step.text : text + (text ? "\n" : "") + step.text;
  });
  const event = (turnId: string, patch: Record<string, unknown>) => bus.publish({
    provider: "claude", eventId: crypto.randomUUID(), createdAt: new Date().toISOString(), threadId: "t1", turnId, ...patch,
  } as RuntimeEvent);
  return { reply, event, shown, text: () => text, completed: () => completed };
}

describe("ownTurnReply", () => {
  it("drops a stopped turn's late text and completion", () => {
    const r = rig(["stopped"]);
    r.event("current", { type: "turn.started" });
    r.event("stopped", { type: "item.completed", itemType: "assistant_text", text: "obsolete answer" });
    r.event("stopped", { type: "turn.completed", ok: false });
    expect(r.completed()).toBe(false);
    r.event("current", { type: "item.completed", itemType: "assistant_text", text: "current answer" });
    r.event("current", { type: "turn.completed", ok: true });
    expect(r.text()).toBe("current answer");
    expect(r.completed()).toBe(true);
    expect(r.shown).toEqual(["current answer"]);
  });

  it("collects an answer once when a line cut its beginning", () => {
    const r = rig([]);
    r.event("mine", { type: "item.completed", itemType: "assistant_text", text: "Maple", phase: "commentary", beforeLine: true });
    r.event("mine", { type: "item.completed", itemType: "assistant_text", text: "Maple groves grow" });
    expect(r.text()).toBe("Maple groves grow");
  });

  it("ignores another live turn once it owns one", () => {
    const r = rig([]);
    r.reply.claim("mine");
    r.event("other", { type: "item.completed", itemType: "assistant_text", text: "not mine" });
    r.event("other", { type: "turn.completed", ok: true });
    r.event("mine", { type: "item.completed", itemType: "assistant_text", text: "mine" });
    expect(r.completed()).toBe(false);
    r.event("mine", { type: "turn.completed", ok: true });
    expect(r.text()).toBe("mine");
    expect(r.completed()).toBe(true);
  });

  it("reports a claimed turn that completed before the claim", () => {
    const r = rig(["failed"]);
    r.event("failed", { type: "turn.started" });
    r.event("failed", { type: "turn.completed", ok: false });
    expect(r.completed()).toBe(false);
    r.event("other", { type: "turn.completed", ok: true });
    expect(r.reply.claim("failed")).toMatchObject({ turnId: "failed", ok: false });
  });

  it("hands on the short version of a note with the rest of the reply", () => {
    const r = rig([]);
    const say = (text: string, summarized?: true) => r.event("mine", { type: "item.completed", itemType: "assistant_text", text, summarized });
    say("Checking the logs.", true);
    say("Reading the config.", true);
    expect(r.text()).toBe("[Engine summary] Checking the logs.\n[Engine summary] Reading the config.");
    say("All clear.");
    say("Tidying up.", true);
    say("Nothing else to do.");
    r.event("mine", { type: "turn.completed", ok: true });
    expect(r.text()).toBe("[Engine summary] Checking the logs.\n[Engine summary] Reading the config.\nAll clear.\n[Engine summary] Tidying up.\nNothing else to do.");
  });

  it("adopts its turn from the first fresh text", () => {
    const r = rig([]);
    r.event("mine", { type: "item.completed", itemType: "assistant_text", text: "mine" });
    r.event("other", { type: "item.completed", itemType: "assistant_text", text: "not mine" });
    r.event("mine", { type: "turn.completed", ok: true });
    expect(r.text()).toBe("mine");
    expect(r.completed()).toBe(true);
  });

  it("keeps partial and subsequent answers while removing only commentary", () => {
    const r = rig([]);
    const text = (body: string, phase?: "commentary" | "partial_answer" | "final_answer") =>
      r.event("mine", { type: "item.completed", itemType: "assistant_text", text: body, phase });
    text("Checking.", "commentary");
    text("First finding.", "partial_answer");
    text("Context.");
    text("Still checking.", "commentary");
    text("Second finding.", "final_answer");
    text("Late commentary.", "commentary");
    text("Third finding.", "final_answer");
    expect(r.text()).toBe("First finding.\nContext.\nSecond finding.\nThird finding.");
  });
});

describe("turnSummaries", () => {
  const hiding = () => {
    const hidden: string[] = [];
    return { hidden, summaries: turnSummaries((_threadId, ids) => hidden.push(...ids)) };
  };

  it("never lets an older turn's completion settle the next turn", () => {
    const { hidden, summaries } = hiding();
    summaries.note("t1", "old", "r0", answer);
    summaries.note("t1", "new", "r1", answer);
    summaries.note("t1", "new", "r2", answer);
    summaries.settle("t1", "old");
    expect(hidden).toEqual([]);
    summaries.settle("t1", "new");
    expect(hidden).toEqual(["r1"]);
  });

  it("keeps threads apart", () => {
    const { hidden, summaries } = hiding();
    summaries.note("t1", "a", "r1", answer);
    summaries.note("t2", "b", "r2", answer);
    summaries.settle("t2", "b");
    summaries.settle("t1", "a");
    expect(hidden).toEqual([]);
  });

  const answer = "The build passed on all three PCs and the release notes are in the docs folder.";
  const settled = (texts: Array<string | undefined>) => {
    const hidden: string[] = [];
    const summaries = turnSummaries((_threadId, ids) => hidden.push(...ids));
    texts.forEach((text, i) => summaries.note("t1", "turn-1", `r${i}`, text ?? ""));
    summaries.settle("t1", "turn-1");
    return hidden;
  };

  it("hides a text the turn later restates", () => {
    expect(settled([answer, `Build passed on all three PCs, and the release notes are in the docs folder. ${"Your one question is in your box."}`])).toEqual(["r0"]);
    expect(settled([answer, answer, answer])).toEqual(["r0", "r1"]);
  });

  it("hides an exact repeat after a plain Done heading", () => {
    expect(settled([answer, `Done.\n\n${answer}`])).toEqual(["r0"]);
  });

  it.each([
    ["I checked", "I never checked"],
    ["Jo sent Li", "Li sent Jo"],
    ["Sam sent Jo", "Sam sent Ty"],
    ["I approved", "I did not approve"],
    ["The client enabled", "The client disabled"],
    ["Windows passed", "Linux passed"],
    ["The team updated log.md", "The team updated log.mdx"],
    ["민지 님이 승인했습니다", "민지 님이 승인하지 않았습니다"],
  ])("keeps different results starting with %s and %s", (a, b) => {
    const tail = " after checking the latest desktop release with the entire project team.";
    expect(settled([a + tail, b + tail])).toEqual([]);
  });

  it.each([
    ["Linux:\nPassed", "Linux:\nFailed.\nWindows:\nPassed"],
    ["Mina:\nPassed", "Mina:\nFailed.\nAna:\nPassed"],
    ["prod.json:\nPassed", "prod.json:\nFailed.\ndev.json:\nPassed"],
    ["리눅스:\n통과했습니다", "리눅스:\n실패했습니다.\n윈도우:\n통과했습니다"],
    ["The changes were\napproved", "The changes were\nnot\napproved"],
    ["No errors were detected", "No, errors were detected"],
    ["I emailed Jo, Bo and Li", "I emailed Jo Bo and Li"],
    ["The disk is full", "The disk is complete"],
    ["I updated Dockerfile", "I updated dockerfile"],
    ["I saved full report.csv", "I saved complete report.csv"],
    ["I renamed 'The release notes.pdf'", "I renamed 'release notes.pdf'"],
    ["It took 12 MB", "It took 12 Mb"],
  ])("keeps the meaning of the heading, case and punctuation in %s", (a, b) => {
    const tail = " after checking the latest desktop release with the entire project team.";
    const parts = [a + tail, b + tail];
    expect(unrestated(parts)).toEqual(parts);
    expect(settled(parts)).toEqual([]);
  });

  it.each([
    ["Windows:\n\nPassed", "Windows:\n\nFailed.\n\nLinux:\n\nPassed"],
    ["### Mina\n\nPassed", "### Mina\n\nFailed.\n\n### Jae\n\nPassed"],
    ["For the Windows build. Passed", "For the Windows build. Failed. For the Linux build. Passed"],
    ["## 리눅스\n\n통과", "## 리눅스\n\n실패.\n\n## 윈도우\n\n통과"],
    ["I updated 'most recent report.csv'", "I updated 'latest report.csv'"],
    ["I moved 'entire archive.zip'", "I moved 'whole archive.zip'"],
    ["I removed **/draft.log", "I removed /draft.log"],
    ["I matched **.json", "I matched .json"],
    ["I used x**2 samples", "I used x2 samples"],
  ])("keeps separate paragraphs and literal names in %s", (a, b) => {
    const tail = " after checking the latest desktop release with the entire project team.";
    expect(settled([a + tail, b + tail])).toEqual([]);
  });

  it.each([
    ["It took 10 minutes.", "It took 20 minutes."],
    ["See https://example.org/prod.", "See https://example.org/test."],
  ])("keeps the first build's own detail when another repeats it (%s)", (detail, other) => {
    const windows = "The Windows release passed every desktop validation check after the latest patch.";
    const linux = windows.replace("Windows", "Linux");
    expect(settled([`${windows} ${detail}`, `${windows} ${other} ${linux} ${detail}`])).toEqual([]);
  });

  it.each(["entire archive.zip", "「entire archive.zip」", "‘entire archive.zip’", "**entire archive.zip**"])("keeps the full filename %s", (name) => {
    const first = `I copied ${name} to the shared folder after the desktop build passed.`;
    expect(settled([first, first.replace("entire", "whole")])).toEqual([]);
  });

  it.each(["The following claim is not true. ", "False report:\n\n", "다음 내용은 사실이 아닙니다. ", "An example:\n```\n"])("keeps the answer quoted after %s", (intro) => {
    expect(settled([answer, intro + answer])).toEqual([]);
  });

  it.each([
    ["The release notes.pdf", "Release notes.pdf"],
    ["weekly  report.csv", "weekly report.csv"],
    ["Project 2025's Budget.csv", "Project 2025 Budget.csv"],
    ["Project 2025’s Budget.csv", "Project 2025 Budget.csv"],
  ])("keeps literal spaces and articles in %s", (a, b) => {
    const tail = " was copied into the latest desktop validation folder after the build.";
    expect(settled([a + tail, b + tail])).toEqual([]);
  });

  it("keeps punctuation given as a result", () => {
    const text = "I marked every build as incomplete after the latest release. The final symbol is ";
    expect(settled([text + "!", text + "."])).toEqual([]);
  });

  it.each(["**Done.** ", "**Results**\n"])("folds a repeated result with the neutral label %s", (label) => {
    expect(settled([answer, label + answer])).toEqual(["r0"]);
  });

  it.each([
    ["It took 10 minutes.", "Linux only:"],
    ["See https://example.org/prod.", "This link is NOT the report for Windows."],
  ])("keeps %s under the right result", (detail, heading) => {
    const windows = "The Windows release passed every desktop validation check after the latest patch.";
    expect(settled([`${windows} ${detail}`, `${windows}\n${heading}\n${detail}`])).toEqual([]);
  });

  it("keeps an answer followed by a short or different line", () => {
    expect(settled([answer, "Saved."])).toEqual([]);
    expect(settled([answer, "Next I'll check the phone build and the release on work tomorrow."])).toEqual([]);
  });

  it.each(["Done.", "점심은 정오예요.", "Checking the logs."])("hides an equal text however short: %s", (text) => {
    expect(settled([text, "Reading the menu.", text, text])).toEqual(["r0", "r2"]);
    expect(unrestated([text, "Reading the menu.", text])).toEqual(["Reading the menu.", text]);
  });

  it("keeps short texts one letter apart", () => {
    expect(settled(["Gate 4 is open.", "Gate 5 is open.", "Gate 4 is Open."])).toEqual([]);
  });

  it.each(["commentary", "answer"] as const)("folds an exact opening %s line across a tool step", (replySource) => {
    const { hidden, summaries } = hiding();
    const text = "I checked the map.";
    const line = { id: "ask" };
    summaries.note("t1", "turn", "first", text, false, { replySource } as Message, line);
    summaries.note("t1", "turn", "last", text + "\nNorth is clear.", false, { replySource: "final_answer", parentId: "tool" } as Message, line);
    summaries.settle("t1", "turn");
    expect(hidden).toEqual(["first"]);
  });

  it.each(["Yes, that works.", "네, 됩니다."])("folds an opening sentence on the same line: %s", (text) => {
    expect(settled([text, text + " I changed two files."])).toEqual(["r0"]);
    expect(settled([text, "First. " + text])).toEqual([]);
  });

  it("keeps a new word and folds only a complete opening line", () => {
    const text = "I checked the map.";
    expect(settled([text, "I checked the new map.\nNorth is clear."])).toEqual([]);
    expect(settled(["Gate 4", "Gate 42\nNorth is clear."])).toEqual([]);
    expect(settled(["Yes", "Yesterday it worked."])).toEqual([]);
    expect(settled(["Gate 4", "Gate 4 is open."])).toEqual([]);
    expect(unrestated([text + "\n", text + "\nNorth is clear."])).toEqual([text + "\nNorth is clear."]);
  });

  it.each([["a picture", { pictures: { "menu.png": "m1" } }], ["a file", { roomFiles: [{ id: "f1" }] }]])("never hides a row with %s", (_label, held) => {
    const { hidden, summaries } = hiding();
    // SAFETY: only what a row holds is read.
    summaries.note("t1", "turn-1", "r0", "Lunch is at noon.", false, held as unknown as Message);
    summaries.note("t1", "turn-1", "r1", "Lunch is at noon.");
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual([]);
  });

  it.each([["picture", (name: string) => ({ pictures: { "menu.png": name } })], ["file", (sha256: string) => ({ roomFiles: [{ id: "f" + sha256, sha256 }] })]])("hides a repeat only behind one that shows the same %s", (_label, held) => {
    const { hidden, summaries } = hiding();
    const say = (id: string, name: string) => summaries.note("t1", "turn-1", id, "Lunch is at noon.", false, held(name) as unknown as Message);
    say("r0", "m1");
    say("r1", "m2");
    say("r2", "m1");
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual(["r0"]);
  });

  it("keeps two answers whose pictures changed places", () => {
    const { hidden, summaries } = hiding();
    const say = (id: string, before: string, after: string) => summaries.note("t1", "turn-1", id, "![Before](before.png) ![After](after.png)", false, { pictures: { "before.png": before, "after.png": after } } as unknown as Message);
    say("r0", "red", "blue");
    say("r1", "blue", "red");
    say("r2", "blue", "red");
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual(["r1"]);
  });

  it("counts only content words", () => {
    expect(settled(["Done, I moved the old notes into the archive for you.", "Done. I think the old plan is all for you, and it is still on the list, into next week."])).toEqual([]);
  });

  it("keeps a line whose words a long answer only holds far apart", () => {
    const later = "**Not quite.** Most of the eval did run, and two results are real. What's missing is the rival race. - **Token use:** Wink uses more tokens than last week, so a worker is cutting it now. - **Deadline:** the fix lands Friday before the next phone release, then the eval reruns overnight on the home PC. - **Cards:** the ADEMark card and the memory card are written and waiting for your pick.";
    expect(settled(["Now the token worker deadline, then the eval and ADEMark cards.", later])).toEqual([]);
  });

  const long = "The build passed on all three PCs, the release notes are in the docs folder, and the phone build ships tomorrow morning after the nightly run.";
  const ask = `${long} Your one question is in your box.`;

  it("keeps an earlier text with a link the later one lacks", () => {
    expect(settled([`${long} See https://wink.dev/notes.`, ask])).toEqual([]);
    expect(settled([`${long} See https://wink.dev/notes.`, `${ask} https://wink.dev/notes`])).toEqual(["r0"]);
  });

  it("keeps an earlier text with a path the later one lacks", () => {
    expect(settled([`${long} Notes: D:\\wink\\docs\\notes.md`, ask])).toEqual([]);
  });

  it("keeps an earlier text with an image the later one lacks", () => {
    expect(settled([`${long} ![chart](/api/attachments/chart.png)`, ask])).toEqual([]);
  });

  it("keeps an earlier text with a code block the later one lacks", () => {
    expect(settled([`${long}\n\`\`\`\npnpm test\n\`\`\``, ask])).toEqual([]);
  });

  it("keeps an earlier text with a number the later one lacks", () => {
    expect(settled([`${long} It took 14 minutes.`, ask])).toEqual([]);
    expect(settled([`${long} It took 14 minutes.`, `${ask} Took 14 minutes.`])).toEqual(["r0"]);
  });

  it("keeps every working note after the answer and hides only what a later line repeats", () => {
    expect(settled(["Checking the logs.", "Yes, the phone build is out.", "Up at https://wink.dev/notes", "All done: https://wink.dev/notes"])).toEqual([]);
    expect(settled(["Checking the logs.", answer, "Almost there.", answer])).toEqual(["r1"]);
  });

  it("lets a line that always stays neither hide a repeat nor be hidden", () => {
    const hidden: string[] = [];
    const summaries = turnSummaries((_threadId, ids) => hidden.push(...ids));
    summaries.note("t1", "turn-1", "c0", answer);
    summaries.note("t1", "turn-1", "f0", answer, true);
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual([]);
  });

  it("keeps the same answer below each of two lines, and hides a repeat below one", () => {
    const { hidden, summaries } = hiding();
    for (const [id, line] of [["r0", "u1"], ["r1", "u2"], ["r2", "u2"]] as const) summaries.note("t1", "turn-1", id, "Yes.", false, undefined, { id: line });
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual(["r1"]);
  });

  it("keeps the same short answer twice once a line joined the turn, and still hides a long repeat", () => {
    const { hidden, summaries } = hiding();
    [answer, "Yes.", "Yes.", answer].forEach((text, i) => summaries.note("t1", "turn-1", `r${i}`, text, false, undefined, { id: "u2", steered: true }));
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual(["r0"]);
  });

  it.each([["right after it", "r0", ["r0"]], ["after a step", "tool-1", []]])("hides a short working note behind the same final answer only %s once a line joined the turn", (_label, parentId, expected) => {
    const { hidden, summaries } = hiding();
    const say = (id: string, row: Partial<Message>) => summaries.note("t1", "turn-1", id, "All painted.", false, { id, ...row } as Message, { id: "u2", steered: true });
    say("r0", { replySource: "commentary" });
    say("r1", { replySource: "final_answer", parentId });
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual(expected);
  });

  it.each([
    ["the same message finished", ["Maple", "Maple groves grow"], ["r0"]],
    ["the next piece", ["Maple", "Maple groves", "Maple groves grow"], ["r0", "r1"]],
    ["other words", ["Maple", "Cedar"], []],
  ])("hides what was written before a line once a text begins with it: %s", (_name, texts, gone) => {
    const hidden: string[] = [];
    const summaries = turnSummaries((_threadId, ids) => hidden.push(...ids));
    texts.forEach((text, i) => summaries.note("t1", "turn-1", `r${i}`, text, i < texts.length - 1, { beforeLine: i < texts.length - 1 } as Message));
    expect(hidden).toEqual(gone);
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual(gone);
  });

  it("keeps a row noted without text", () => {
    expect(settled([undefined, answer])).toEqual([]);
    expect(settled([answer, undefined])).toEqual([]);
  });
});
