import { afterAll, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTempDirs } from "../../testing/cleanup.ts";
import { obtain, voiceFolder } from "./files.ts";
import { phrases, spoken } from "./text.ts";
import { encoder, byteLength } from "./mp3.ts";

const dirs = createTempDirs();
afterAll(dirs.remove);
const root = voiceFolder(dirs.make(join(tmpdir(), "voice-files-")));
const file = "F1.json";
const sha = createHash("sha256").update("abc").digest("hex");
it("resumes a partial file once across windows and checks its hash", async () => {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, file + ".part"), "a");
  let calls = 0;
  const get = async (_url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("Range")).toBe("bytes=1-");
    calls++;
    return new Response("bc", {status:206, headers:{"content-range":"bytes 1-2/3"}});
  };
  const start = () => obtain(root, file, sha, 3, () => {}, get);
  await Promise.all([start(),start()]);
  expect(calls).toBe(1);
  expect(readFileSync(join(root,file),"utf8")).toBe("abc");
});
it("rejects corrupt data, survives offline and retries", async () => {
  writeFileSync(join(root,file),"short");
  const run = (body:string) => obtain(root,file,sha,3,()=>{},async () => new Response(body));
  await expect(run("bad")).rejects.toThrow();
  expect(existsSync(join(root,file))).toBe(false);
  await expect(obtain(root,file,sha,3,()=>{},async()=>{throw Error("offline")})).rejects.toThrow();
  await run("abc");
});
it("speaks English amounts, clock, version and dates", () => {
  expect(spoken("At 7:13 PM and 16:45, $1,240, 33 GB, 9%, 1.0.344.", "en")).toBe("At seven thirteen P M and sixteen forty five, one thousand two hundred forty dollars, thirty three gigabytes, nine percent, one point zero point three four four.");
  expect(spoken("2026-12-17", "en")).toBe("December seventeenth twenty twenty six");
});
it("speaks Korean counters, dates and amounts", () => {
  expect(spoken("오후 7시 13분, 22기가, 9%, $1,240, 33 GB, 1.0.344.", "ko")).toBe("오후 일곱 시 십삼 분, 이십이 기가, 구 퍼센트, 천이백사십 달러, 삼십삼 기가바이트, 일 점 영 점 삼 사 사.");
  expect(spoken("2026-12-17 16:45", "ko")).toBe("이천이십육 년 십이 월 십칠 일 오후 네 시 사십오 분");
});
it("keeps sentence languages separate after digits and markdown", () => {
  expect(phrases("**Hi**. 좋아요! Version 1.0.344. 내일.").map(x=>x.lang).filter((lang,i,all)=>lang!==all[i-1])).toEqual(["en","ko","en","ko"]);
  expect(phrases("🎵")).toEqual([]);
});
it("predicts byte ranges across multiple MP3 chunks", () => {
  const mp3 = encoder();
  const lengths = [45392, 95536, 11111];
  const bytes = lengths.reduce((n,l)=>n+mp3.push(new Float32Array(l)).length,0)+mp3.finish().length;
  expect(bytes).toBe(byteLength(lengths));
  expect(bytes).toBeLessThan(35000);
});

it("trusts the installed size after verifying the download", async () => {
  writeFileSync(join(root,file),"xyz");
  await obtain(root,file,sha,3,()=>{},async()=>{ throw Error("already installed"); });
});
it("keeps the clock, currency and units intact across phrase breaks", () => {
  const words = (s: string) => phrases(s).map(p=>p.text).join("|");
  expect(words("We leave at 7:13 PM.")).toContain("seven thirteen P M");
  expect(words("The total is $1,240.")).toContain("one thousand two hundred forty dollars");
  expect(words("오후 7시 13분에 출발해요.")).toContain("오후 일곱 시 십삼 분");
  expect(words("할인율은 9%입니다.")).toContain("구 퍼센트");
});
it("preserves the sample spacing of both syllables even with no spare silence", async () => {
  const { prepareAudio } = await import("./audio.ts");
  const wave = new Float32Array(44100*4);
  wave.fill(-0.1, 1500,4000);
  wave.fill(0.1, 7000,wave.length-1000);
  const audio = prepareAudio(wave);
  expect(audio.findLastIndex(x=>x>0)-audio.findIndex(x=>x<0)).toBe(wave.length-2501);
});
it.each([0.4,0.9,1.5,3])("avoids gaps at %sx work for short and long replies",async rate=>{
  const { startupBuffer, pace } = await import("./audio.ts");
  for (const lengths of [[1500],[1300,4100],Array.from({length:36},(_,i)=>[3300,2400,5100][i%3])]) {
    const measure = pace();
    let now = 0, available = 0, release = Infinity;
    for (const [i,length] of lengths.entries()) {
      const work = rate * length;
      now += work;
      expect(now).toBeLessThanOrEqual(release+available);
      available += length;
      if (now < release) {
        release = now + startupBuffer(lengths.slice(i+1),available,measure(length,work));
      }
    }
    expect(release).toBeLessThanOrEqual(now);
    if (lengths.length===1 || (rate===0.4 && lengths.length>2)) expect(release).toBe(lengths[0]*rate);
  }
});
it("keeps two minutes of speech intact within the announced MP3 range",async()=>{
  const { readingEncoder } = await import("./mp3.ts");
  const { prepareAudio } = await import("./audio.ts");
  let frames=0, bytes=0, total=0;
  const lengths = Array(30).fill(44100*4.6);
  const mp3 = readingEncoder(lengths);
  for (let i=0;i<lengths.length;i++) {
    const raw = new Float32Array(lengths[i]);
    raw.fill(0.07,22050,raw.length-22050);
    const pcm = prepareAudio(raw, i === lengths.length-1 ? 0 : 400);
    const part = mp3(pcm);
    total ||= part.total;
    expect(part.total).toBe(total);
    const padded = part.bytes;
    for (let pos=0;pos<padded.length;frames++){
      const rate = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320][padded[pos+2]>>4];
      expect(padded.readUInt16BE(pos)).toBe(0xfffb);
      expect(rate).toBeGreaterThanOrEqual(64);
      pos+=rate*4.5;
      bytes=bytes+rate*4.5;
    }
  }
  expect(bytes).toBe(total);
  const tail = frames*0.036 - (29*4+3.6);
  expect(tail).toBeGreaterThanOrEqual(0);
  expect(tail).toBeLessThan(1.5);
});
it("learns fixed work from different lengths and accounts for a slowdown",async()=>{
  const { pace } = await import("./audio.ts");
  const speed = pace();
  expect(speed(4000,2000)(2000)).toBe(1000);
  expect(speed(1000,800)(4000)).toBeCloseTo(2000);
  expect(speed(1000,2400)(4000)).toBeGreaterThanOrEqual(6000);
});
it("does not trust an earlier fast reading when the first piece is slower than speech",async()=>{
  const { pace } = await import("./audio.ts");
  const speed = pace();
  speed(4000,2000);
  expect(speed(1500,3000)(4000)).toBeGreaterThanOrEqual(8000);
});
