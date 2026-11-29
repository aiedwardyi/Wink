import { describe, expect, it } from "vitest";

import { claimFlags, copiesNotice, replacedLines, staleCopies } from "./memory-claims.ts";

const row = (ref: string, text: string) => ({ ref, source: ref.slice(0, ref.lastIndexOf(":")), text });

describe("claimFlags", () => {
  it("flags a claim with nothing saying where, by its line", () => {
    const text = [
      "# Memory",
      "- PROOF PAGE: public eval page exists, never rebuild it.",
      "- Speed board is public (evals/speed-board/).",
      "- Notes are in memory/speed.md and the board exists.",
      "- The retry fix is merged.",
      "- Search ALREADY BUILT; never rebuild.",
    ].join("\n");
    expect(claimFlags(text).map((flag) => [flag.line, flag.kind])).toEqual([[2, "link"], [3, "link"], [4, "where"], [5, "where"], [6, "where"]]);
  });

  it("numbers a later part of the file from where it starts", () => {
    expect(claimFlags("- Docs site is live now.", 241)[0]!.line).toBe(241);
  });

  it("passes a claim with where in the same clause", () => {
    const text = [
      "- Docs site is live at https://docs.example.dev.",
      "- Board draft exists at evals/board/index.html.",
      "- Retry fix is merged (PR #2296).",
      "- Fix is released in 1.0.310.",
      "- Spike exists on branch spike/cache.",
      "- Cache switch exists as config lookup.cache.",
      "- `recall_cache` exists.",
      "- Owner says the store page is up; unchecked.",
    ].join("\n");
    expect(claimFlags(text)).toEqual([]);
  });

  it("checks each clause on its own", () => {
    expect(claimFlags("- Repo at https://example.dev; the docs page is live.").map((flag) => flag.claim)).toEqual(["the docs page is live."]);
  });

  it("skips fences, headings and quoted words", () => {
    expect(claimFlags('## WHERE THINGS LIVE\n```\nthe page exists\n```\n- Owner: "the page is up" (asked).')).toEqual([]);
  });
});

describe("replacedLines", () => {
  const old = "- PROOF PAGE: public eval page exists, never rebuild it.";
  const fixed = "- PROOF PAGE: public eval page never went up; board not started (checked 11-28).";

  it("pairs a rewritten line with what replaced it", () => {
    expect(replacedLines(`# M\n${old}\n- keep\n`, `# M\n${fixed}\n- keep\n`)).toEqual([{ before: old.slice(2), after: fixed.slice(2) }]);
  });

  it("ignores a removed, reordered, merged or only trimmed line", () => {
    expect(replacedLines(`${old}\n- other note here\n`, "- other note here\n")).toEqual([]);
    expect(replacedLines(`${old}\n- other note here\n`, `- other note here\n${old}\n`)).toEqual([]);
    expect(replacedLines(`${old}\n`, `- Proof notes: ${old.slice(2)} Board 336 is next.\n`)).toEqual([]);
    expect(replacedLines(`${old}\n`, "- PROOF PAGE: public eval page exists.\n")).toEqual([]);
  });
});

describe("copiesNotice", () => {
  it("lists 3 copies and counts the rest", () => {
    const copies = ["a", "b", "c", "d", "e"].map((name) => ({ ref: `memory/${name}.md:1`, text: "Public eval page exists.", before: "Public eval page exists." }));
    expect(copiesNotice(copies)).toContain("memory/c.md:1 (\"Public eval page exists.\") and 2 more may still say the old line");
  });
});

describe("staleCopies", () => {
  const replaced = { before: "PROOF PAGE: public eval page exists, never rebuild it.", after: "PROOF PAGE: public eval page never went up; board not started (checked 11-28)." };

  it("finds a reworded copy of the claim the fix took back", () => {
    const rows = [row("memory/eval.md:7", "Public eval page exists for the speed board; link it in posts."), row("memory/eval.md:2", "Baseline run 11-20: 62% on the replay set.")];
    expect(staleCopies(rows, replaced).map((copy) => copy.ref)).toEqual(["memory/eval.md:7"]);
  });

  it("finds an old value the new line replaced", () => {
    const rows = [row("memory/devices.md:3", "Phone: Pixel 7, cracked screen."), row("memory/devices.md:4", "Phone case: Pixel 9 size.")];
    expect(staleCopies(rows, { before: "Owner phone: Pixel 7", after: "Owner phone: Pixel 9 since 11-20" }).map((copy) => copy.ref)).toEqual(["memory/devices.md:3"]);
  });

  it("leaves a row that already says the new line, or a move to the file the line now points to", () => {
    expect(staleCopies([row("memory/eval.md:7", "Public eval page never went up; board not started (checked 11-28).")], replaced)).toEqual([]);
    const moved = { before: "PROOF PAGE: public eval page exists, built from the 11-20 run, never rebuild it.", after: "PROOF PAGE: details in memory/proof.md, read before proof posts." };
    expect(staleCopies([row("memory/proof.md:2", moved.before), row("memory/eval.md:7", "Public eval page exists for the speed board.")], moved)).toEqual([]);
  });
});
