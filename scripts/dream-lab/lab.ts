// The dream lab in one command. Copies every bot's notes, builds an owner-question bank per bot, proves the gate, then runs
// dreaming variants x bots in parallel on copies and writes one row per (variant, bot) plus a leaderboard.
//
//   node --experimental-strip-types scripts/dream-lab/lab.ts all [--fresh] [--round <name>] [--variants a,b] [--bots a,b] [--jobs n]
//
// Steps one by one: snapshot | bank | before | prove | round <name> | rescore <round> | fragile <round> | readers <round> [--reader sonnet|opus]
//   | fullreader <round> --variants a,b [--reader sonnet|opus]
//   | board [round] | perbot <round> <variant> | leaks | selftest
// Data stays in $ORBIT_SCRATCH/lab (LAB_DIR overrides). The live ~/.orbit is only read: bots.json, the notes, messages.db (mode=ro).
//
// On real notes (only the test bots in live.ts; data in $ORBIT_SCRATCH/lab-live):
//   live --bots <id,id> [--dry] [--root <dir>] [--backups <dir>]   one night of ROUNDS.final; backup, then a write only if every check passes
//   undo --bots <id> --night <stamp> [--root <dir>] [--backups <dir>]
// --root (or DREAM_LIVE_ROOT) is the folder holding workspaces/<id>, ~/.orbit by default; point it at a copy to try it.
import { mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const realHome = process.env.LAB_REAL_HOME ?? homedir();
const onNotes = ["live", "undo"].includes(process.argv[2] ?? "");
const lab = resolve(process.env.LAB_DIR ?? join(process.env.ORBIT_SCRATCH ?? join(tmpdir(), "wink-DREAM-LAB"), onNotes ? "lab-live" : "lab"));
// every server module this process loads sees the lab's data dir and home, never the live ones
Object.assign(process.env, {
  LAB_DIR: lab,
  LAB_ORBIT: process.env.LAB_ORBIT ?? join(realHome, ".orbit"),
  LAB_REAL_HOME: realHome,
  LAB_REAL_USERPROFILE: process.env.LAB_REAL_USERPROFILE ?? process.env.USERPROFILE ?? realHome,
  OMB_DATA_DIR: join(lab, "data"),
  HOME: join(lab, "home"),
  USERPROFILE: join(lab, "home"),
});
for (const dir of ["data/workspaces", "home", "tmp"]) mkdirSync(join(lab, dir), { recursive: true });

const args = process.argv.slice(2);
const step = args[0] ?? "board";
const flag = (name: string) => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args[at + 1];
};
const list = (name: string) => flag(name)?.split(",").map((each) => each.trim()).filter(Boolean);
const bots = list("bots");
const variants = list("variants");
const jobs = Number(flag("jobs")) || undefined;
const root = resolve(flag("root") ?? process.env.DREAM_LIVE_ROOT ?? process.env.LAB_ORBIT!);
const day = new Date();
const pad = (n: number) => String(n).padStart(2, "0");
const backups = resolve(flag("backups") ?? process.env.DREAM_LIVE_BACKUPS ?? join(process.env.LAB_REAL_USERPROFILE!, "Desktop", "Orbit-extras", "Orbit-cards", `day-${pad(day.getMonth() + 1)}${pad(day.getDate())}`, "dream-live"));
const stamp = `${day.getFullYear()}${pad(day.getMonth() + 1)}${pad(day.getDate())}-${pad(day.getHours())}${pad(day.getMinutes())}`;

const run = await import("./run.ts");
const { ROUNDS } = await import("./variants.ts");
const show = (value: unknown) => console.log(typeof value === "string" ? value : JSON.stringify(value, null, 1));
const started = Date.now();

if (step === "snapshot") show(run.snapshot().length);
else if (step === "bank") show(await run.bank(bots));
else if (step === "before") show(await run.before(bots));
else if (step === "prove") show(await run.prove(bots));
else if (step === "round") show(await run.round(args[1]!, variants ?? ROUNDS[args[1]!], bots, jobs));
else if (step === "rescore") show(await run.rescore(args[1]!, jobs));
else if (step === "fragile") show(await run.settleFragile(args[1]!));
else if (step === "readers") show(await run.readerCheck(args[1]!, (flag("reader") ?? "sonnet") as "haiku" | "sonnet" | "opus"));
else if (step === "fullreader") show(await run.fullReader(args[1]!, variants ?? [], (flag("reader") ?? "sonnet") as "haiku" | "sonnet" | "opus", jobs));
else if (step === "note4") show(await run.note4Check(args[1]!, variants ?? ROUNDS[args[1]!] ?? [], jobs));
else if (step === "control12") show(await run.controlConfirm(args[1]!, args.includes("--again")));
else if (step === "pointer-probe") show(await run.pointerProbe());
else if (step === "growth") show(run.growth());
else if (step === "pinned") show(run.pinned());
else if (step === "board") show(run.leaderboard(args[1] && !args[1].startsWith("--") ? args[1] : undefined));
else if (step === "perbot") show(run.perBot(args[1]!, args[2]!));
else if (step === "leaks") show(run.leaks());
else if (step === "selftest") show(run.selftest());
else if (step === "live") show(await run.live(bots ?? [], { root, backups, stamp, dry: args.includes("--dry") }));
else if (step === "undo") {
  const { findNight, liveBots, undo } = await import("./live.ts");
  show(liveBots(bots ?? []).map((bot) => ({ bot, ...undo({ root, bot, dir: findNight(backups, bot, flag("night")!) }) })));
}
else if (step === "all") {
  if (args.includes("--fresh") || !run.hasSnapshot()) run.snapshot();
  show(await run.bank(bots));
  show(await run.before(bots));
  show((await run.prove(bots)).map((each) => ({ bot: each.bot, controlsOk: each.controlsOk })));
  const name = flag("round") ?? `rerun-${new Date().toISOString().slice(0, 10)}`;
  show(await run.round(name, variants ?? ROUNDS.final ?? ROUNDS.r1, bots, jobs));
  // every lost answer asked again with Sonnet, nearer the bots' own model: the board's "stronger reader" columns
  show(await run.readerCheck(name, "sonnet"));
  // NOTE-4: archives hidden, buckets, standing-rule answers must come back HIGH (a miss asked 12 more times)
  show(await run.note4Check(name, variants ?? ROUNDS.final ?? ROUNDS.r1, jobs));
  show(await run.controlConfirm(name));
} else {
  console.error(`unknown step ${step}`);
  process.exitCode = 2;
}
console.log(`\n${step}: ${Math.round((Date.now() - started) / 1000)} s, ${JSON.stringify(run.stats().spent)}`);
