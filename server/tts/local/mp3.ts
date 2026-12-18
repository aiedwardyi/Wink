import { Mp3Encoder } from "@breezystack/lamejs";

// MPEG-1 mono at 32 kHz and 64 kbps gives exactly 288 bytes per frame.
// One extra frame covers the encoder delay. Flush only at the end of the message.
const frames = (samples: number) => Math.floor(samples * 320 / 441);
export function byteLength(lengths: number[]) {
  return 288 * (1 + Math.ceil(lengths.reduce((n, l) => n + frames(l), 0) / 1152));
}

export function encoder() {
  const mp3 = new Mp3Encoder(1, 32000, 64);
  return {
    push(wave: Float32Array) {
      const pcm = new Int16Array(frames(wave.length));
      for (let i = 0; i < pcm.length; i++) {
        const x = i * 441 / 320;
        const j = Math.floor(x);
        const sample = wave[j] + (wave[j + 1] - wave[j]) * (x - j);
        pcm[i] = Math.max(-32768, Math.min(32767, Math.round(32768 * sample)));
      }
      return Buffer.from(mp3.encodeBuffer(pcm));
    },
    finish: () => Buffer.from(mp3.flush()),
  };
}

// The range includes all samples still to be rendered. Spend unused bytes on
// MPEG ancillary data, so even a long reading needs no extra silent frames.
// The encoder disables the bit reservoir, making each frame independent.
function packFrames(block: Buffer, extra: number) {
  if (!extra) return block;
  const count = block.length / 288;
  const adds = new Uint8Array(count);
  let rest = extra;
  for (let i = 0; i < count && rest > 0; i++) {
    const left = count - i;
    const units = rest / 288;
    const add = units > 2 * left && units >= 4 ? 4 : units > left ? 2 : units >= 1 ? 1 : 0;
    adds[i] = add;
    rest -= 288 * add;
  }
  if (rest) throw Error("Invalid reading size");
  const output = Buffer.alloc(block.length + extra);
  let pos = 0;
  for (let i = 0; i < count; i++) {
    const src = i * 288;
    if (block[src + 2] !== 0x58 || block[src + 4] || block[src + 5] & 128) throw Error("Invalid reading frame");
    block.copy(output, pos, src, src + 288);
    const add = adds[i];
    if (add) output[pos + 2] = add === 4 ? 0xe8 : add === 2 ? 0xb8 : 0x98;
    pos += 288 * (1 + add);
  }
  return output;
}

// Chromium waits for 32 KB and 55 frames (~1.98 s) before opening a raw MP3 stream.
const PROBE_BYTES = 33_120;
const START_FRAMES = 57;
const MAX_PAUSE_FRAMES = 33;
const MAX_AUDIO_BYTES = 8_000_000;

function emptyTag(size: number) {
  const tag = Buffer.alloc(size);
  tag.write("ID3\x03", "latin1");
  for (let i = 0; i < 4; i++) tag[9 - i] = (size - 10) >> (7 * i) & 127;
  return tag;
}

export function readingEncoder(lengths: number[]) {
  const mp3 = encoder();
  let total = 0, sent = 0, available = 0, spare = 0, i = 0;
  return (pcm: Float32Array) => {
    const index = i++;
    const first = index === 0;
    const done = i === lengths.length;
    let block: Buffer = mp3.push(pcm);
    let tag = 0;
    // Announce the measured opening and reserve all unrendered samples.
    if (first) {
      let pause = 0;
      const base = byteLength([pcm.length, ...lengths.slice(1)]);
      if (!done && block.length < START_FRAMES * 288) {
        const room = Math.max(0, Math.floor((MAX_AUDIO_BYTES - base) / 288));
        const extra = Math.min(START_FRAMES - block.length / 288, MAX_PAUSE_FRAMES, room);
        if (extra > 0) {
          pause = Math.ceil(extra * 1587.6);
          block = Buffer.concat([block, mp3.push(new Float32Array(pause))]);
        }
      }
      total = pause ? byteLength([pcm.length, pause, ...lengths.slice(1)]) : base;
      if (!done && block.length < PROBE_BYTES) {
        tag = Math.min(PROBE_BYTES - block.length, MAX_AUDIO_BYTES - total);
        if (tag < 10) tag = 0;
        total += tag;
      }
    } else spare += frames(lengths[index]) - frames(pcm.length);
    if (done) {
      // Even an unusually quiet last word needs enough frames for the remaining bytes.
      const missing = Math.ceil((total - sent) / 1152) - block.length / 288;
      if (missing > 0) block = Buffer.concat([block, mp3.push(new Float32Array(Math.ceil(missing * 1587.6)))]);
      block = Buffer.concat([block, mp3.finish()]);
    }
    available += block.length / 8;
    const padding = done ? total - sent - block.length : first ? 0 : Math.min(Math.floor(spare / 1152) * 288, 2 * block.length);
    let bytes = packFrames(block, padding);
    if (tag) bytes = Buffer.concat([emptyTag(tag), bytes]);
    if (!first) spare -= padding * 4;
    sent += bytes.length;
    return { total, bytes, available, done };
  };
}
