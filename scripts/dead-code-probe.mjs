import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Plants the five review probes in a scratch git archive and asserts the
// dead-code check reports every one. Exit 0 when all five are reported.
// Usage: node scripts/dead-code-probe.mjs [--ref <rev>] (default HEAD)
const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const ref = args[args.indexOf("--ref") + 1] ?? "HEAD";

const probes = [
  { file: "relay/src/room-codes.ts", append: "\nexport const gateUnusedRelay = true;\n", want: "gateUnusedRelay" },
  { file: "site/signin/gate-unused.mjs", write: "export const gateUnused = true;\n", want: "gate-unused.mjs" },
  { file: "server/auto-review.ts", append: "\nexport const gateUnusedAutoReview = true;\n", want: "gateUnusedAutoReview" },
  { file: "src/lib/mascot.ts", append: "\nexport type GateUnusedMascot = string;\n", want: "GateUnusedMascot" },
  { file: "scripts/gate-unused-helper.mjs", write: "export const gateUnusedHelper = true;\n", want: "gate-unused-helper.mjs" },
];

const scratchBase = process.env.ORBIT_SCRATCH ?? tmpdir();
const scratch = join(scratchBase, `wink-dead-code-probe-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
const run = (command, options) => execFileSync(command, { cwd: root, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], shell: true, ...options });

try {
  run(`git archive --format=tar -o ${JSON.stringify(join(scratch, "head.tar"))} ${ref}`);
  run(`tar -xf ${JSON.stringify(join(scratch, "head.tar"))} -C ${JSON.stringify(scratch)}`, { shell: true });
  for (const probe of probes) {
    const path = join(scratch, probe.file);
    if (probe.append) appendFileSync(path, probe.append);
    else writeFileSync(path, probe.write);
  }
  const { symlinkSync } = await import("node:fs");
  symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"), "junction");
  let output = "";
  let exit = 0;
  try {
    output = execFileSync(`node ${JSON.stringify(join(root, "node_modules", "knip", "bin", "knip.js"))} --no-progress`, {
      cwd: scratch, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], shell: true,
    });
  } catch (error) {
    exit = error.status ?? 1;
    output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
  let ok = exit === 1;
  if (exit !== 1) console.log(`check exited ${exit}:\n${output.trim().split("\n").slice(-5).join("\n")}`);
  for (const probe of probes) {
    const found = output.includes(probe.want);
    console.log(`${found ? "PASS" : "MISS"} ${probe.want} (${probe.file})`);
    if (!found) ok = false;
  }
  console.log(ok ? "probe: all five reported" : "probe: missing findings above");
  process.exitCode = ok ? 0 : 1;
} finally {
  if (process.exitCode === 0 || process.exitCode === undefined) rmSync(scratch, { recursive: true, force: true });
  else console.log(`scratch kept at ${scratch}`);
}
