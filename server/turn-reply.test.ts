import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "./contracts.ts";
import { EventBus } from "./harness/bus.ts";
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

  it("marks an engine summary in the collected reply", () => {
    const r = rig([]);
    r.event("mine", { type: "item.completed", itemType: "assistant_text", text: "Checking the logs.", summarized: true });
    r.event("mine", { type: "item.completed", itemType: "assistant_text", text: "All clear." });
    r.event("mine", { type: "turn.completed", ok: true });
    expect(r.text()).toBe("[Engine summary of a mid-turn note, not shown to the user; the exact words were not kept] Checking the logs.\nAll clear.");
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
  it("shows a turn's summaries when it wrote no other text", () => {
    const summaries = turnSummaries();
    summaries.note("t1", "turn-1", "s1", true);
    summaries.note("t1", "turn-1", "s2", true);
    expect(summaries.settle("t1", "turn-1")).toEqual(["s1", "s2"]);
    expect(summaries.settle("t1", "turn-1")).toEqual([]);
  });

  it("keeps summaries hidden once the turn wrote plain text", () => {
    const summaries = turnSummaries();
    summaries.note("t1", "turn-1", "s1", true);
    summaries.note("t1", "turn-1", "r1", false);
    summaries.note("t1", "turn-1", "s2", true);
    expect(summaries.settle("t1", "turn-1")).toEqual([]);
  });

  it("keeps a quiet turn's summaries hidden", () => {
    const summaries = turnSummaries();
    summaries.note("t1", "turn-1", "s1", true);
    expect(summaries.settle("t1", "turn-1", true)).toEqual([]);
    summaries.note("t1", "turn-2", "s2", true);
    expect(summaries.settle("t1", "turn-2")).toEqual(["s2"]);
  });

  it("never lets an older turn's completion settle the next turn", () => {
    const summaries = turnSummaries();
    summaries.note("t1", "old", "r0", false);
    summaries.note("t1", "new", "s1", true);
    expect(summaries.settle("t1", "old")).toEqual([]);
    expect(summaries.settle("t1", "new")).toEqual(["s1"]);
  });

  it("keeps threads apart", () => {
    const summaries = turnSummaries();
    summaries.note("t1", "a", "s1", true);
    summaries.note("t2", "b", "r1", false);
    expect(summaries.settle("t2", "b")).toEqual([]);
    expect(summaries.settle("t1", "a")).toEqual(["s1"]);
  });

  const answer = "The build passed on all three PCs and the release notes are in the docs folder.";
  const settled = (texts: Array<string | undefined>) => {
    const hidden: string[] = [];
    const summaries = turnSummaries((_threadId, ids, restated) => hidden.push(...ids.map((id) => (restated ? id : `commentary:${id}`))));
    texts.forEach((text, i) => summaries.note("t1", "turn-1", `r${i}`, false, undefined, text));
    summaries.settle("t1", "turn-1");
    return hidden;
  };

  it("hides a text the turn later restates", () => {
    expect(settled([answer, `Build passed on all three PCs, and the release notes are in the docs folder. ${"Your one question is in your box."}`])).toEqual(["r0"]);
    expect(settled([answer, answer, answer])).toEqual(["r0", "r1"]);
  });

  it.each([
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
    expect(settled(["Checking the logs.", "Checking the logs."])).toEqual([]);
  });

  it("hides a restated commentary row once, as restated", () => {
    const hidden: Array<[string[], true | undefined]> = [];
    const summaries = turnSummaries((_threadId, ids, restated) => hidden.push([ids, restated]));
    summaries.note("t1", "turn-1", "c0", false, "commentary", answer);
    summaries.note("t1", "turn-1", "c1", false, "commentary", "Checking the logs.");
    summaries.note("t1", "turn-1", "f0", false, "final_answer", answer);
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual([[["c1"], undefined], [["c0"], true]]);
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

  it("keeps a final answer whose restatement is commentary the final hides", () => {
    const hidden: Array<[string[], true | undefined]> = [];
    const summaries = turnSummaries((_threadId, ids, restated) => hidden.push([ids, restated]));
    summaries.note("t1", "turn-1", "f0", false, "final_answer", answer);
    summaries.note("t1", "turn-1", "c0", false, "commentary", `${answer} Checking the logs.`);
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual([[["c0"], undefined]]);
  });

  const folded = (...rows: Array<[phase: "commentary" | "partial_answer" | "final_answer", text: string]>) => {
    const hidden: string[] = [];
    const summaries = turnSummaries((_threadId, ids) => hidden.push(...ids));
    rows.forEach(([phase, text], i) => summaries.note("t1", "turn-1", `r${i}`, false, phase, text));
    summaries.settle("t1", "turn-1");
    return hidden.sort();
  };

  it("keeps a working note with a link, a file name or a picture the turn shows nowhere later", () => {
    for (const only of ["https://wink.dev/notes", "[the notes](/files/notes)", "D:\\wink\\docs\\report.html", "`report.html`", "![chart](/api/attachments/chart.png)"]) {
      expect(folded(["commentary", `Here it is: ${only}`], ["commentary", "Checking the logs."], ["final_answer", "All done."])).toEqual(["r1"]);
    }
  });

  it("folds a working note whose link, file name or picture a later shown line has", () => {
    expect(folded(["commentary", "Up at https://wink.dev/notes."], ["final_answer", "All done: [notes](https://wink.dev/notes)"])).toEqual(["r0"]);
    expect(folded(["commentary", "Writing docs/report.html now."], ["final_answer", "Open D:\\wink\\docs\\report.html."])).toEqual(["r0"]);
    expect(folded(["commentary", "![chart](/api/attachments/chart.png)"], ["partial_answer", "![the chart](/api/attachments/chart.png)"], ["final_answer", "All done."])).toEqual(["r0"]);
  });

  it("does not take a longer link or another file for the one a working note has", () => {
    expect(folded(["commentary", "Up at https://wink.dev/notes"], ["final_answer", "See https://wink.dev/notes-old"])).toEqual([]);
    expect(folded(["commentary", "Wrote chat.test.ts"], ["final_answer", "Wrote chat.test.tsx"])).toEqual([]);
  });

  it("shows a link of several working notes once, in the last of them", () => {
    expect(folded(["commentary", "Building https://wink.dev/notes"], ["commentary", "Built https://wink.dev/notes"], ["final_answer", "All done."])).toEqual(["r0"]);
  });

  it("folds a working note with only code, a folder or either/or as before", () => {
    expect(folded(["commentary", "Running `pnpm test` in server/drivers, and/or 1.0.352, e.g. now."], ["final_answer", "All done."])).toEqual(["r0"]);
  });

  it("folds a working note whose link is in a line that always stays", () => {
    const hidden: string[] = [];
    const summaries = turnSummaries((_threadId, ids) => hidden.push(...ids));
    summaries.note("t1", "turn-1", "c0", false, "commentary", `${answer} https://wink.dev/notes`);
    summaries.note("t1", "turn-1", "f0", false, "final_answer", `${answer} https://wink.dev/notes`, true);
    summaries.note("t1", "turn-1", "f1", false, "final_answer", `${answer} https://wink.dev/notes`);
    summaries.settle("t1", "turn-1");
    expect(hidden).toEqual(["c0"]);
  });

  it("folds a line that a kept working note repeats", () => {
    expect(folded(["commentary", answer], ["commentary", `${answer} https://wink.dev/notes`], ["final_answer", "All done."])).toEqual(["r0"]);
  });

  it("keeps a row noted without text", () => {
    expect(settled([undefined, answer])).toEqual([]);
    expect(settled([answer, undefined])).toEqual([]);
  });
});
