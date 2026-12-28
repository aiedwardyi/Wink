import { constants, setPriority } from "node:os";
import { loadConfig } from "../../server/config.ts";
import { ringVoice, RING_MODEL } from "../../server/ring-voice.ts";
import { ringAsk } from "../../shared/ring-ask.ts";

setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
const key = loadConfig().imageGen?.key?.trim();
if (!key) throw Error("Save an OpenAI key in Wink first.");
const start = performance.now();
const pcm = await ringVoice(key, ringAsk("Sign in", "en"), new AbortController().signal);
if (!pcm) throw Error("No matching audio in four seconds. No second request was made.");
const ready = Math.round(performance.now() - start);
const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
const first = samples.findIndex(sample => Math.abs(sample) > 100);
if (first < 0) throw Error("The recording was silent.");
const lead = Math.round(first / 24);
console.log(`${RING_MODEL} · Marin · one sentence. Ready in ${ready} ms. First sound ${lead} ms into playback, ${ready + lead} ms from a cold request.`);
