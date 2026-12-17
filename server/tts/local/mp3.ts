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
  const output = Buffer.alloc(block.length + extra);
  let pos = 0;
  for (let i = 0; i < block.length; i += 288) {
    const left = (block.length-i)/288;
    const units = extra/288;
    const add = units > 2*left && units >= 4 ? 4 : units > left ? 2 : units >= 1 ? 1 : 0;
    if (block[i+2] !== 0x58 || block[i+4] || block[i+5] & 128) throw Error("Invalid reading frame");
    block.copy(output,pos,i,i+288);
    if (add) output[pos+2] = ({1:0x98,2:0xb8,4:0xe8} as const)[add];
    pos += 288*(1+add);
    extra -= 288*add;
  }
  if (extra) throw Error("Invalid reading size");
  return output;
}

export function readingEncoder(lengths: number[]) {
  const mp3 = encoder();
  let total = 0, sent = 0, available = 0, spare = 0, i = 0;
  return (pcm: Float32Array) => {
    // Announce the measured opening and reserve all unrendered samples.
    if (!i) total = byteLength([pcm.length,...lengths.slice(1)]);
    else spare += frames(lengths[i])-frames(pcm.length);
    const done = ++i === lengths.length;
    let block: Buffer = mp3.push(pcm);
    if (done) {
      // Even an unusually quiet last word needs enough frames for the remaining bytes.
      const missing = Math.ceil((total-sent)/1152) - block.length/288;
      if (missing > 0) block = Buffer.concat([block,mp3.push(new Float32Array(Math.ceil(missing*1587.6)))]);
      block = Buffer.concat([block,mp3.finish()]);
    }
    available += block.length / 8;
    const padding = done ? total-sent-block.length : Math.min(Math.floor(spare/1152)*288,2*block.length);
    const bytes = packFrames(block,padding);
    spare -= padding*4;
    sent += bytes.length;
    return { total, bytes, available, done };
  };
}
