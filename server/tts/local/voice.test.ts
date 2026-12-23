import { afterAll, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTempDirs } from "../../testing/cleanup.ts";
import { obtain, voiceFolder } from "./files.ts";
import { phrases, spoken } from "./text.ts";
import { encoder, byteLength } from "./mp3.ts";

const tagLength = (mp3: Buffer) => mp3.toString("latin1", 0, 3) === "ID3" ? 10 + (mp3[6] << 21 | mp3[7] << 14 | mp3[8] << 7 | mp3[9]) : 0;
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
    bytes += tagLength(padded);
    for (let pos=tagLength(padded);pos<padded.length;frames++){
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
it("pads a short multi-phrase opening past Chromium's 32 KB probe block while keeping opening frames at 64 kbps", async () => {
  const { readingEncoder } = await import("./mp3.ts");
  // ~3.5 s opening phrase (~28 KB raw 64 kbps) followed by more phrases.
  const lengths = [Math.round(44100 * 3.5), Math.round(44100 * 4.5), Math.round(44100 * 4.5)];
  const mp3 = readingEncoder(lengths);
  const first = mp3(new Float32Array(lengths[0]));
  expect(first.bytes.length).toBeGreaterThanOrEqual(32_768);
  // First 56 frames (~2 s) stay at 64 kbps so browsers estimate duration accurately.
  const start = tagLength(first.bytes);
  for (let i = 0; i < 56; i++) {
    expect(first.bytes.readUInt16BE(start + i * 288)).toBe(0xfffb);
    expect(first.bytes[start + i * 288 + 2] >> 4).toBe(5);
  }
  let totalBytes = first.bytes.length;
  for (let i = 1; i < lengths.length; i++) {
    const part = mp3(new Float32Array(lengths[i]));
    expect(part.total).toBe(first.total);
    totalBytes += part.bytes.length;
  }
  expect(totalBytes).toBe(first.total);
});
it("starts a reply whose opening sentence is about 2 s from the first phrase alone", async () => {
  const { readingEncoder } = await import("./mp3.ts");
  for (const opening of [2, 2.2, 2.45]) {
    const lengths = [Math.round(44100 * opening), 44100 * 4, 44100 * 4];
    const first = readingEncoder(lengths)(new Float32Array(lengths[0]));
    expect(first.bytes.length).toBeGreaterThanOrEqual(32_768);
  }
});
it("starts a reply whose opening sentence is under 2 s from the first phrase alone", async () => {
  const { readingEncoder } = await import("./mp3.ts");
  for (const opening of [0.8, 1.2, 1.6, 1.9]) {
    const lengths = [Math.round(44100 * opening), 44100 * 4, 44100 * 4];
    const first = readingEncoder(lengths)(new Float32Array(lengths[0]));
    expect(first.bytes.length).toBeGreaterThanOrEqual(32_768);
    expect(first.bytes.length - tagLength(first.bytes)).toBeGreaterThanOrEqual(55 * 288);
    expect(first.available).toBe((first.bytes.length - tagLength(first.bytes)) / 8);
  }
});
it("caps the added opening pause at 1.2 s and leaves longer, single or later phrases unchanged", async () => {
  const { readingEncoder } = await import("./mp3.ts");
  const audioMs = (bytes: Buffer) => (bytes.length - tagLength(bytes)) / 8;
  const rawMs = (samples: number) => encoder().push(new Float32Array(samples)).length / 8;
  for (const opening of [0.4, 0.8, 1.2, 1.6, 1.9]) {
    const n = Math.round(44100 * opening);
    const first = readingEncoder([n, 44100 * 4, 44100 * 4])(new Float32Array(n));
    const added = (audioMs(first.bytes) - rawMs(n)) / 1000;
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThanOrEqual(1.2);
  }
  for (const opening of [2.5, 3]) {
    const n = Math.round(44100 * opening);
    const first = readingEncoder([n, 44100 * 4, 44100 * 4])(new Float32Array(n));
    expect(audioMs(first.bytes)).toBe(rawMs(n));
  }
  const single = readingEncoder([Math.round(44100 * 0.8)])(new Float32Array(Math.round(44100 * 0.8)));
  expect(audioMs(single.bytes)).toBe(byteLength([Math.round(44100 * 0.8)]) / 8);
  const later = [44100 * 3, Math.round(44100 * 0.8), 44100 * 3];
  const mp3 = readingEncoder(later);
  const parts = later.map((n) => mp3(new Float32Array(n)));
  expect(parts.reduce((n, p) => n + p.bytes.length, 0) - tagLength(parts[0].bytes)).toBe(byteLength(later));
});
it("lands a seek on the clicked time and lasts as long as the voice after a short opening", async () => {
  const { readingEncoder } = await import("./mp3.ts");
  for (const opening of [0.8, 1.2, 2.6, 3, 3.5, 4]) {
    const lengths = [Math.round(44100 * opening), Math.round(44100 * 4.5), Math.round(44100 * 4.5)];
    const mp3 = readingEncoder(lengths);
    const chunks = lengths.map((n) => mp3(new Float32Array(n)));
    const stream = Buffer.concat(chunks.map((c) => c.bytes));
    // FFmpeg's fast MP3 seek: byte = time × first-frame bitrate after the leading tag.
    const start = tagLength(stream);
    const frames: number[] = [];
    for (let pos = start; pos < stream.length; pos += [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320][stream[pos+2]>>4] * 4.5) frames.push(pos);
    const length = (stream.length - start) / 8000;
    expect(stream.length).toBe(chunks[0].total);
    expect(chunks.at(-1)!.available / 1000).toBeCloseTo(frames.length * 0.036, 3);
    expect(length).toBeGreaterThanOrEqual(frames.length * 0.036 - 0.1);
    if (opening < 2) expect(frames.length * 0.036).toBeGreaterThan(opening + 9 + 0.5);
    for (let time = 0; time < length; time += 0.25) {
      const frame = frames.findIndex((pos) => pos >= start + time * 8000);
      expect(Math.abs((frame < 0 ? frames.length : frame) * 0.036 - time)).toBeLessThan(0.1);
    }
  }
});
