import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { voiceFolder } from "./files.ts";
import { phrases, spoken } from "./text.ts";
import { modelText } from "./engine.ts";

const long = "The incoming team took the last train from the station outside the city to meet the rest of the staff";
const far = "the trucks were already parked behind the large warehouse near the entrance";
const start = "동료들이 도착하기 전에 우리는 역에서 마지막 기차를 타고 사무실에 가서 회의를 준비하고";
const end = "내일 아침에 도착할 모든 물품에 필요한 서류와 안내문을 차례대로 확인했어요.";
const examples = [
  "The test voices are stopped.|Most likely one test browser ignored its mute.",
  "Dr. Lee will meet you at the gate.|Are you ready?",
  "The Work PC has thirty three gigabytes free now, up from eight.",
  "Just one thing left",
  "The gate opens at sixteen forty five.",
  "She said \"Go now.\"|We left.",
  "The report is ready!|Do you want the summary?",
  "Use the left door||Take the lift",
  "First check the boxes, then check the labels.",
  "First item||Second item||Third item",
  "Yes, good news.|They deliver all five hundred boxes on Friday at ten,~and the price stays at one thousand two hundred forty dollars.",
  "We should wait; the bus is early.",
  long+",~"+far+".",
  long+";~"+far+".",
  long+":~"+far+".",
  ...["and","but","so","because","which"].map(word=>long+"~"+word+" "+far+"."),
  "업무 PC에 지금 삼십삼 기가바이트가 비어 있어요.",
  "오늘은 맑아요.|내일은 흐려요.",
  "문서를 보내 주세요||다 읽었어요",
  "시간이 있어요?|Yes, of course.|고마워요!",
  "목록||기차표||지갑",
  start+"~"+end,
  start+",~"+end,
  start.replace(/하고$/, "하면서")+"~"+end,
  "여기까지 왔어요",
  "확인해 주세요.|오후 일곱 시 십삼 분에 도착해요.",
  "메일을 보냈어요!|이제 기다려 볼까요?",
  "이름은 다음과 같아요: 사과, 배, 귤.",
  "아직 시간이 남았어요||먼저 가세요.",
  "기차가 도착했어요.|문이 열립니다.",
  "책을 펴고 읽어요.",
  "내일 다섯 시에 만나요.",
  ...["가고","먹으며","많지만","가니까","덥거나","와서","있는데","보면","오면서"].map(word=>start.replace(/준비하고$/,word)+"~"+end),
];
it.each(examples)("checks every cut in %s", marks => {
  const input = marks.replaceAll("||","\n- ").replace(/[|~]/g," ");
  const parts = phrases(input);
  expect(parts.map(p=>p.text).join(" ")).toBe(marks.replace(/\|+|~/g," "));
  expect(parts.map(p=>p.pause)).toEqual([...marks.matchAll(/\|+|~/g)].map<number>(([m])=>m==="||"?600:m==="~"?180:400).concat(0));
});
it("reads clocks, estimates, ranges and short units",()=>{
  expect(spoken("05:00, ~30 sec, 10-15 min, 1 sec", "en")).toBe("five o'clock, about thirty seconds, ten to fifteen minutes, one second");
  expect(spoken("~30 min, 10–15 sec","ko")).toBe("약 삼십 분, 십에서 십오 초");
});
const replies = [
  "I’ll call @Rin.", "“Check” — done!", "Use a_b and x–y.", "[OK] | #22", "Try D:\\dir\\note.pdf.",
  "Read [the page](https://example.org).", "**Good** news!", "Price: $1,240.", "See #3 & #4.", "Use ‘Save’.",
  "Ready? → Go!", "One / two", "Hi 🎉 from Sam", "5 min + 3 sec", "Please read \u0060foo_bar\u0060.",
  "A © B", "Go <here>.", "Try ~30 items", "It’s 05:00.", "## More news",
  "업무 PC에 33GB 있어요.", "@민수 안녕!", "문서 #3", "“시작” 버튼", "가방 — 지갑",
  "파일 [다운로드](http://a.b)", "폰 | PC", "가격은 ₩20", "오후 7시 13분", "파일_이름 확인",
  "화살표 → 이동", "C:\\temp\\note.txt 확인", "안녕❤️", "버전 1.2.3", "10–15 min 걸려요",
  "방금 ‘완료’ 했어요", "A/B 선택", "PC에서 #25 확인", "다음은 **과일**", "새 소식!\n- 새 기능",
];
const root = process.env.READING_TEST_DIR;
it.skipIf(!root)("checks every model sign in forty replies against the pinned index",()=>{
  const index = JSON.parse(readFileSync(join(voiceFolder(root!),"onnx/unicode_indexer.json"),"utf8"));
  for (const reply of replies) {
    const parts = phrases(reply);
    expect(parts.length).toBeGreaterThan(0);
    for (const p of parts) {
      const text = modelText(p.text,p.lang,index);
      expect(text.slice(4,-5).trim()).not.toBe("");
      for (const c of text) expect(index[c.codePointAt(0)!],c).toBeGreaterThanOrEqual(0);
    }
  }
});
it("keeps wrapped lines together and separates paragraphs and list items",()=>{
  expect(phrases("The gate opens\nat 16:45.\n\nNext steps\n- Pack\n- Leave").map(p=>[p.text,p.pause])).toEqual([
    ["The gate opens at sixteen forty five.",600],["Next steps",600],["Pack",600],["Leave",0],
  ]);
  expect(phrases("## Update\n- Ready\n- Done").map(p=>p.text)).toEqual(["Update","Ready","Done"]);
});
it("does not add stops before images or code",()=>{
  expect(phrases("See ![the label](file.png) here").map(p=>p.text)).toEqual(["See (image: the label) here"]);
  expect(phrases("Try this\n\u0060\u0060\u0060ts\nconst a = 1\n\u0060\u0060\u0060").map(p=>p.text)).toEqual(["Try this (a TypeScript code block)"]);
});
it.each(["word ".repeat(120).trim(), "x".repeat(700), "가나 ".repeat(150).trim()])("reads a line with no place to pause instead of refusing the reply", (line) => {
  const parts = phrases(line);
  expect(parts.every(p => p.text.length <= 300)).toBe(true);
  expect(parts.map(p => p.text).join("").replace(/\s/g, "")).toBe(line.replace(/\s/g, ""));
  expect(parts.slice(0, -1).every(p => p.pause === 0)).toBe(true);
});
