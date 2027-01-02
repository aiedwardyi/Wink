import { expect, it } from "vitest";

import { councilView } from "../../shared/council.ts";
import { redactSecrets } from "../redact.ts";
import { readVerdict } from "./council.ts";
import { apart, openPicks, readVote } from "./verdict.ts";

function asked(question: string, ...replies: string[][]) {
  const seats = replies.map((_, i) => ({ botId: String(i), name: "Bot" + i }));
  const rows = replies.map((texts, i) => ({ id: "row" + i, turnLineId: "q", from: { botId: String(i) }, vote: readVote(texts, question) }));
  return councilView("q", { seats }, rows);
}

function result(...votes: (string | string[])[]) {
  return asked("Which?", ...votes.map((vote, i) => typeof vote === "string" ? [`**${vote}**\n\nReason ${i}.`] : vote));
}
const decisions = (view: ReturnType<typeof asked>) => view.sides.map((side) => side.decision);

it.each([
  ["Train", "train", "Train.", "\"Train\"", "“Train.”", "'TRAIN'!", "The train"],
  ["Take the train", "take  the train", "Take train"],
  ["Wait for the January sale", "Wait for January sale"],
  ["네", "예", "네."],
  ["아니오", "아니요."],
  ["예", "Yes", "yes."],
  ["기차", "기차요", "기차입니다", "기차예요"],
])("counts %s and its other spellings as one answer", (...votes) => {
  const { sides, percent } = result(...votes);
  expect(sides).toEqual([expect.objectContaining({ decision: votes[0], reason: "Reason 0." })]);
  expect(sides[0]!.botIds).toHaveLength(votes.length);
  expect(percent).toBe(100);
});

it("shows the option's own name when the first reply said it politely", () => {
  const { sides } = result("기차예요", "버스", "기차");
  expect(sides).toMatchObject([{ decision: "기차", botIds: ["0", "2"] }, { decision: "버스", botIds: ["1"] }]);
});

it.each([
  ["C", "C++", "C#"], ["1.0", "1.1", "10"], ["Yes", "No"], ["예", "아니요"], ["Node", ".node"], ["React", "React Native"],
  ["기차", "기차역"], ["서울", "서울 근교"], ["가", "가을"], ["고양", "고양이"], ["Plan A", "Plan B"],
  ["Ship today", "Ship a week from today"], ["네", "네, 하지만 내일만"], ["기차", "기차는 안 돼요"], ["Yes, only if it rains", "Yes, only if dry"], ["Buy it now", "Don't buy it now"],
])("keeps %s and %s apart", (...votes) => {
  expect(decisions(result(...votes))).toEqual(votes);
});

it.each([
  ["1 mW", "1 MW"], ["5 Mb", "5 MB"], ["few guests", "a few guests"], ["Take vitamin A daily", "Take vitamin daily"],
])("keeps %s and %s apart", (...votes) => {
  expect(decisions(result(...votes))).toEqual(votes);
});

it("counts 5 PM and 5 pm as one answer", () => {
  expect(result("5 PM", "5 pm").percent).toBe(100);
});

it.each([
  ["1,000 dollars", "1000 dollars"], ["1000.00 dollars", "1000 dollars"], ["1,000.00 dollars", "1,000 dollars"], ["$1,000", "$1000"], ["$1,000.00", "$1000"],
  ["1000.00", "1,000"], ["12,345 won", "12345 won"], ["1,000,000 dollars", "1000000 dollars"], ["1000000.000 dollars", "1000000 dollars"], ["2,500.00 kg", "2500 kg"],
  ["10,000.0 copies", "10000 copies"], ["999.00 dollars", "999 dollars"], ["1,500.00", "1500.00"], ["€1,000", "€1000"], ["42.00", "42"],
  ["42,000", "42000.00"], ["7,654,321", "7654321.00"], ["100.0%", "100%"], ["-1,000", "-1000"], ["+2,000.00", "+2000"],
  ["0.00", "0"], ["1,000 cars", "1000 cars"], ["3,600.00 seconds", "3600 seconds"], ["8,500.0 grams", "8500 grams"], ["123,456.00", "123456"],
  ["66,000.00 yen", "66000 yen"], ["15,000,000", "15000000.000"], ["700,000", "700000.0"], ["1,001.00", "1001"], ["1,000.000", "1000"],
  ["1,000.50 dollars", "1000.50 dollars"], ["12,000.75 km", "12000.75 km"], ["5.0 GB", "5 GB"], ["5.00GB", "5GB"], ["1,000-2,000 dollars", "1000-2000 dollars"],
  ["1,000원", "1000원"], ["1,000 원", "1000 원"], ["1,000만 원", "1000만 원"], ["예산은 1,000달러", "예산은 1000.00달러"], ["Spend 1,000 dollars, not 2,000", "Spend 1000 dollars, not 2000.00"],
  ["1,000 dollars.", "1000.00 dollars"], ["At most 1,000 dollars", "at most 1000 dollars"],
])("counts %s and %s as one answer, shown as the first typed it", (first, second) => {
  for (const pair of [[first, second], [second, first]]) {
    const { sides, percent } = result(...pair);
    expect(sides).toEqual([expect.objectContaining({ decision: pair[0]!.replace(/\.$/, ""), botIds: ["0", "1"] })]);
    expect(percent).toBe(100);
  }
});

it.each([
  ["5.10 dollars", "5.1 dollars"], ["1.5 dollars", "15 dollars"], ["10:30", "10:03"], ["10:30", "1030"], ["1,5", "15"], ["1,5", "1.5"],
  ["1,000 dollars", "10,000 dollars"], ["1000.00 dollars", "1000.50 dollars"], ["$1,000", "€1,000"], ["1,000 dollars", "1,000 euros"], ["-1,000 dollars", "1,000 dollars"],
  ["+1000", "-1000"], ["1,000 kg", "1,000 g"], ["2.50 dollars", "2.5 dollars"], ["1,250.50 dollars", "1250.5 dollars"], ["12:00", "12:01"],
  ["1,00 dollars", "100 dollars"], ["1,0000", "10000"], ["0,123", "123"], ["12,345,67", "1234567"], ["1,00,000 rupees", "100000 rupees"],
  ["500.000 euros", "500 euros"], ["1.000", "1"], ["5,000", "5.000"], ["1.000.000", "1"], ["1.0.357", "1.357"],
  ["2026-12-05", "2026-05-12"], ["5%", "5"], ["5 GB", "5"], ["100.00%", "1000%"], ["15,000", "15.00"],
  ["1000원", "1만원"], ["천 원", "1000원"], ["1만 원", "10,000원"], ["1,000원", "1,000엔"], ["오전 5시", "오후 5시"],
  ["10:30", "10:30:00"], ["2.0", "2.10"], ["1,234,567", "1,234,568"], ["3,000 meters", "3,000 kilometers"], ["12,345.00", "12,345.01"], ["7:30", "7:30pm"],
])("keeps %s and %s apart, whoever says it first", (first, second) => {
  const key = (said: string) => readVote([`**${said}**\n\nIt fits.`], "How much?").pick!;
  for (const pair of [[first, second], [second, first]]) {
    expect(decisions(result(...pair))).toEqual(pair);
    expect(apart("How much?", key(pair[0]!), key(pair[1]!))).toBe(true);
  }
});

it.each(["1,000", "1000.00"])("takes a written verdict of 1,000 dollars beside a reply that says %s", (amount) => {
  const answers = [`I would keep the budget at ${amount} dollars.`, "Our budget at 1,000 dollars is fine.", "Ask Kim."].map((text, i) => ({ botId: String(i), text }));
  expect(readVerdict("VERDICT: Budget at 1,000 dollars\nAGREE: 1, 2", "How much?", answers)).toMatchObject({ decision: "Budget at 1,000 dollars", agree: ["0", "1"] });
});

it.each([
  ["**Yes**, only if it is wet", "Yes, only if it is wet"],
  ["**Yes**\n\nOnly if it is dry.", "Yes, only if it is dry"],
  ["**Yes**\n\nOnly if it costs $2.50 or less. That is the budget.", "Yes, only if it costs $2.50 or less"],
  ["**Yes**\n\nIt works.\n\nOnly if we use v3.1.2.", "Yes, only if we use v3.1.2"],
  ["**Yes**\n\nAfter version 2.4 ships.", "Yes, after version 2.4 ships"],
  ["**예**\n\n단, 2.5달러 이하일 때만요.", "예, 단, 2.5달러 이하일 때만요"],
  ["**예**\n\n2.5달러 이하일 때만요.", "예, 2.5달러 이하일 때만요"],
  ["**Coffee**\n\nOnly before noon.", "Coffee, only before noon"],
  ["**Yes**\n\nOnly on weekdays.", "Yes, only on weekdays"],
  ["**Yes**\n\nIt is safe, but only after the tests pass.", "Yes, but only after the tests pass"],
  ["**Yes**\n\nUnless it rains.", "Yes, unless it rains"],
  ["**Yes**\n\nIt is safe.\n\nOnly if the backup ran.", "Yes, only if the backup ran"],
  ["**Train**\n\nIf you leave early, it is calm.", "Train, if you leave early, it is calm"],
  ["**예**\n\n비가 안 올 때만요.", "예, 비가 안 올 때만요"],
  ["**예**\n\n비가 안 오면 가요.", "예, 비가 안 오면 가요"],
  ["**Yes**\n\nIt fits.", "Yes"],
  ["**예**\n\n화면 크기가 커요.", "예"],
])("keeps the condition of %j with its pick", (reply, decision) => {
  expect(readVote([reply], "Can we go?").decision).toBe(decision);
});

it("never shows a plain yes for two that hang on opposite conditions", () => {
  const view = result(["**Yes**, only if it is wet"], ["**Yes**\n\nOnly if it is dry."]);
  expect(view).toMatchObject({ decided: false, percent: 50 });
  expect(decisions(view)).toEqual(["Yes, only if it is wet", "Yes, only if it is dry"]);
});

it("keeps different decimal conditions apart even when the reader agrees", () => {
  const answers = ["2.50", "2.90"].map((cost) => ({ botId: cost, text: `**Yes**\n\nOnly if it costs $${cost} or less.` }));
  expect(asked("Buy?", ...answers.map(({ text }) => [text])).percent).toBe(50);
  expect(readVerdict("VERDICT: Yes\nAGREE: 1, 2", "Buy?", answers)).toBeUndefined();
});

it.each([
  [["**Yes**\n\nIt is green.", "Actually no."]], [["**Yes**\n\nIt is green.\n\nWait, no: one test is red."]], [["**예**\n\n좋아요.", "아니, 다시 보니 안 돼요."]],
])("counts no pick a bot took back: %j", (texts) => {
  expect(readVote(texts, "Is it green?")).toEqual({});
});

it("counts the last plain yes or no of a bot that answered twice", () => {
  expect(readVote(["**Yes**\n\nIt is green.", "No\n\nOne test is red."], "Is it green?")).toMatchObject({ pick: "no", reason: "One test is red." });
});

it.each(["Final answer: **No**. The ferry is closed.", "최종 답변: 아니요.", "결론은 아니요.", "**No**"])("counts the final answer in %s", (end) => {
  for (const texts of [["**Yes**\n\nLooks fine.\n\n" + end], ["**예**\n\n좋아요. " + end], ["**Yes**\n\nLooks fine.", end]]) {
    expect(readVote(texts, "Go?").pick).toBe("no");
  }
});

it("keeps the condition of the last answer", () => {
  expect(readVote(["**No**\n\nToo much. Final answer: **Yes**, only if it costs $2.50."], "Buy?").decision).toBe("Yes, only if it costs $2.50");
});

it.each(["Actually, Bus.", "Scratch that.", "Final answer: Bus.", "정정합니다. 버스."])("never lets the reader restore a choice after %s", (end) => {
  const text = "**Train**\n\nIt fits.";
  const answers = [{ botId: "a", text }, { botId: "b", text: text + "\n\n" + end }];
  expect(readVote([answers[1]!.text], "Train or bus?").pick).toBeUndefined();
  expect(readVerdict("VERDICT: Train\nAGREE: 1, 2", "Train or bus?", answers)).toBeUndefined();
});

it("counts a written verdict only on the answers that are there", () => {
  const seats = ["0", "1", "2"].map((botId) => ({ botId, name: "Bot" + botId }));
  const rows = [{ id: "row0", turnLineId: "q", from: { botId: "0" }, vote: { pick: "pasta", decision: "Pasta" } }];
  const view = councilView("q", { seats, verdict: { decision: "Pasta", reason: "", agree: ["0", "1", "2"] } }, rows);
  expect(view.sides).toMatchObject([{ botIds: ["0"] }]);
  expect(view.percent).toBeLessThan(100);
});

it("takes the choice from a reply that looked something up first", () => {
  const { sides } = result(
    ["I'll look at the button on the page, then pick.", "The page is a pancake house.", "**Book a table**\n\nIt says what happens."],
    ["**Book a table**\nClear.", "I also fixed a typo in the note."],
  );
  expect(sides).toMatchObject([{ decision: "Book a table", reason: "It says what happens.", botIds: ["0", "1"] }]);
});

it("writes the reason without markdown marks", () => {
  const { sides } = result(["**Book a table**\n\n- `index.html` already says **so**, see [the page](<C:/My site/index.html>)."], "Reserve now");
  expect(sides[0]!.reason).toBe("index.html already says so, see the page.");
});

it.each([
  ["Train or bus?", "Train\n\nCalmer.", "Train"],
  ["Train or bus?", "Bus.\nCheaper.", "Bus"],
  ["Train or bus?", "**Train**: calmer.", "Train"],
  ["Which of the two above?", "train\n\nCalmer.", undefined],
  ["기차가 나아, 버스가 나아?", "버스가 나아요\n\n싸요.", undefined],
  ["기차가 나아, 버스가 나아?", "버스\n\n싸요.", "버스"],
  ["Train or bus?", "Looking at the times now.\n\nOne moment.", undefined],
  ["Which bookstore is better?", "Ok.\n\nLet me look.", undefined],
  ["Is 17 prime?", "No\n\nI think not.", "No"],
  ["Train or bus?", "Yes, on it.\n\nOne moment.", undefined],
  ["Salad, Fries, or None. If unsure, abstain. Abstentions do not count.", "**Abstain**\n\nNo preference.", undefined],
  ["No clear pick does not count. Salad, Fries or None?", "**No clear pick**\n\nNo preference.", undefined],
  ["뚜렷한 선택 없음 표는 무효입니다. 샐러드, 감자튀김, 없음 중 어느 쪽?", "**뚜렷한 선택 없음**\n\n둘 다 좋아요.", undefined],
  ["기권은 무효입니다. 샐러드, 감자튀김, 없음 중 어느 쪽?", "기권", undefined],
  ["Train or bus?", "**No clear pick**\n\nBoth are fine.", undefined],
  ["기차, 버스?", "**뚜렷한 선택 없음**\n\n둘 다 좋아요.", undefined],
  ["기차, 버스?", "**뚜렷한 선택이 없음**\n\n둘 다 좋아요.", undefined],
  ["기차, 버스?", "**선택 없음**\n\n둘 다 좋아요.", undefined],
  ["기차, 버스?", "**기권**\n\n둘 다 좋아요.", undefined],
  ["기차, 버스?", "**없음**\n\n둘 다 싫어요.", undefined],
  ["기차, 버스?", "**없음**", undefined],
  ["기차, 버스, 없음?", "", undefined],
  ["찬성, 반대, 기권?", "기권\n\n둘 다 좋아요.", "기권"],
  ["Train, bus or abstain?", "**Abstain**\n\nBoth are fine.", "Abstain"],
  ["Train or bus?", "**Abstain**\n\nBoth are fine.", undefined],
  ["Pick one: train, bus, or 'abstain'.", "**Abstain**\n\nBoth are fine.", "Abstain"],
  ["Pick one: abstain, train or bus.", "**Abstain**\n\nBoth are fine.", "Abstain"],
  ["@alice @bob abstain, train, or bus?", "**Abstain**\n\nBoth are fine.", "Abstain"],
  ["점심으로 뭐가 좋을까 (김밥, 라면, 없음)?", "**없음**\n\n둘 다 별로예요.", "없음"],
  ["점심으로 뭐가 좋을까 (없음, 김밥, 라면)?", "**없음**\n\n둘 다 별로예요.", "없음"],
  ["Lunch (pizza, salad, or abstain)?", "**Abstain**\n\nBoth are fine.", "Abstain"],
  ["Train or bus (abstain if unsure)?", "**Abstain**\n\nBoth are fine.", undefined],
  ["Train or bus? Do not pick both (abstain).", "**Abstain**\n\nBoth are fine.", undefined],
  ["기차나 버스나 기권 중에서 골라줘.", "**기권**\n\n둘 다 좋아요.", "기권"],
  ["기권이나 기차 중에 골라줘.", "**기권**\n\n둘 다 좋아요.", "기권"],
  ["@철수 @영희 기권, 기차, 버스 중 뭐가 나을까?", "**기권**\n\n둘 다 좋아요.", "기권"],
  ["Train or bus? If nothing fits: abstain.", "**Abstain**\n\nBoth are fine.", undefined],
  ["Train or bus? Please do not choose: abstain.", "**Abstain**\n\nBoth are fine.", undefined],
  ["기차, 버스? 모르면: 기권.", "**기권**\n\n둘 다 좋아요.", undefined],
  ["Which key?", "**sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789**\n\nIt works.", undefined],
])("reads %s %s as %s", (question, reply, decision) => {
  expect(readVote([reply], question).decision).toBe(decision);
});

it("counts an explicit Korean option even when the option is no topping", () => {
  const question = "피자에 추가할 토핑은? 치즈, 버섯, 없음 중 하나만 골라 주세요.";
  const answers = ["없음", "없음", "치즈"].map((pick, i) => ({
    botId: String(i), text: "**" + pick + "**\n\n" + (i === 2 ? "치즈가 맛있어요." : "기본 피자가 가장 맛있어요."),
  }));
  const seats = answers.map(({ botId }) => ({ botId, name: botId }));
  const rows = answers.map(({ botId, text }) => ({ id: botId, turnLineId: "q", from: { botId }, vote: readVote([text], question) }));
  const verdict = readVerdict("VERDICT: 없음\nAGREE: 1, 2", question, answers);
  const view = councilView("q", { seats, verdict }, rows);
  expect([view.decided, view.sides[0]?.decision, view.percent]).toEqual([true, "없음", 67]);
});

it.each([
  ["점심 뭐 먹을까 (김밥, 라면, 없음)?", "없음"],
  ["점심 뭐 먹을까 (없음, 김밥, 라면)?", "없음"],
  ["점심 뭐 먹을까 (냉면, 라면, 없음)?", "없음"],
  ["냉면, 라면, 없음?", "없음"],
  ["언제 만날까 (1) 아침 (2) 기권?", "기권"],
  ["기차? 버스? 기권?", "기권"],
  ["Train or bus (or abstain)?", "Abstain"],
  ["When do we meet (morning, evening, abstain)?", "Abstain"],
  ["1. Train\n2. Bus\n3. Abstain", "Abstain"],
  ["Which one?\nTrain\nBus\nAbstain", "Abstain"],
])("counts %j for %s, which it offers", (question, pick) => {
  expect(readVote(["**" + pick + "**\n\nNo preference."], question).decision).toBe(pick);
});

it.each([
  ["Train or bus (if unsure, abstain)?", "Abstain"],
  ["Train or bus (abstain if unsure)?", "Abstain"],
  ["Train or bus (abstain, if unsure)?", "Abstain"],
  ["Train or bus (unsure? abstain)?", "Abstain"],
  ["Train or bus (unsure - abstain)?", "Abstain"],
  ["Train or bus (abstain)?", "Abstain"],
  ["Train or bus? Unsure? Abstain.", "Abstain"],
  ["Train, bus, or, if unsure, abstain?", "Abstain"],
  ["If nothing fits (rare), abstain. Train or bus?", "Abstain"],
  ["Train or bus, or abstain (if unsure)?", "Abstain"],
  ["기차, 버스 (모르면 기권)?", "기권"],
  ["기차, 버스 (잘 모르겠으면, 기권)?", "기권"],
  ["기차, 버스 (기권, 모르겠으면)?", "기권"],
  ["기차, 버스? 잘 모르겠으면, 기권.", "기권"],
  ["기차, 버스, 고르기 어려우면, 기권?", "기권"],
  ["기차, 버스 (맞는 게 없으면, 없음)?", "없음"],
])("leaves out the %j vote for %s, which is only for the unsure", (question, pick) => {
  expect(readVote(["**" + pick + "**\n\nNo preference."], question)).toEqual({});
});

it.each(["없음", "**없음**", "치즈", "**치즈**"])("counts the offered name %s alone, including on a recount", (label) => {
  const question = "추가 토핑은 치즈, 버섯, 없음 중 어느 것? 이유 없이 이름만.";
  const winner = label.replaceAll("*", "");
  const other = winner === "치즈" ? "**없음**\n\n기본 피자가 좋아요." : "**치즈**\n\n맛있어요.";
  const answers = [label, label, other].map((text, i) => ({ botId: String(i), text }));
  const verdict = readVerdict(`VERDICT: ${winner}\nAGREE: 1, 2`, question, answers);
  expect(verdict?.agree).toEqual(["0", "1"]);
  const view = asked(question, [label], [label], [other]);
  expect([view.decided, view.sides[0]?.decision, view.percent]).toEqual([true, winner, 67]);
});

it("sends a pick to the windows as it is, so two of the same length stay apart", () => {
  const votes = ["White", "Green"].map((color) => readVote([`**${color}**\n\nIt fits.`], "Green or white?"));
  expect(redactSecrets({ votes })).toEqual({ votes });
});

/** What the card shows before and after the second call; `all`: that call finds everyone says the same. */
it.each([
  ["Run in the morning or in the evening?", "In the morning", "Morning"],
  ["Buy the TV now or wait for the January sale?", "Wait", "Wait for January sale"],
  ["Buy the TV now or wait for the January sale?", "Wait for the sale", "Wait for the January sale"],
  ["Is it raining?", "네", "네, 비가 와요"],
])("to %s, %s and %s are two sides until they are read, then one", (question, first, second) => {
  for (const picks of [[first, second], [second, first]]) {
    const texts = picks.map((pick) => `**${pick}**\n\nIt fits.`);
    const answers = texts.map((text, i) => ({ botId: String(i), text }));
    expect(asked(question, ...texts.map((text) => [text]))).toMatchObject({ decided: false, percent: 50 });
    expect(openPicks(texts.map((text) => readVote([text], question)), question)).toBe(true);
    const verdict = readVerdict(`VERDICT: ${first}\nREASON: It fits.\nAGREE: 1, 2`, question, answers);
    const seats = answers.map(({ botId }) => ({ botId, name: "Bot" + botId }));
    const rows = answers.map(({ botId, text }) => ({ id: "row" + botId, turnLineId: "q", from: { botId }, vote: readVote([text], question) }));
    expect(councilView("q", { seats, verdict }, rows)).toMatchObject({ decided: true, percent: 100 });
  }
});

it.each([
  ["How much?", "+5", "-5"], ["How much?", "−5", "5"], ["What cap?", "<10", ">10"], ["What cap?", "≤ 10", "≥ 10"],
  ["How much?", "$500", "€500"], ["How much?", "£ 500", "₩ 500"], ["How much?", "USD 50", "EUR 50"],
  ["How much?", "HKD 50", "TWD 50"], ["How much?", "US$500", "CA$500"], ["얼마?", "5만원", "5만엔"],
  ["How much?", "5%", "5"], ["How big?", "5 GB", "5"], ["How fast?", "10 km/h", "10 km/s"],
  ["When?", "2026-12-05", "2026-05-12"], ["When?", "12/05/2026", "05/12/2026"], ["When?", "오전 5시", "오후 5시"],
  ["얼마?", "1 mW입니다", "1 MW입니다"], ["얼마?", "5 MB로", "5 Mb로"], ["얼마?", "1 mΩ", "1 MΩ"], ["얼마?", "1 MiB", "1 Mib"],
  ["Should we use C++ or C?", "C++", "C"], ["Is React or React Native better?", "React", "React Native"], ["Should we go or stay?", "Go", "Stay"], ["갈까요?", "예", "아니요"], ["Ship today or ship a week from today?", "Ship today", "Ship a week from today"],
])("to %s, %s and %s stay two sides, whatever the second call says", (question, first, second) => {
  const answers = [first, second].map((pick, i) => ({ botId: String(i), text: `**${pick}**\n\nIt fits.` }));
  expect(asked(question, ...answers.map(({ text }) => [text]))).toMatchObject({ decided: false, tie: true, percent: 50 });
  expect(readVerdict(`VERDICT: ${first}\nREASON: It fits.\nAGREE: 1, 2`, question, answers)).toBeUndefined();
});

it.each([["5", "+5", "-5"], ["500", "$500", "€500"], ["5시", "오전 5시", "오후 5시"]])("rejects a reader's bare %s for incompatible unmarked answers", (decision, a, b) => {
  const answers = [a, b].map((text, i) => ({ botId: String(i), text }));
  expect(readVerdict(`VERDICT: ${decision}\nAGREE: 1, 2`, "Which?", answers)).toBeUndefined();
});

it("needs no reader for options named with a letter", () => {
  expect(openPicks(["A", "B"].map((name) => readVote([`**Plan ${name}**\n\nSafer.`], "Plan A or plan B?")), "Plan A or plan B?")).toBe(false);
});

it("decides among the clear picks and counts everyone who answered", () => {
  const view = result("Train", ["I am on the release."], "Train", "Bus");
  expect(view).toMatchObject({ total: 4, missing: 0, decided: true, tie: false, percent: 50 });
  expect(view.seats.map(({ state }) => state)).toEqual(["in", "unclear", "in", "in"]);
});

it.each([
  [["Train", "Bus"], 50], [["Train", "Train", "Bus", "Bus"], 50], [["Train", "Bus", "Car"], 33], [["Train", "Train", "Bus", "Car"], 50],
])("calls %s no winner", (votes, percent) => {
  expect(result(...votes)).toMatchObject({ decided: false, tie: true, percent });
});

it("decides as soon as the missing ones cannot turn it, and the percent never falls", () => {
  const seats = ["0", "1", "2", "3"].map((botId) => ({ botId, name: "Bot" + botId }));
  const live = { id: "q", seats: Object.fromEntries(seats.map(({ botId }) => [botId, "asked" as const])) };
  const row = (botId: string, key: string) => ({ id: "row" + botId, turnLineId: "q", from: { botId }, vote: key ? { pick: key, decision: key, reason: "So." } : {} });
  const rows = [row("0", "train"), row("1", "train"), row("2", "train"), row("3", "bus")];
  const steps = [0, 1, 2, 3, 4].map((n) => councilView("q", { seats }, rows.slice(0, n), live));
  expect(steps.map(({ decided }) => decided)).toEqual([false, false, false, true, true]);
  expect(steps.map(({ percent }) => percent)).toEqual([0, 25, 50, 75, 75]);
  // the last one makes no clear pick: still three of four. It fails: three of three
  expect(councilView("q", { seats }, [...rows.slice(0, 3), row("3", "")], live)).toMatchObject({ percent: 75, total: 4, decided: true });
  expect(councilView("q", { seats, ends: { 3: "failed" } }, rows.slice(0, 3))).toMatchObject({ percent: 100, total: 3 });
  // another question's answers never count here
  expect(councilView("other", { seats }, rows, live)).toMatchObject({ missing: 4, percent: 0 });
});

it("says a seat stopped only when the PC that asked says so", () => {
  const seats = [{ botId: "0", name: "East" }, { botId: "1", name: "West" }];
  const states = (...args: Parameters<typeof councilView>) => councilView(...args).seats.map(({ state }) => state);
  expect(states("q", { seats }, [])).toEqual(["open", "open"]);
  expect(states("q", { seats, ends: { 1: "stopped" } }, [])).toEqual(["open", "stopped"]);
  // asked again after a restart: the same seat works again
  expect(states("q", { seats, ends: { 1: "stopped" } }, [], { id: "q", seats: { 1: "asked" } })).toEqual(["open", "asked"]);
});

it("is not decided at two to one with one still out", () => {
  const seats = ["0", "1", "2", "3"].map((botId) => ({ botId, name: "Bot" + botId }));
  const row = (botId: string, key: string) => ({ id: "row" + botId, turnLineId: "q", from: { botId }, vote: { pick: key, decision: key } });
  const view = councilView("q", { seats }, [row("0", "train"), row("1", "bus"), row("2", "train")], { id: "q", seats: { 3: "asked" } });
  expect(view).toMatchObject({ decided: false, tie: false, percent: 50 });
});

it("reads only an open question's differing picks a second time", () => {
  const votes = (...keys: string[]) => keys.map((key) => key ? { pick: key, decision: key } : {});
  expect(openPicks(votes("pasta", "make some pasta"), "What do we cook tonight?")).toBe(true);
  expect(openPicks(votes("pasta", "pasta"), "What do we cook tonight?")).toBe(false);
  expect(openPicks(votes("train", "bus"), "Train or bus?")).toBe(false);
  expect(openPicks(votes("yes", "no"), "Is it worth it?")).toBe(false);
  expect(openPicks(votes("pasta"), "What do we cook tonight?")).toBe(false);
  // a condition is not a plain yes, and neither is the other condition
  expect(openPicks(votes("yes, only if it rains", "yes, only if dry"), "Can we go?")).toBe(true);
  expect(openPicks(votes("yes", "yes", "yes, it is"), "Is it prime?")).toBe(true);
  // three say the same words: nothing left to read
  expect(openPicks(votes("wait for it", "wait for it", "wait for it", "buy it"), "Buy now or wait?")).toBe(false);
  // one named the question's own option, the rest said it in their words
  expect(openPicks(votes("wait", "wait for it", "wait until spring", "buy"), "Buy now or wait?")).toBe(true);
});
