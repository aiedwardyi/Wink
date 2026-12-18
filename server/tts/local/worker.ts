import { constants, setPriority } from "node:os";
import { loadVoice } from "./engine.ts";
import { byteLength, readingEncoder } from "./mp3.ts";
import { pace, prepareAudio, startupBuffer } from "./audio.ts";
import type { Phrase } from "./text.ts";

setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
process.on("disconnect", () => process.exit());
const voice = loadVoice(process.argv[2], Number(process.argv[3]));
const measure = pace();
let stage = "loading";
async function* read(parts: Phrase[]) {
  stage = "loading";
  const model = await voice;
  stage = "planning";
  const plan = [];
  for (const part of parts) plan.push(await model.plan(part.text, part.lang));
  const lengths = plan.map(p=>p.samples);
  if (byteLength(lengths) > 8_000_000) throw Error("length");
  const encode = readingEncoder(lengths);
  let samples = 0;
  for (const [i,item] of plan.entries()) {
    stage = "synthesis";
    const start = performance.now();
    const pcm = prepareAudio(await model.render(item),parts[i].pause);
    stage = "encoding";
    const {total, bytes, available, done} = encode(pcm);
    samples += item.samples;
    const predict = measure(item.samples/44.1, performance.now()-start);
    const bufferMs = startupBuffer(lengths.slice(i+1).map(n=>n/44.1),available,predict,
      (samples/44.1-available)/(i+1));
    yield { total, bytes, bufferMs, done, duration: done ? available/1000 : undefined };
  }
}

// Only render the next piece when the listener still wants this reading.
let current: ReturnType<typeof read> | undefined;
process.on("message", async (parts: Phrase[] | "next" | "stop") => {
  if (parts === "stop") { current = undefined; return; }
  try {
    if (parts !== "next") current = read(parts);
    const update = (await current!.next()).value;
    if (update?.done) current = undefined;
    process.send?.(update);
  } catch (error) {
    current = undefined;
    process.send?.({ error: error instanceof Error && error.message === "length" ? "length" : "failed", stage });
  }
});
