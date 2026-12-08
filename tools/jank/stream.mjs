// A fake busy agent CLI pane: transcript lines above a spinner block Ink redraws ~10 times a second.
const id = process.argv.slice(2).join(" ").match(/\bW\d+\b/)?.[0] ?? "W1";
const hz = Number(process.env.JANK_STREAM_HZ ?? 10);
const perSecond = Number(process.env.JANK_STREAM_LPS ?? 4);
const width = 110;
const spin = ["·", "✢", "✳", "✶", "✻", "✽"];
const verbs = ["Cogitating", "Reticulating", "Pondering", "Forging", "Synthesizing"];
const files = ["server/index.ts", "src/components/ChatView.tsx", "electron/terminal-host.mjs", "src/state/store.tsx", "server/map-pane.ts", "src/components/WorkerRows.tsx"];
const esc = (code) => `\x1b[${code}m`;
const dim = (text) => `${esc("38;5;246")}${text}${esc(0)}`;
let seed = Number(id.slice(1)) * 7919;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(rand() * list.length)];
process.stdout.on("error", () => process.exit(0));
const started = Date.now();
let tokens = 0;
let frame = 0;
let liveLines = 0;
const rule = dim("─".repeat(width));
const live = () => {
  const seconds = Math.floor((Date.now() - started) / 1000);
  return [
    `${esc("38;5;174")}${spin[frame % spin.length]}${esc(0)} ${verbs[Math.floor(seconds / 20) % verbs.length]}… ${dim(`(${seconds}s · ↓ ${(tokens / 1000).toFixed(1)}k tokens · esc to interrupt)`)}`,
    "",
    rule,
    `${esc(1)}❯${esc(0)} `,
    rule,
    dim("  ⏵⏵ bypass permissions on (shift+tab to cycle)"),
  ];
};
const erase = () => (liveLines ? "\x1b[2K\x1b[1A".repeat(liveLines - 1) + "\x1b[2K\x1b[G" : "");
const line = () => {
  const roll = rand();
  if (roll < 0.25) return [`${esc("38;5;114")}●${esc(0)} ${pick(["Read", "Update", "Bash", "Grep"])}(${pick(files)})`];
  if (roll < 0.35) {
    const at = 100 + Math.floor(rand() * 900);
    return Array.from({ length: 12 }, (_, n) => n % 3 === 1
      ? `       ${at + n} ${esc("48;5;22")}+  const next${n} = await load(${n}, { retry: true });${esc(0)}`
      : `       ${at + n}    if (!value) return fallback(${n});`);
  }
  return [`  ⎿  ${pick(["Read", "Found", "Updated", "Ran"])} ${Math.floor(rand() * 400)} ${pick(["lines", "files", "matches"])} in ${pick(files)}`];
};
process.stdout.write(`\x1b[2J\x1b[H${esc("38;5;174")}✻${esc(0)} Welcome to Claude Code ${dim(`(${id})`)}\n\n> Read card ${id} and do it.\n\n`);
let owed = 0;
setInterval(() => {
  frame += 1;
  owed += perSecond / hz;
  let out = erase();
  while (owed >= 1) {
    owed -= 1;
    const lines = line();
    tokens += lines.length * 40;
    out += lines.join("\r\n") + "\r\n";
  }
  const block = live();
  liveLines = block.length;
  process.stdout.write(out + block.join("\r\n"));
}, 1000 / hz);
