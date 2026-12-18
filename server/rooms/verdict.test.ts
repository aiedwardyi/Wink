import { expect, it } from "vitest";

import { Ballot } from "./verdict.ts";

function asked(question: string, ...replies: string[][]) {
  const ballot = new Ballot(replies.map((_, i) => String(i)), question);
  replies.forEach((texts, i) => ballot.record(String(i), texts));
  return ballot.result();
}

function result(...votes: (string | string[])[]) {
  return asked("Which?", ...votes.map((vote, i) => typeof vote === "string" ? [`**${vote}**\n\nReason ${i}.`] : vote));
}

it.each([
  ["Train", "train", "Train.", "\"Train\"", "“Train.”", "'TRAIN'!", "The train"],
  ["Take the train", "take  the train"],
  ["네", "예", "네.", "네, 소수예요"],
  ["아니오", "아니요."],
  ["예", "Yes", "Yes, it is"],
  ["기차", "기차가 나아요", "기차요", "기차로 가요.", "기차입니다", "기차예요"],
])("counts %s and its other spellings as one answer", (...votes) => {
  const verdict = result(...votes)!;
  expect(verdict.answers).toEqual([expect.objectContaining({ decision: votes[0], reason: "Reason 0." })]);
  expect(new Set(verdict.votes.map(vote => vote.answerId))).toEqual(new Set([verdict.answers[0]!.id]));
});

it("shows the option's own name when the first reply added words to it", () => {
  const verdict = result("기차가 나아요", "버스", "기차")!;
  expect(verdict.answers.map(answer => answer.decision)).toEqual(["기차", "버스"]);
  expect(verdict.votes.map(vote => vote.answerId)).toEqual(["기차", "버스", "기차"]);
});

it.each([
  ["C", "C++", "C#"], ["1.0", "1.1", "10"], ["Yes", "No"], ["예", "아니요"], ["Node", ".node"], ["React", "React Native"],
  ["기차", "기차역"], ["서울", "서울 근교"], ["가", "가을"], ["고양", "고양이"], ["Plan A", "Plan B"],
])("keeps %s and %s apart", (...votes) => {
  expect(result(...votes)!.answers.map(answer => answer.decision)).toEqual(votes);
});

it("takes the choice from a reply that looked something up first", () => {
  const verdict = result(
    ["I'll look at the button on the page, then pick.", "The page is a pancake house.", "**Book a table**\n\nIt says what happens."],
    ["**Book a table**\nClear.", "I also fixed a typo in the note."],
  )!;
  expect(verdict.answers).toEqual([{ id: "book a table", decision: "Book a table", reason: "It says what happens." }]);
});

it("writes the reason without markdown marks", () => {
  const verdict = result(["**Book a table**\n\n- `index.html` already says **so**, see [the page](<C:/My site/index.html>)."], "Reserve now")!;
  expect(verdict.answers[0]!.reason).toBe("index.html already says so, see the page.");
});

it.each([
  ["Train or bus?", "Train\n\nCalmer.", ["Train"]],
  ["Train or bus?", "Bus.\nCheaper.", ["Train", "Bus"]],
  ["Train or bus?", "**Train**: calmer.", ["Train"]],
  ["Which of the two above?", "train\n\nCalmer.", ["Train"]],
  ["기차가 나아, 버스가 나아?", "버스가 나아요\n\n싸요.", undefined],
  ["Train or bus?", "Looking at the times now.\n\nOne moment.", undefined],
  ["Which bookstore is better?", "Ok.\n\nLet me look.", undefined],
  ["기차가 나아, 버스가 나아?", "버스\n\n싸요.", ["Train", "버스"]],
])("reads a choice without its marks beside a marked one: %s %s", (question, reply, decisions) => {
  expect(asked(question, ["**Train**\n\nFaster."], [reply])?.answers.map(answer => answer.decision)).toEqual(decisions);
});

it("reads a plain yes or no only beside a marked one", () => {
  expect(asked("Is 17 prime?", ["**Yes**\n\nOnly 1 and 17."], ["No\n\nI think not."])?.answers.map(answer => answer.decision)).toEqual(["Yes", "No"]);
  expect(asked("Can you check the logs?", ["Yes, on it.\n\nNothing odd."], ["Yes.\n\nAll quiet."])).toBeUndefined();
  expect(asked("Train or bus?", ["**Train**\n\nFaster."], ["Yes, on it.\n\nOne moment."])).toBeUndefined();
});

it("has no result until every reply chooses readably", () => {
  expect(result("Train")).toBeUndefined();
  expect(result("Train", ["I am on the release."])).toBeUndefined();
  expect(result("Train", ["Three ideas.\n\n**Purr**\nShort."])).toBeUndefined();
});
