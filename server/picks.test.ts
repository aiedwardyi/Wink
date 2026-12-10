import { describe, expect, it } from "vitest";

import { withSystemChanges } from "./turn-context.ts";
import { applyPicks, currentOnly, currentPicks, goalLines, GOALS_PROMPT_TOKENS, mergeTimelines, parseTimeline, pickKeysList, picksBlock, PICKS_PROMPT_TOKENS, pinnedGoals, promptTokens, renderTimeline, timelineEntries, type PickChange } from "./picks.ts";

const at = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const pick = (key: string, picked: string, said: string, when: number, extra: Partial<Extract<PickChange, { kind: "pick" }>> = {}): PickChange =>
  ({ kind: "pick", at: when, key, picked, said, ...extra });
const tweak = (key: string, said: string, when: number): PickChange => ({ kind: "tweak", at: when, key, said });

describe("applyPicks", () => {
  it("keeps precise action time in metadata readable by older timeline parsers", () => {
    const time = at(17, 10) + 5_000;
    const text = applyPicks("", [pick("forum", "C - Reddit cards", "c", time)])!.text;
    expect(text).toContain("## 2026-11-17 10:00 | forum | current");
    expect(text).toContain(`- At: ${time}`);
    expect(parseTimeline(text).entries[0]?.at).toBe(time);
  });
  it("merges a legacy roll file with a timeline without losing either", () => {
    const timeline = applyPicks("", [pick("forum", "C - Reddit cards", "c", at(17, 10))])!.text;
    const merged = mergeTimelines("# Older decisions\n- Keep the old note\n", timeline)!;
    expect(currentPicks(merged)[0]?.picked).toBe("C - Reddit cards");
    expect(merged).toContain("Keep the old note");
    expect(mergeTimelines(timeline, "# Older decisions\n- Keep the old note\n")).toBe(merged);
  });

  it("preserves known replacement order for old minute ids", () => {
    const text = '# Decision timeline\n\n## 2026-11-17 10:00 | palette | replaced by 2026-11-17 10:00 (2)\n- Picked: ~~Zinc~~\n- Said: "zinc"\n\n## 2026-11-17 10:00 (2) | palette | current\n- Picked: Amber\n- Said: "amber"\n';
    const other = applyPicks("", [pick("layout", "Cards", "cards", at(17, 11))])!.text;
    const merged = mergeTimelines(text, other)!;
    expect(currentPicks(merged).find(({ key }) => key === "palette")?.picked).toBe("Amber");
    expect(mergeTimelines(merged, text)).toBe(merged);
  });
  it("never lets a card tap from another PC replace a typed pick", () => {
    const typed = applyPicks("", [pick("theme", "Dark", "dark", at(17, 10))])!.text;
    const tapped = applyPicks("", [pick("theme", "Light", "light", at(17, 10) + 5_000, { tapped: true })])!.text;
    const merged = mergeTimelines(typed, tapped)!;
    expect(currentPicks(merged).map(({ picked }) => picked)).toEqual(["Dark"]);
    expect(parseTimeline(merged).entries).toHaveLength(2);
    expect(mergeTimelines(tapped, typed)).toBe(merged);
    expect(mergeTimelines(merged, typed)).toBe(merged);
    expect(mergeTimelines(merged, merged)).toBe(merged);
  });
  it("keeps same-minute tweaks in the order the user said them through a merge", () => {
    const first = applyPicks("", [pick("header", "Big header", "big header", at(17, 12))])!.text;
    const text = applyPicks(first, [tweak("header", "make the header smaller", at(17, 12, 1)), tweak("header", "keep the header large", at(17, 12, 1) + 20_000)])!.text;
    expect(currentPicks(mergeTimelines(text, text))[0]!.tweaks.map(({ said }) => said)).toEqual(["make the header smaller", "keep the header large"]);
  });
  it("keeps the later choice when two PCs pick within the same minute", () => {
    const early = applyPicks("", [pick("forum", "C - Reddit cards", "c", at(17, 10) + 5_000)])!.text;
    const late = applyPicks("", [pick("forum", "A - plain list", "a", at(17, 10) + 10_000)])!.text;
    expect(currentPicks(mergeTimelines(early, late))[0]?.picked).toBe("A - plain list");
  });
  it("merges colliding ids deterministically without duplicating picks on replay", () => {
    const a = applyPicks("", [pick("forum", "A - plain list", "a", at(17, 10)), tweak("forum", "smaller header", at(17, 10, 1))])!.text;
    const b = applyPicks("", [pick("forum", "C - Reddit cards", "c", at(17, 10)), pick("theme", "Dark", "dark", at(17, 10))])!.text;
    const merged = mergeTimelines(a, b)!;
    expect(mergeTimelines(b, a)).toBe(merged);
    expect(mergeTimelines(merged, a)).toBe(merged);
    expect(mergeTimelines(merged, b)).toBe(merged);
    expect(parseTimeline(merged).entries).toHaveLength(3);
    expect(new Set(parseTimeline(merged).entries.map(({ id }) => id)).size).toBe(3);
    expect(currentPicks(merged)).toHaveLength(2);
    expect(parseTimeline(merged).entries.find(({ picked }) => picked === "A - plain list")?.tweaks).toHaveLength(1);
  });
  it("keeps same-time snapshots separate when their source messages differ", () => {
    const first = applyPicks("", [pick("forum", "B", "b", at(17, 10), { thread: "t1", messageId: "m1", questionId: "q1", files: ["/shots/first.png"] })])!.text;
    const next = applyPicks("", [pick("forum", "B", "b", at(17, 10), { thread: "t2", messageId: "m2", questionId: "q2", files: ["/shots/next.png"] })])!.text;
    const merged = mergeTimelines(first, next)!;
    expect(parseTimeline(merged).entries).toHaveLength(2);
    expect(mergeTimelines(merged, first)).toBe(merged);
    expect(mergeTimelines(merged, next)).toBe(merged);
  });
  it("replaces the current pick on the same question in one write, the old one struck with a pointer", () => {
    const first = applyPicks("", [pick("Forum look", "A - plain list", "a looks cleanest", at(17, 10))])!;
    const next = applyPicks(first.text, [pick("forum  LOOK!", "C - Reddit cards", "actually c", at(17, 10, 40))])!;
    expect(next).toMatchObject({ picks: 1, tweaks: 0, replaced: 1 });
    expect(next.text).toContain(
      '## 2026-11-17 10:00 | Forum look | replaced by 2026-11-17 10:40\n- Picked: ~~A - plain list~~\n- Said: "a looks cleanest"\n\n## 2026-11-17 10:40 | Forum look | current\n- Picked: C - Reddit cards\n- Said: "actually c"\n',
    );
    expect(currentPicks(next.text).map((entry) => entry.picked)).toEqual(["C - Reddit cards"]);
    expect(renderTimeline(parseTimeline(next.text))).toBe(next.text);
  });

  it("appends tweaks to the picked picture without replacing it", () => {
    const picture = { picture: { path: "C:\\mock\\C.png", caption: "C - Reddit cards" }, over: ["A - plain list", "B - tiles"], overPictures: [{ path: "C:\\mock\\A.png", caption: "A - plain list" }, { path: "C:\\mock\\B.png" }] };
    const first = applyPicks("", [pick("forum look", "C - Reddit cards", "c", at(17, 10), picture)])!;
    const tweaked = applyPicks(first.text, [tweak("forum look", "make the header smaller", at(17, 10, 52)), tweak("forum look", "blue accent instead of orange", at(17, 11, 3))])!;
    expect(tweaked).toMatchObject({ picks: 0, tweaks: 2, replaced: 0 });
    expect(tweaked.text).toContain(
      '## 2026-11-17 10:00 | forum look | current\n- Picked: C - Reddit cards\n- Picture: C:\\mock\\C.png (C - Reddit cards)\n- Over: A - plain list; B - tiles\n- Over pictures: C:\\mock\\A.png (A - plain list); C:\\mock\\B.png\n- Said: "c"\n- Tweak 2026-11-17 10:52: "make the header smaller"\n- Tweak 2026-11-17 11:03: "blue accent instead of orange"\n',
    );
    expect(parseTimeline(tweaked.text).entries[0]).toMatchObject({ picture: picture.picture, overPictures: picture.overPictures });
    expect(renderTimeline(parseTimeline(tweaked.text))).toBe(tweaked.text);
  });

  it("lands a tweak after the pick it was said with, whatever order they come in", () => {
    const first = applyPicks("", [pick("forum look", "A - plain list", "a", at(17, 10))])!;
    const next = applyPicks(first.text, [tweak("forum look", "make the header smaller", at(17, 10, 41)), pick("forum look", "C - Reddit cards", "actually c", at(17, 10, 40))])!;
    expect(currentPicks(next.text)).toMatchObject([{ picked: "C - Reddit cards", tweaks: [{ at: "2026-11-17 10:41", said: "make the header smaller" }] }]);
  });

  it("never lets a card tap replace a typed pick, however late", () => {
    const typed = applyPicks("", [pick("forum", "A - plain list", "a", at(17, 10))])!.text;
    expect(applyPicks(typed, [pick("forum", "C - Reddit cards", "c", at(17, 11), { tapped: true })])).toBeNull();
    expect(applyPicks("", [pick("forum", "C - Reddit cards", "c", at(17, 11), { tapped: true }), pick("forum", "A - plain list", "a", at(17, 10))])!.text).toContain("- Picked: A - plain list");
  });
  it("lets typing replace a card tap even when the tap is stamped later", () => {
    const tapped = applyPicks("", [pick("forum", "C - Reddit cards", "c", at(17, 11), { tapped: true })])!.text;
    expect(parseTimeline(tapped).entries[0]?.tapped).toBe(true);
    const next = applyPicks(tapped, [pick("forum", "A - plain list", "a", at(17, 10))])!.text;
    expect(currentPicks(next).map(({ picked }) => picked)).toEqual(["A - plain list"]);
    expect(currentPicks(next)[0]?.tapped).toBeUndefined();
  });
  it("makes a tap's option typed when the user types the same option", () => {
    const tapped = applyPicks("", [pick("forum", "C - Reddit cards", "c", at(17, 10), { tapped: true })])!.text;
    const typed = applyPicks(tapped, [pick("forum", "C - Reddit cards", "c please", at(17, 11))])!.text;
    expect(applyPicks(typed, [pick("forum", "B - tiles", "b", at(17, 12), { tapped: true })])).toBeNull();
  });
  it("keeps a retyped pick's binding and attachments after it syncs with the tap", () => {
    const tapped = applyPicks("", [pick("forum", "B", "b", at(17, 10), { tapped: true, thread: "t1", messageId: "m1", questionId: "q1", files: ["/shots/tap.png"] })])!.text;
    const typed = applyPicks(tapped, [pick("forum", "B", "I choose B", at(17, 11), { thread: "t2", messageId: "m2", questionId: "q2", files: ["/shots/typed.png"] })])!.text;
    expect(parseTimeline(mergeTimelines(tapped, typed)!).entries).toMatchObject([
      { thread: "t2", messageId: "m2", questionId: "q2", files: ["/shots/typed.png"] },
    ]);
  });
  it("merges a retyped tap with another PC's copy of the typed pick", () => {
    const tapped = applyPicks("", [pick("forum", "B", "b", at(17, 10), { tapped: true, thread: "t1", messageId: "m1", questionId: "q1" })])!.text;
    const typing = pick("forum", "B", "I choose B", at(17, 11), { thread: "t2", messageId: "m2", questionId: "q2" });
    const retyped = applyPicks(tapped, [typing])!.text;
    const copy = applyPicks("", [typing])!.text;
    for (const merged of [mergeTimelines(retyped, copy)!, mergeTimelines(copy, retyped)!, mergeTimelines(mergeTimelines(copy, retyped)!, tapped)!]) {
      expect(parseTimeline(merged).entries).toMatchObject([{ messageId: "m2", picked: "B" }]);
    }
  });
  it("dates a retyped tap at the typing, so an older delayed pick never replaces it", () => {
    const tapped = applyPicks("", [pick("forum", "C - Reddit cards", "c", at(17, 10), { tapped: true })])!.text;
    const typed = applyPicks(tapped, [pick("forum", "C - Reddit cards", "c please", at(17, 11))])!.text;
    expect(applyPicks(typed, [pick("forum", "B - tiles", "b", at(17, 10, 30))])).toBeNull();
    const merged = mergeTimelines(tapped, typed)!;
    expect(parseTimeline(merged).entries).toHaveLength(1);
    expect(currentPicks(merged)[0]?.tapped).toBeUndefined();
    expect(applyPicks(merged, [pick("forum", "B - tiles", "b", at(17, 10, 30))])).toBeNull();
  });
  it("changes nothing for a restated pick, a repeated tweak or a tweak with no pick", () => {
    const first = applyPicks("", [pick("forum look", "C - Reddit cards", "c", at(17, 10)), tweak("forum look", "make the header smaller", at(17, 11))])!;
    expect(applyPicks(first.text, [pick("Forum Look", "C - Reddit cards", "c again", at(17, 12)), tweak("forum look", "make the header smaller", at(17, 13))])).toBeNull();
    expect(applyPicks("", [tweak("forum look", "make the header smaller", at(17, 10))])).toBeNull();
  });

  it("keeps a long answer whole, up to the longest paragraph the note-taker reads", () => {
    const said = `Ship the release to the beta channel first, collect crash reports for two full days, write up anything that regressed against the last build, fix the top three issues, then cut the release candidate for everyone. Do not deploy until I approve.`;
    const { text } = applyPicks("", [pick("release plan", said, said, at(17, 10))])!;
    expect(text).toContain(`- Picked: ${said}\n`);
    expect(text).toContain(`- Said: "${said}"\n`);
    expect(picksBlock(text)).toContain("Do not deploy until I approve.");
  });

  it("shows a tweak whole after a long answer", () => {
    const key = "Which release plan should we follow for the desktop builds?";
    const first = applyPicks("", [pick(key, "x".repeat(395), "x".repeat(395), at(17, 10))])!.text;
    const tweaked = applyPicks(first, [{ kind: "tweak", key, said: "Do not deploy until I approve.", at: at(18, 10) }])!.text;
    expect(picksBlock(tweaked)).toContain('+ tweaks: "Do not deploy until I approve."');
  });

  it("never cuts an emoji in half", () => {
    const said = `${"x".repeat(396)}\u{1F600} and more`;
    const { text } = applyPicks("", [pick("forum look", "C - Reddit cards", said, at(17, 10))])!;
    expect(text).toContain(`- Said: "${"x".repeat(396)}..."\n`);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("keeps an older decisions file word for word under its own heading", () => {
    const out = applyPicks("# Older decisions\n\n- GIT ROW LOOK (11-14): rows show the branch first\n", [pick("forum look", "C - Reddit cards", "c", at(17, 10))])!;
    expect(out.text).toMatch(/^# Decision timeline\n/);
    expect(out.text).toContain("## Older picks, before the timeline (no words kept)\n\n- GIT ROW LOOK (11-14): rows show the branch first\n");
    expect(parseTimeline(out.text).entries.map((entry) => entry.key)).toEqual(["forum look"]);
  });
});

describe("card answers", () => {
  // SAFETY: applyPicks reads only these binding fields; a verified one is minted by validatePickBinding.
  const tap = (questionId: string, messageId: string, key: string, picked: string, when: number) =>
    pick(key, picked, picked, when, { tapped: true, binding: { at: when, messageId, questionId, thread: "t1", files: [], overPictures: [], named: true } as never });

  it("lands a tweak keyed like a revised card answer on the card's pick", () => {
    const first = applyPicks("", [tap("q1", "a1", "Which theme?", "Dark", at(26, 11))])!.text;
    const revised = pick("Theme", "Light", "Light", at(26, 12), { binding: { at: at(26, 12), messageId: "a2", questionId: "q1", thread: "t1", files: [], overPictures: [], named: true } as never });
    const out = applyPicks(first, [revised, tweak("Theme", "Keep the header small", at(26, 12))])!;
    expect(out.tweaks).toBe(1);
    expect(picksBlock(out.text)).toContain("Keep the header small");
  });

  it("numbers a second card's colliding key within the key limit, so a tweak by that key finds it", () => {
    const key = "For the upcoming release, which signing service should we use for the beta builds?";
    const two = applyPicks("", [tap("q1", "a1", key, "Local signing", at(26, 12)), tap("q2", "a2", key, "Cloud signing", at(26, 12, 1))])!.text;
    const second = currentPicks(two).find(({ picked }) => picked === "Cloud signing")!;
    expect(second.key.length).toBeLessThanOrEqual(60);
    const tweaked = applyPicks(two, [tweak(second.key, "use the EV certificate", at(26, 12, 2))])!.text;
    expect(currentPicks(tweaked).map(({ picked, tweaks }) => [picked, tweaks.map(({ said }) => said)])).toEqual([["Local signing", []], ["Cloud signing", ["use the EV certificate"]]]);
  });

  it("keeps a card's tap beside a typed answer to another question under its key, in either order", () => {
    const typed = pick("Signing service", "Local signing", "Use Local signing for desktop builds", at(26, 12, 1), { binding: { at: at(26, 12, 1), messageId: "a2", questionId: "q2", thread: "t1", files: [], overPictures: [], named: true } as never });
    const card = tap("q1", "a1", "Signing service", "Cloud signing", at(26, 12));
    for (const text of [applyPicks(applyPicks("", [card])!.text, [typed])!.text, applyPicks(applyPicks("", [typed])!.text, [{ ...card, at: at(26, 12, 2) }])!.text]) {
      expect(currentPicks(text).map(({ picked }) => picked).sort()).toEqual(["Cloud signing", "Local signing"]);
      expect(`${picksBlock(text)}\n`).toContain(": Cloud signing\n");
    }
  });

  it("lets a newer typed card answer replace an older typed pick on its card, never a press or an older answer", () => {
    const typed = applyPicks("", [pick("Which database?", "SQLite", "SQLite", at(26, 10), { binding: { at: at(26, 10), messageId: "a1", questionId: "q1", thread: "t1", files: [], overPictures: [], named: true } as never })])!.text;
    expect(currentPicks(applyPicks(typed, [{ ...tap("q1", "a2", "Which database?", "Postgres", at(26, 11)), typed: true } as PickChange])!.text).map(({ picked, questionId }) => [picked, questionId])).toEqual([["Postgres", "q1"]]);
    expect(applyPicks(typed, [{ ...tap("q1", "a0", "Which database?", "Postgres", at(26, 9)), typed: true } as PickChange])).toBeNull();
    expect(applyPicks(typed, [tap("q1", "a2", "Which database?", "Postgres", at(26, 11))])).toBeNull();
  });

  it("keeps a typed card answer that replaced a typed pick current through a merge", () => {
    const typed = applyPicks("", [pick("Which database?", "SQLite", "SQLite", at(26, 10), { binding: { at: at(26, 10), messageId: "a1", questionId: "q1", thread: "t1", files: [], overPictures: [], named: true } as never })])!.text;
    const revised = applyPicks(typed, [{ ...tap("q1", "a2", "Which database?", "Postgres", at(26, 11)), typed: true } as PickChange])!.text;
    for (const merged of [mergeTimelines(revised, revised)!, mergeTimelines(typed, revised)!, mergeTimelines(revised, typed)!]) {
      expect(currentPicks(merged).map(({ picked, questionId }) => [picked, questionId])).toEqual([["Postgres", "q1"]]);
    }
    expect(applyPicks(revised, [tap("q1", "a3", "Which database?", "SQLite", at(26, 12))])).toBeNull();
  });

  it("shows a pick an older build marked retired, and keeps the line on file", () => {
    const text = "# Decision timeline\n\n## 2026-11-18 17:32 | memory audit fix timing | current\n- Picked: Fix tonight\n- Retired: 2026-11-19\n";
    expect(picksBlock(text)).toContain("memory audit fix timing (11-18): Fix tonight");
    expect(applyPicks(text, [pick("theme", "Dark", "dark", at(26, 10))])!.text).toContain("- Picked: Fix tonight\n- Retired: 2026-11-19\n");
  });
});

describe("card answers across PCs", () => {
  // SAFETY: applyPicks reads only these binding fields; a verified one is minted by validatePickBinding.
  const tap = (questionId: string, messageId: string, key: string, picked: string, when: number) =>
    pick(key, picked, picked, when, { tapped: true, binding: { at: when, messageId, questionId, thread: "t1", files: [], overPictures: [], named: true } as never });

  it("keeps two cards filed under one key apart when two PCs merge", () => {
    const desktop = applyPicks("", [tap("q1", "a1", "Signing service", "Local signing", at(25, 14, 9))])!.text;
    const mobile = applyPicks("", [tap("q2", "a2", "Signing service", "Cloud signing", at(25, 14, 10))])!.text;
    for (const merged of [mergeTimelines(desktop, mobile)!, mergeTimelines(mobile, desktop)!]) {
      expect(currentPicks(merged).map(({ picked, questionId }) => [picked, questionId])).toEqual([["Local signing", "q1"], ["Cloud signing", "q2"]]);
    }
  });

  it("keeps a card's tap and another question's typed answer under one key apart when two PCs merge", () => {
    const mobile = applyPicks("", [tap("q1", "a1", "Signing service", "Cloud signing", at(25, 14, 9))])!.text;
    const desktop = applyPicks("", [pick("Signing service", "Local signing", "Use Local signing for desktop builds", at(25, 14, 10), { binding: { at: at(25, 14, 10), messageId: "a2", questionId: "q2", thread: "t1", files: [], overPictures: [], named: true } as never })])!.text;
    const merged = mergeTimelines(mobile, desktop)!;
    expect(mergeTimelines(desktop, mobile)).toBe(merged);
    expect(currentPicks(merged).map(({ picked, questionId }) => [picked, questionId])).toEqual([["Cloud signing", "q1"], ["Local signing", "q2"]]);
  });

  it("keeps only a card's newest answer when PCs filed its answers under different keys", () => {
    const sent = applyPicks("", [tap("q1", "a1", "Announcement plan", "Send the release notes", at(25, 14, 9))])!.text;
    const held = applyPicks("", [tap("q1", "a2", "Release notes", "Hold the release notes", at(25, 14, 10))])!.text;
    const merged = mergeTimelines(sent, held)!;
    expect(merged).toBe(mergeTimelines(held, sent));
    expect(currentPicks(merged).map(({ picked }) => picked)).toEqual(["Hold the release notes"]);
    expect(picksBlock(merged)).not.toContain("Send the release notes");
  });

  it("keeps a renewed tap's time when one PC saw it", () => {
    const first = applyPicks("", [tap("q1", "a1", "When should we run checks?", "Tonight", at(24, 10))])!.text;
    const renewed = applyPicks(first, [tap("q1", "a2", "When should we run checks?", "Tonight", at(26, 10))])!.text;
    for (const merged of [mergeTimelines(first, renewed)!, mergeTimelines(renewed, first)!]) expect(currentPicks(merged).map(({ at }) => at)).toEqual([at(26, 10)]);
  });
});

describe("picksBlock", () => {
  it("reads C with its picture plus the tweaks, newest pick first", () => {
    const text = applyPicks("", [
      pick("Bigger scroll handle", "Bigger scroll handle", "make the handle bigger", at(15, 9)),
      pick("theme", "Follows the app theme", "the second one", at(16, 9)),
      pick("forum look", "C - Reddit cards", "c", at(17, 10), { picture: { path: "C:\\mock\\C.png" } }),
      tweak("forum look", "make the header smaller", at(17, 10, 52)),
      tweak("forum look", "blue accent instead of orange", at(17, 11, 3)),
    ])!.text;
    expect(picksBlock(text).split("\n").slice(1)).toEqual([
      '- forum look (11-17): C - Reddit cards (C:\\mock\\C.png) + tweaks: "make the header smaller" (11-17), "blue accent instead of orange" (11-17)',
      "- theme (11-16): Follows the app theme",
      "- Bigger scroll handle (11-15)",
    ]);
    expect(pickKeysList(text)).toContain("- forum look: C - Reddit cards");
    expect(picksBlock(text).split("\n")[0]).toContain("History: memory/decisions.md (Auto Notes writes it; never edit).");
  });

  it.each([
    ["Let them finish", ["Wait for a reply", "Pause 3 (my pick)"], " (over your pick: Pause 3)"],
    ["Let them finish", ["(Recommended) Pause 3"], " (over your pick: Pause 3)"],
    ["Pause 3 (my pick)", ["Let them finish"], ""],
    ["Talk first", ["Pause 3 (my pick)"], ""],
    ["Talk more", ["Pause 3 (my pick)"], ""],
  ])("shows the rejected recommendation after %s when it was overridden", (picked, over, suffix) => {
    const text = applyPicks("", [pick("What should we do with the helpers?", picked, picked, at(17, 10), { over, tapped: true })])!.text;
    expect(picksBlock(text).split("\n").at(-1)).toBe(`- What should we do with the helpers? (11-17): ${picked}${suffix}`);
  });

  it("shows the note-taker what the newest picks beat", () => {
    const text = applyPicks("", [
      ...Array.from({ length: 10 }, (_, i) => pick(`question ${i + 1}`, `answer ${i + 1}`, `answer ${i + 1}`, at(10, 9, i), { over: [`other ${i + 1}`] })),
      pick("forum look", "A - plain list", "a", at(17, 10), {
        picture: { path: "C:\\mock\\A.png", caption: "A - plain list" },
        over: ["B - tiles", "C - Reddit cards"],
        overPictures: [{ path: "C:\\mock\\B.png", caption: "B - tiles" }, { path: "C:\\mock\\C.png", caption: "C - Reddit cards" }],
      }),
    ])!.text;
    const list = pickKeysList(text);
    expect(list).toMatch(/^- question 1: answer 1\n- question 2: answer 2\n {2}over: other 2\n/);
    expect(list).toMatch(/- forum look: A - plain list\n {2}picture: C:\\mock\\A\.png \(A - plain list\)\n {2}over: B - tiles; C - Reddit cards\n {2}over pictures: C:\\mock\\B\.png \(B - tiles\); C:\\mock\\C\.png \(C - Reddit cards\)$/);
  });

  it("names how many older tweaks only the file holds", () => {
    const text = applyPicks("", [pick("forum look", "C", "c", at(17, 10)), ...["one", "two", "three", "four"].map((word, i) => tweak("forum look", `tweak ${word}`, at(17, 11, i)))])!.text;
    expect(picksBlock(text)).toContain('+ tweaks: "tweak two" (11-17), "tweak three" (11-17), "tweak four" (11-17) (+1 earlier in memory/decisions.md)');
  });

  it("stays within 300 estimated tokens for 40 picks in any script", () => {
    expect(promptTokens("ab")).toBeCloseTo(2 / 2.6);
    expect(promptTokens("답변")).toBe(2);
    for (const word of ["answer", "답변"]) {
      const text = applyPicks("", Array.from({ length: 40 }, (_, i) => pick(`question ${i + 1}`, Array(6).fill(`${word} ${i + 1}`).join(" "), "yes", at(1 + Math.floor(i / 4), i % 4))))!.text;
      const block = picksBlock(text, PICKS_PROMPT_TOKENS);
      expect(promptTokens(block)).toBeLessThanOrEqual(300);
      expect(block).toContain("- question 40 (11-10):");
      expect(block).toMatch(/\nAlso current, on file: question 39; .* \(\+\d+ more\)$/);
    }
  });

  it("builds a voice brief's capped picks and unbounded chat picks in linear time at 2,500 decisions", () => {
    const base = at(1, 8);
    const text = applyPicks("", [
      { kind: "goal", at: base, key: "Release checklist", goal: "Keep every decision and open request accurate" },
      ...Array.from({ length: 2_500 }, (_, i) =>
        pick(`topic ${String(i).padStart(4, "0")} layout`, `option ${i}: keep the chosen layout intact`, `go with ${i}`, base + (i + 1) * 60_000)),
    ])!.text;
    const voiceStart = performance.now();
    const voiceBlock = picksBlock(text, PICKS_PROMPT_TOKENS);
    const voiceElapsed = performance.now() - voiceStart;
    const voicePicks = voiceBlock.split("\n\n")[1]!;
    expect(promptTokens(voicePicks)).toBeLessThanOrEqual(PICKS_PROMPT_TOKENS);
    expect(voiceBlock).toContain("- Release checklist (11-01): Keep every decision and open request accurate");
    expect(voicePicks).toContain("- topic 2499 layout");
    expect(voicePicks).toMatch(/\nAlso current, on file: topic 2498 layout; .* \(\+\d+ more\)$/);
    expect(voiceElapsed).toBeLessThan(200);

    const chatStart = performance.now();
    const chatBlock = picksBlock(text);
    const chatElapsed = performance.now() - chatStart;
    expect(chatBlock).toContain("- Release checklist (11-01): Keep every decision and open request accurate");
    expect(chatBlock).toContain("- topic 2499 layout");
    expect(chatBlock).toContain("- topic 0000 layout");
    expect(chatBlock.indexOf("- topic 2499 layout")).toBeLessThan(chatBlock.indexOf("- topic 0000 layout"));
    expect(chatElapsed).toBeLessThan(200);
  });

  it("matches exact bounded token limits on multilingual keys and keeps an oversized newest non-Latin pick whole", () => {
    const base = at(1, 8);
    const keys = [
      "테마 색상 선택",
      "デザイン方針",
      "résumé café layout",
      "🚀 launch badge",
      "알림 간격 설정",
      "日本語の要約ルール",
    ];
    const text = applyPicks("", Array.from({ length: 48 }, (_, i) =>
      pick(`${keys[i % keys.length]} ${i + 1}`, `선택 ${i + 1} / option ${i + 1}`, `go ${i + 1}`, base + (i + 1) * 60_000)))!.text;
    const block = picksBlock(text, PICKS_PROMPT_TOKENS);
    expect(promptTokens(block)).toBeLessThanOrEqual(PICKS_PROMPT_TOKENS);
    expect(block).toContain(`- ${keys[47 % keys.length]} 48`);
    expect(block).toMatch(/\nAlso current, on file: .* \(\+\d+ more\)$/);

    const huge = "가".repeat(360);
    const oversized = applyPicks("", [
      pick("older key", "older choice", "older", at(1, 9)),
      pick("최신 결정", huge, huge, at(2, 9)),
    ])!.text;
    const voiceOversized = picksBlock(oversized, PICKS_PROMPT_TOKENS);
    expect(voiceOversized).toContain(huge);
    expect(promptTokens(voiceOversized)).toBeGreaterThan(PICKS_PROMPT_TOKENS);
  });

  it("is empty without a current pick", () => {
    expect(picksBlock("")).toBe("");
    expect(picksBlock("# Older decisions\n\n- GIT ROW LOOK (11-14): rows show the branch first\n")).toBe("");
  });
});

describe("goals", () => {
  const GOAL = "Glasses v1 = CEO meeting tool: person brief + top 3 competitors + 1 news line";
  const at = new Date(2026, 10, 22, 15, 38).getTime();
  const picks = (count: number) => Array.from({ length: count }, (_, i) => ({ kind: "pick" as const, at: at + (i + 1) * 60_000, key: `question ${i}`, picked: `option ${i}`, said: `go with ${i}` }));

  it("shows an open goal in words beside 74 newer picks, until it is done", () => {
    const text = applyPicks("", [{ kind: "goal", at, key: "Glasses v1", goal: GOAL }, ...picks(74)])!.text;
    expect(text).toContain("## 2026-11-22 15:38 | Glasses v1 | current\n- Picked: Glasses v1 = CEO meeting tool: person brief + top 3 competitors + 1 news line\n- Kind: goal");
    expect(picksBlock(text)).toContain(`- Glasses v1 (11-22): ${GOAL}`);
    expect(pinnedGoals(text)).toEqual([{ name: "Glasses v1", goal: GOAL }]);
    expect(picksBlock(text, PICKS_PROMPT_TOKENS).split("\n\n")[1]!.length).toBe(picksBlock(applyPicks("", picks(74))!.text, PICKS_PROMPT_TOKENS).length);
    const done = applyPicks(text, [{ kind: "goal", at: at + 100 * 60_000, key: "glasses v1", done: true }])!.text;
    expect(picksBlock(done)).not.toContain("competitors");
    expect(pinnedGoals(done)).toEqual([]);
    expect(applyPicks(done, [{ kind: "goal", at: at + 101 * 60_000, key: "Glasses v1", done: true }])).toBeNull();
  });

  it("keeps a goal through a merge and changes nothing when it is pinned again in the same words", () => {
    const text = applyPicks("", [{ kind: "goal", at, key: "Glasses v1", goal: GOAL }])!.text;
    expect(applyPicks(text, [{ kind: "goal", at: at + 60_000, key: "Glasses v1", goal: ` ${GOAL} ` }])).toBeNull();
    expect(pinnedGoals(mergeTimelines(text, applyPicks("", picks(3))!.text))).toEqual([{ name: "Glasses v1", goal: GOAL }]);
  });

  it("shows every one of 12 long goals in words within its own budget", () => {
    const goals = Array.from({ length: 12 }, (_, i) => ({ kind: "goal" as const, at: at + i * 60_000, key: `goal ${i}`, goal: `${"spec words ".repeat(18)}${i}` }));
    const block = picksBlock(applyPicks("", goals)!.text);
    expect(promptTokens(block)).toBeLessThanOrEqual(GOALS_PROMPT_TOKENS);
    expect(block).not.toContain("more");
    for (let i = 0; i < 12; i += 1) expect(block).toContain(`- goal ${i} (11-22): spec words`);
  });

  it("keeps goal words on every line when 20 open goals have long names", () => {
    const goals = Array.from({ length: 20 }, (_, i) => ({ kind: "goal" as const, at: at + i * 60_000, key: `${i} Glasses v1 meeting tool for the CEO`, goal: `spec ${i}: person brief + top 3 competitors + 1 news line` }));
    const block = picksBlock(applyPicks("", goals)!.text);
    const lines = block.split("\n").filter((line) => line.startsWith("- "));
    expect(promptTokens(block)).toBeLessThanOrEqual(GOALS_PROMPT_TOKENS);
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) expect(line).toMatch(/: spec \d+: person/);
  });

  it("leaves a goal open when Auto Notes lands a pick on its key", () => {
    const text = applyPicks("", [{ kind: "goal", at, key: "Glasses v1", goal: GOAL }])!.text;
    expect(pickKeysList(text)).toBe("");
    const picked = applyPicks(text, [{ kind: "pick", at: at + 60_000, key: "glasses v1", picked: "B - dark frame", said: "b, the dark frame" }])!.text;
    expect(pinnedGoals(picked)).toEqual([{ name: "Glasses v1", goal: GOAL }]);
    expect(picksBlock(picked)).toContain(`- Glasses v1 (11-22): ${GOAL}`);
    expect(currentPicks(picked).map(({ picked }) => picked)).toEqual(["B - dark frame"]);
    expect(pinnedGoals(mergeTimelines(picked, text))).toEqual([{ name: "Glasses v1", goal: GOAL }]);
  });

  it("leaves a current pick current when pin_goal uses its key", () => {
    const text = applyPicks("", [{ kind: "pick", at, key: "Glasses v1", picked: "B - dark frame", said: "b, the dark frame" }])!.text;
    const pinned = applyPicks(text, [{ kind: "goal", at: at + 60_000, key: "Glasses v1", goal: GOAL }])!.text;
    expect(pinned).toContain("## 2026-11-22 15:38 | Glasses v1 | current\n- Picked: B - dark frame");
    expect(currentPicks(pinned).map(({ picked }) => picked)).toEqual(["B - dark frame"]);
    expect(picksBlock(pinned)).toContain("- Glasses v1 (11-22): B - dark frame");
    expect(pinnedGoals(pinned)).toEqual([{ name: "Glasses v1", goal: GOAL }]);
    expect(currentPicks(mergeTimelines(pinned, text)).map(({ picked }) => picked)).toEqual(["B - dark frame"]);
  });

  it("drops a finished goal from the current entries and the Timeline", () => {
    const text = applyPicks("", [{ kind: "goal", at, key: "Glasses v1", goal: GOAL }, { kind: "goal", at: at + 60_000, key: "Glasses v1", goal: `${GOAL}, dark frame` }])!.text;
    const done = applyPicks(text, [{ kind: "goal", at: at + 120_000, key: "Glasses v1", done: true }])!.text;
    expect(currentPicks(done)).toEqual([]);
    expect(pickKeysList(done)).toBe("");
    expect(timelineEntries(parseTimeline(done).entries)).toEqual([]);
    const again = applyPicks(done, [{ kind: "goal", at: at + 180_000, key: "Glasses v1", goal: "Glasses v2" }])!.text;
    expect(timelineEntries(parseTimeline(again).entries).map(({ picked }) => picked)).toEqual(["Glasses v2"]);
  });

  it("fits 1, 5, 20 or 100 open goals in about 400 tokens, Korean counted by its own cost", () => {
    for (const words of [`${GOAL}. `, "안경 v1은 CEO 미팅 도구다: 소개 요약 + 상위 경쟁사 3곳 + 뉴스 한 줄. "]) {
      for (const count of [1, 5, 20, 100]) {
        const goals = Array.from({ length: count }, (_, i) => ({ kind: "goal" as const, at: at + i * 60_000, key: `goal ${i}`, goal: words.repeat(12) }));
        const block = picksBlock(applyPicks("", goals)!.text);
        expect(promptTokens(block), `${count} ${words}`).toBeLessThanOrEqual(GOALS_PROMPT_TOKENS);
        expect(block).toContain(`- goal ${count - 1} (11-22): ${words.slice(0, 10)}`);
        expect(block).toContain("its whole text is in memory/decisions.md");
      }
    }
  });

  it("keeps a short goal whole and gives a long one what is left", () => {
    const long = "Glasses v1 is the CEO meeting tool: show a person brief when they say their name, then top 3 competitors and 1 news line per topic. ".repeat(14);
    const text = applyPicks("", [{ kind: "goal", at, key: "Glasses v1", goal: long }, { kind: "goal", at: at + 60_000, key: "Ship", goal: "ship the call fix" }])!.text;
    const block = picksBlock(text);
    expect(block).toContain("- Ship (11-22): ship the call fix\n");
    expect(block.split("\n").find((line) => line.startsWith("- Glasses v1"))!.length).toBeGreaterThan(800);
    expect(block).toContain('A goal ending in "..." is cut here; its whole text is in memory/decisions.md.');
    expect(promptTokens(block)).toBeLessThanOrEqual(GOALS_PROMPT_TOKENS);
  });

  it("keeps chat and voice goal wording at the exact accented budget boundary", () => {
    const base = new Date(2026, 11, 1, 14, 0).getTime();
    const build = (accented: boolean) => applyPicks("", [
      ...Array.from({ length: 30 }, (_, i): PickChange => ({
        kind: "goal",
        at: base + i * 60_000,
        key: i === 12
          ? `Project item 12 - verify the ${accented ? "café" : "cafe"} booking`
          : `Project item ${String(i).padStart(2, "0")} - station routing handoff`,
        goal: `Keep the station handoff open until the night lead confirms the signed accessibility checklist for route ${String(i).padStart(2, "0")}`,
      })),
      pick("Badge color", "OLIVE-ANCHOR", "Use OLIVE-ANCHOR.", base + 30 * 60_000),
    ])!.text;

    const accented = build(true);
    const chat = picksBlock(accented);
    const voice = picksBlock(accented, PICKS_PROMPT_TOKENS);

    expect(chat).toContain("- Project item 29...: Keep the station ha...");
    expect(chat).toContain("Also open, whole text in memory/decisions.md: Project item 14 - station routing handoff (12-01); Project item 13 - station routing handoff (12-01) (+13 more)");
    expect(chat).not.toContain("verify the café booking");
    expect(chat).toContain("- Badge color (12-01): OLIVE-ANCHOR");

    expect(voice).toContain("- Project item 29...: Keep the station...");
    expect(voice).toContain("Also open, whole text in memory/decisions.md: Project item 14 - station routing handoff (12-01); Project item 13 - station routing handoff (12-01); Project item 12 - verify the café booking (12-01) (+12 more)");
    expect(voice).toContain("- Badge color (12-01): OLIVE-ANCHOR");

    const plain = build(false);
    expect(picksBlock(plain)).toBe(picksBlock(plain, PICKS_PROMPT_TOKENS));

    const header = chat.split("\n")[0]!;
    const summaryGoals = Array.from({ length: 30 }, (_, i) => ({
      name: `${i === 12 ? "Project item 12 - verify the café booking" : `Project item ${String(i).padStart(2, "0")} - station routing handoff`} (12-01)`,
      goal: `Keep the station handoff open until the night lead confirms the signed accessibility checklist for route ${String(i).padStart(2, "0")}`,
    })).reverse();
    expect(goalLines(summaryGoals, GOALS_PROMPT_TOKENS - promptTokens(`${header}\n`))).toEqual(chat.split("\n\n")[0]!.split("\n").slice(1));
  });
});

describe("currentOnly", () => {
  it("blanks replaced picks and keeps the line numbers", () => {
    const first = applyPicks("", [pick("forum look", "A - plain list", "a looks cleanest", at(17, 10))])!;
    const text = applyPicks(first.text, [pick("forum look", "C - Reddit cards", "actually c", at(17, 10, 40))])!.text;
    const only = currentOnly(text);
    expect(only.split("\n")).toHaveLength(text.split("\n").length);
    expect(only).not.toMatch(/plain list|cleanest/);
    expect(only).toContain('- Picked: C - Reddit cards\n- Said: "actually c"');
  });
});

describe("picks index", () => {
  const keys = (count: number) => Array.from({ length: count }, (_, i) => `area ${i + 1} look`);

  it("names every current pick's key within the cap at 34 picks", () => {
    const text = applyPicks("", keys(34).map((key, i) => pick(key, `answer ${i + 1} with a few words`, "yes", at(1 + Math.floor(i / 4), i % 4))))!.text;
    const block = picksBlock(text, PICKS_PROMPT_TOKENS);
    expect(promptTokens(block)).toBeLessThanOrEqual(300);
    expect(block).toContain("- area 34 look (11-09): answer 34 with a few words");
    for (const key of keys(34)) expect(block).toContain(key);
  });

  it("names every key of eight picture picks with tweaks, the newest in full", () => {
    const text = applyPicks("", keys(8).flatMap((key, i) => [
      pick(key, `C - option ${i + 1} cards`, "c", at(10 + i, 9), { picture: { path: `C:\\Users\\me\\Desktop\\Orbit-cards\\day-11${i}\\mock\\C.png` } }),
      tweak(key, "make the header a bit smaller", at(10 + i, 10)),
      tweak(key, "and use a blue accent instead of orange", at(10 + i, 11)),
    ]))!.text;
    const block = picksBlock(text, PICKS_PROMPT_TOKENS);
    expect(promptTokens(block)).toBeLessThanOrEqual(300);
    expect(block).toContain('- area 8 look (11-17): C - option 8 cards (C:\\Users\\me\\Desktop\\Orbit-cards\\day-117\\mock\\C.png) + tweaks: "make the header a bit smaller" (11-17), "and use a blue accent instead of orange" (11-17)');
    for (const key of keys(8)) expect(block).toContain(key);
  });

  it("keeps a long non-Latin newest pick and the other keys in view", () => {
    const korean = "포럼 화면은 레딧처럼 카드가 쌓이는 모양으로 하고 제목과 미리보기와 댓글 수를 보여준다".repeat(2);
    const text = applyPicks("", [
      ...keys(9).map((key, i) => pick(key, `answer ${i + 1}`, "yes", at(10, 9, i))),
      pick("포럼 화면 모양", korean, "그걸로 해", at(17, 10)),
      ...["헤더를 더 작게 해 줘 지금보다 반 정도로", "주황 대신 파란 포인트 색으로 바꿔 줘", "댓글 수는 오른쪽 위에 작게 보여 줘"].map((said, i) => tweak("포럼 화면 모양", said, at(17, 11, i))),
    ])!.text;
    const block = picksBlock(text, PICKS_PROMPT_TOKENS);
    expect(promptTokens(block)).toBeLessThanOrEqual(300);
    expect(block).toContain("- 포럼 화면 모양 (11-17): 포럼 화면은");
    for (const key of keys(9)) expect(block).toContain(key);
  });
});

describe("applyPicks order", () => {
  it("treats the same option in other words as a restatement that keeps its tweaks", () => {
    const first = applyPicks("", [pick("forum look", "C - Reddit cards", "c", at(17, 10)), tweak("forum look", "make the header smaller", at(17, 11))])!;
    expect(applyPicks(first.text, [pick("forum look", "C - Reddit-style cards", "yes, c with the reddit style cards", at(17, 12))])).toBeNull();
  });

  it("replaces a pick when the same letter names a changed option", () => {
    const blue = applyPicks("", [pick("Header color", "A - blue header", "a", at(17, 10))])!;
    const red = applyPicks(blue.text, [pick("Header color", "A - red header", "For Header color, pick A - red header instead.", at(17, 10, 2))])!;
    expect(red).toMatchObject({ picks: 1, replaced: 1 });
    expect(red.text).toContain("- Picked: ~~A - blue header~~");
    expect(currentPicks(red.text).map(({ picked }) => picked)).toEqual(["A - red header"]);
    expect(applyPicks(red.text, [pick("Header color", "A - red header bar", "a, the red header bar", at(17, 10, 3))])).toBeNull();
  });

  it("lands a tweak the user asks for again after reversing it", () => {
    const first = applyPicks("", [pick("forum look", "C - Reddit cards", "c", at(17, 10)), tweak("forum look", "make the header smaller", at(17, 11))])!;
    const back = applyPicks(first.text, [tweak("forum look", "keep the header large", at(17, 12)), tweak("forum look", "make the header smaller", at(17, 13))])!;
    expect(currentPicks(back.text)[0]!.tweaks.map(({ said }) => said)).toEqual(["make the header smaller", "keep the header large", "make the header smaller"]);
    expect(applyPicks(back.text, [tweak("forum look", "keep the header large", at(17, 12)), tweak("forum look", "make the header smaller", at(17, 13))])).toBeNull();
  });

  it("never lets a replayed older pick replace a newer one", () => {
    const a = applyPicks("", [pick("forum look", "A - plain list", "a", at(17, 10))])!;
    const c = applyPicks(a.text, [pick("forum look", "C - Reddit cards", "actually c", at(17, 10, 1))])!;
    expect(applyPicks(c.text, [pick("forum look", "A - plain list", "a", at(17, 10))])).toBeNull();
    const first = { ...pick("forum look", "A - plain list", "a", at(17, 10)), thread: "t1", messageId: "m1", questionId: "q1" };
    const second = { ...pick("forum look", "C - Reddit cards", "actually c", first.at), thread: "t1", messageId: "m2", questionId: "q1" };
    const tied = applyPicks("", [first, second])!;
    expect(currentPicks(tied.text)[0]?.messageId).toBe("m2");
    expect(applyPicks(tied.text, [first, second])).toBeNull();
  });
});

describe("the picks block size", () => {
  it("shows every current pick in full, not the newest one and the rest by name", () => {
    const changes = [
      ...Array.from({ length: 78 }, (_, n) => pick(`topic number ${n}`, `Option ${n} - plain words`, `option ${n}`, at(1 + Math.floor(n / 20), n % 20))),
      tweak("topic number 0", "make the header a bit smaller", at(1, 0, 30)),
    ];
    const block = picksBlock(applyPicks("", changes)!.text);
    expect(block.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(78);
    expect(block).not.toMatch(/\(\+\d+ more\)/);
    expect(block).toContain('- topic number 0 (11-01): Option 0 - plain words + tweaks: "make the header a bit smaller" (11-01)');
  });
});

describe("all picks in the system prompt", () => {
  it("a new tweak or pick rides as a small change, never a session recycle", () => {
    const before = applyPicks("", Array.from({ length: 78 }, (_, n) => pick(`topic number ${n}`, `Option ${n} - plain words`, `option ${n}`, at(1 + Math.floor(n / 20), n % 20))))!.text;
    for (const change of [tweak("topic number 3", "make the header a bit smaller", at(9, 9)), pick("topic number 3", "Option X - other words", "actually x", at(9, 9)), pick("new topic", "Option N - new words", "n", at(9, 9))]) {
      const after = applyPicks(before, [change])!.text;
      const update = withSystemChanges("hi", picksBlock(before), picksBlock(after));
      expect(update).not.toBeNull();
      expect(update!.length).toBeLessThan(1_000);
    }
  });
});

describe("typed card answers", () => {
  // SAFETY: applyPicks reads only these binding fields; a verified one is minted by validatePickBinding.
  const answer = (messageId: string, picked: string, when: number, typed: boolean) =>
    pick("Which database?", picked, picked, when, { tapped: true, typed, binding: { at: when, messageId, questionId: "q1", thread: "t1", files: [], overPictures: [], named: true } as never });

  it("never lets a later press replace a typed card answer, here or through a merge", () => {
    const typed = applyPicks("", [answer("a1", "Postgres", at(26, 10), true)])!.text;
    expect(typed).toContain("- Typed: yes\n");
    expect(typed).not.toContain("- Tapped: yes");
    expect(applyPicks(typed, [answer("a2", "MySQL", at(26, 11), false)])).toBeNull();
    const pressed = applyPicks("", [answer("a2", "MySQL", at(26, 11), false)])!.text;
    for (const merged of [mergeTimelines(typed, pressed)!, mergeTimelines(pressed, typed)!]) {
      expect(currentPicks(merged).map(({ picked, typed }) => [picked, typed])).toEqual([["Postgres", true]]);
      expect(mergeTimelines(merged, pressed)).toBe(merged);
    }
  });

  it("lets a newer typed answer replace a press on its card, and a press of the same option it types becomes typed", () => {
    const pressed = applyPicks("", [answer("a1", "MySQL", at(26, 10), false)])!.text;
    expect(currentPicks(applyPicks(pressed, [answer("a2", "Postgres", at(26, 11), true)])!.text).map(({ picked, typed }) => [picked, typed])).toEqual([["Postgres", true]]);
    const retyped = applyPicks(pressed, [answer("a2", "MySQL", at(26, 11), true)])!.text;
    expect(applyPicks(retyped, [answer("a3", "Postgres", at(26, 12), false)])).toBeNull();
  });

  it("keeps a typed card answer beside a later typed answer to another question under its key", () => {
    const card = applyPicks("", [answer("a1", "Postgres", at(26, 10), true)])!.text;
    // SAFETY: applyPicks reads only these binding fields; a verified one is minted by validatePickBinding.
    const other = pick("Which database?", "SQLite", "Use SQLite for the desktop cache", at(26, 11), { binding: { at: at(26, 11), messageId: "a2", questionId: "q2", thread: "t1", files: [], overPictures: [], named: true } as never });
    const text = applyPicks(card, [other])!.text;
    expect(currentPicks(text).map(({ picked, questionId }) => [picked, questionId])).toEqual([["Postgres", "q1"], ["SQLite", "q2"]]);
    expect(currentPicks(mergeTimelines(card, text)).map(({ picked }) => picked)).toEqual(["Postgres", "SQLite"]);
  });

  // written by review-base's applyPicks: taps, a revised tap, typed and unbound picks, a tweak, a goal and a legacy line
  const older = `# Decision timeline

The user's picks in their own words, oldest first. Auto Notes writes this file from the chat; bots read it and never edit it. A newer pick on the same question replaces the old one, which stays here struck out with a pointer to the newer pick. A tweak adds to the pick it changes. Only current picks load into the bot's prompt.

## 2026-11-20 | forum look | replaced by 2026-11-22 09:00
- Picked: ~~C - Reddit cards~~
- Said: "go with c"
- Binding: unbound

## 2026-11-21 10:00 | Which theme? | replaced by 2026-11-21 11:00
- Picked: ~~Dark~~
- Said: "Dark"
- At: 1795222800000
- Tapped: yes
- Thread: t1
- Message: a1
- Question: q1
- Binding: verified

## 2026-11-21 11:00 | Which theme? | current
- Picked: Light
- Said: "Light"
- At: 1795226400000
- Tapped: yes
- Thread: t1
- Message: a2
- Question: q1
- Binding: verified

## 2026-11-22 09:00 | forum look | current
- Picked: B - tiles
- Over: C - Reddit cards
- Said: "actually b"
- At: 1795305600000
- Thread: t1
- Message: a3
- Question: q2
- Binding: verified
- Tweak 2026-11-22 09:05: "make the tiles a bit smaller"

## 2026-11-23 14:00 | Signing service | replaced by 2026-11-23 15:00
- Picked: ~~Cloud signing~~
- Said: "Cloud signing"
- At: 1795410000000
- Tapped: yes
- Thread: t1
- Message: a4
- Question: q3
- Binding: verified

## 2026-11-23 15:00 | Signing service | current
- Picked: Local signing
- Said: "Use Local signing for desktop builds"
- At: 1795413600000
- Thread: t1
- Message: a5
- Question: q4
- Binding: verified

## 2026-11-24 10:00 | Which database? | replaced by 2026-11-24 11:00
- Picked: ~~SQLite~~
- Said: "SQLite"
- At: 1795482000000
- Tapped: yes
- Thread: t1
- Message: a6
- Question: q5
- Binding: verified

## 2026-11-24 11:00 | Which database? | current
- Picked: Postgres
- Said: "Postgres please"
- At: 1795485600000
- Thread: t1
- Message: a7
- Question: q5
- Binding: verified

## 2026-11-24 12:00 | Glasses v1 | current
- Picked: CEO meeting tool: person brief + top 3 competitors
- Kind: goal

## 2026-11-01 | release channel | replaced by 2026-11-25 09:00
- Picked: ~~Release channel: stable~~

## 2026-11-25 09:00 | release channel | current
- Picked: Beta
- Said: "beta for now"

## 2026-11-25 10:00 | Where should missing values appear? | current
- Picked: Last
- Said: "Last"
- At: 1795568400000
- Tapped: yes
- Thread: t1
- Message: a8
- Question: q6
- Binding: verified
`;

  it("reads a picks file an older build wrote byte for byte, in the same order", () => {
    expect(renderTimeline(parseTimeline(older))).toBe(older);
    expect(parseTimeline(older).entries.some(({ typed }) => typed)).toBe(false);
    expect(currentPicks(older).map(({ key, picked }) => [key, picked])).toEqual([
      ["Which theme?", "Light"], ["forum look", "B - tiles"], ["Signing service", "Local signing"], ["Which database?", "Postgres"], ["release channel", "Beta"], ["Where should missing values appear?", "Last"],
    ]);
    expect(picksBlock(older)).toBe("Open goals the user set, in their words: build toward each until they finish or drop it, then call pin_goal with done.\n- Glasses v1 (11-24): CEO meeting tool: person brief + top 3 competitors\n\nCurrent picks, newest first: the user's own, each beating older notes unless they changed it since. Build from a pick's picture plus its tweaks, never a new option. History: memory/decisions.md (Auto Notes writes it; never edit).\n- Where should missing values appear? (11-25): Last\n- release channel (11-25): Beta\n- Which database? (11-24): Postgres\n- Signing service (11-23): Local signing\n- forum look (11-22): B - tiles + tweaks: \"make the tiles a bit smaller\" (11-22)\n- Which theme? (11-21): Light");
  });
});

describe("a card pick's whole question", () => {
  const asked = 'New default theme: name it "Precision Arcade", dots twinkle in once when a chat opens then hold still, light version made to match?';
  const cut = "New default theme: name it..., light version made to match?";
  const filed = (key: string, when: number) => applyPicks("", [pick(key, "Build it (my pick)", "Build it (my pick)", when, { asked })])!.text;
  const line = (text: string, now: number) => picksBlock(text, Infinity, now).split("\n").at(-1);

  it("stores the question at any age and reads it back", () => {
    const text = filed(cut, at(8, 15, 37));
    expect(text).toContain(`- Asked: ${asked}\n`);
    expect(currentPicks(text)[0]).toMatchObject({ key: cut, asked });
    expect(renderTimeline(parseTimeline(text))).toBe(text);
  });

  it("shows the whole question for a cut key up to 3 days, then the cut key", () => {
    const text = filed(cut, at(8, 15, 37));
    expect(line(text, at(11, 15, 36))).toBe(`- ${asked} (11-08): Build it (my pick)`);
    expect(line(text, at(11, 15, 38))).toBe(`- ${cut} (11-08): Build it (my pick)`);
  });

  it("keeps a key that was not cut", () => {
    expect(line(filed("New default theme", at(8, 15, 37)), at(8, 16))).toBe("- New default theme (11-08): Build it (my pick)");
  });
});

describe("a card pick's whole question within a budget", () => {
  const cut = "New default theme: name it..., light version made to match?";
  const when = at(8, 15, 37);
  // SAFETY: applyPicks reads only these binding fields; a verified one is minted by validatePickBinding.
  const card = (asked?: string) =>
    pick(cut, "Yes", "Yes", when, { tapped: true, asked, binding: { at: when, messageId: "a1", questionId: "q1", thread: "t1", files: [], overPictures: [], named: true } as never });
  const older = Array.from({ length: 10 }, (_, i) => pick(`question ${i + 1}`, `answer ${i + 1}`, "yes", at(1, 8, i)));

  it("never lets a long question overflow the cap or push out older picks", () => {
    for (const asked of ["a".repeat(2_000), "가".repeat(2_000)]) {
      const block = picksBlock(applyPicks("", [...older, card(asked)])!.text, PICKS_PROMPT_TOKENS, at(8, 16));
      expect(promptTokens(block)).toBeLessThanOrEqual(PICKS_PROMPT_TOKENS);
      expect(block).toContain(`- ${cut} (11-08): Yes`);
      expect(block).toMatch(/question 10/);
    }
  });

  it("drops the whole question before dropping picture and tweaks under a cap", () => {
    const picture = { path: "C:\\mock\\release.png" };
    const restriction = "Do not deploy until I approve.";
    for (const asked of [`Release checklist: ${"step ".repeat(93)}`, "a".repeat(2_000)]) {
      const text = applyPicks("", [
        pick(cut, "Ship it", "Ship it", when, { tapped: true, asked, binding: { at: when, messageId: "a1", questionId: "q1", thread: "t1", picture, files: [picture.path], overPictures: [], named: true } as never }),
        tweak(cut, restriction, at(8, 15, 40)),
      ])!.text;
      const block = picksBlock(text, PICKS_PROMPT_TOKENS, at(8, 16));
      expect(promptTokens(block)).toBeLessThanOrEqual(PICKS_PROMPT_TOKENS);
      expect(block).toContain(`- ${cut} (11-08): Ship it (${picture.path}) + tweaks: "${restriction}" (11-08)`);
    }
  });

  it("keeps the question through a merge with an older build's copy", () => {
    const asked = 'New default theme: name it "Precision Arcade", dots twinkle in once when a chat opens then hold still, light version made to match?';
    const plain = applyPicks("", [pick("Which database?", "Postgres", "postgres", at(7, 9)), card()])!.text;
    const full = applyPicks("", [card(asked)])!.text;
    expect(plain < full).toBe(true);
    for (const merged of [mergeTimelines(plain, full)!, mergeTimelines(full, plain)!]) expect(currentPicks(merged).find(({ key }) => key === cut)?.asked).toBe(asked);
  });

  it("stores the question when a newer tap renews an older build's answer", () => {
    const asked = 'New default theme: name it "Precision Arcade", dots twinkle in once when a chat opens then hold still, light version made to match?';
    const later = at(8, 15, 50);
    const plain = applyPicks("", [card()])!.text;
    const renewed = applyPicks(plain, [pick(cut, "Yes", "Yes", later, { tapped: true, asked, binding: { at: later, messageId: "a2", questionId: "q1", thread: "t1", files: [], overPictures: [], named: true } as never })])!.text;
    expect(currentPicks(renewed)).toMatchObject([{ key: cut, picked: "Yes", asked }]);
  });
});
