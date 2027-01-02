// A short sentence pays the same setup cost as a long one. Use recent timings
// near the requested duration, scaled up if the current reading has slowed.
export function pace() {
  const recent: { length: number; ms: number }[] = [];
  function nearest(length: number) {
    return recent.reduce((best,p) => Math.abs(p.length-length) <= Math.abs(best.length-length) ? p : best);
  }
  return (length: number, ms: number) => {
    const previous = recent.length && nearest(length);
    const slowdown = previous && Math.abs(previous.length-length) < length/10 ?
      Math.max(1,ms/previous.ms) : 1;
    recent.push({ length, ms });
    if (recent.length > 16) recent.shift();
    return (next: number) => {
      const match = nearest(next);
      const estimate = match.ms * next/match.length;
      if (match === recent.at(-1)) return estimate;
      return Math.max(estimate * slowdown, ms >= length ? ms * next/length : 0);
    };
  };
}

// Compare the completion time of every remaining piece with its playback deadline.
export function startupBuffer(remaining: number[], available: number, predict: (ms: number) => number, silence = 0) {
  let wait = 0, work = 0;
  for (const length of remaining) {
    work += predict(length) * 1.1;
    wait = Math.max(wait, work - available);
    available += Math.max(0, length - silence);
  }
  return Math.ceil(wait);
}

export function prepareAudio(wave: Float32Array, pause = 0) {
  const voiced = (x: number) => Math.abs(x) > 0.003;
  const first = Math.max(0, wave.findIndex(voiced) - 1323);
  const last = Math.min(wave.length, wave.findLastIndex(voiced) + 1 + 2205);
  // Leave room for the next opening and spend only silence on the pause.
  const length = Math.min(wave.length, last - first + Math.round(Math.max(0,pause-80)*44.1));
  const out = new Float32Array(length);
  const span = wave.subarray(first,last);
  let energy = 0;
  for (const x of span) energy += x*x;
  const gain = Math.min(6, 0.13 / Math.sqrt(energy / span.length));
  for (let i=0;i<span.length;i++) out[i]=span[i]*gain;
  return out;
}
