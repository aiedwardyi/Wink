// Duration-balanced vitest shards: `--shard` splits by path hash, which left one shard at 3x another.
// node scripts/vitest-shards.mjs <k> <n> [--ci]  prints shard k of n, one argument per line
// node scripts/vitest-shards.mjs --update <json>... rewrites the timings from CI's vitest JSON reports
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const timingsUrl = new URL("./vitest-timings.json", import.meta.url);

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / (values.length || 1);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length ? (sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2) : 1;
};

export function packShards(files, timings, count) {
  // The median of most-tiny files is the cheapest file, so untimed ones all tied at ~0.7 s and one more file reshuffled which shard got the slow ones.
  const fallback = mean(Object.values(timings));
  const cost = (file) => timings[file] ?? fallback;
  const shards = Array.from({ length: count }, () => ({ seconds: 0, files: [] }));
  const order = [...files].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1));
  for (const file of order) {
    const shard = shards.reduce((low, next) => (next.seconds < low.seconds ? next : low));
    shard.seconds += cost(file);
    shard.files.push(file);
  }
  if (shards.some((shard) => !shard.files.length)) throw new Error("vitest-shards: an empty shard would run the whole suite");
  return shards;
}

export function ciShards(files, timings, count) {
  const parallel = [];
  const serial = [];
  for (const file of files) {
    if (/^(src|shared|site|scripts)\//.test(file) && file !== "src/components/MacTerminalInstall.test.ts") parallel.push(file);
    else serial.push(file);
    if (timings[file] > 270) throw new Error(`${file} takes ${timings[file]}s (budget 270s). Split the suite or batch fixture setup, then refresh vitest-timings.json.`);
  }
  const shards = [
    ...packShards(serial, timings, count - 3).map(shard => ({ ...shard, workers: 1 })),
    ...packShards(parallel, timings, 3).map(shard => ({ ...shard, workers: 2 })),
  ];
  for (const [i, shard] of shards.entries()) {
    const seconds = Math.ceil(shard.seconds / shard.workers);
    if (seconds > 360) throw new Error(`Vitest shard ${i + 1} projects ${seconds}s (budget 360s). Refresh vitest-timings.json, cut fixture work or rebalance the CI matrix.`);
  }
  return shards;
}

// vitest treats each CLI path as a substring filter, so one path inside another would run that file twice.
export function overlappingPaths(files) {
  const lower = files.map((file) => file.toLowerCase());
  return lower.flatMap((a) => lower.filter((b) => a !== b && b.includes(a)).map((b) => `${a} in ${b}`));
}

export function timingsFromReports(reports) {
  const results = reports.flatMap((report) => report.testResults);
  const names = results.map((result) => result.name.replaceAll("\\", "/"));
  let prefix = path.posix.dirname(names[0]);
  while (!names.every((name) => name.startsWith(`${prefix}/`))) prefix = path.posix.dirname(prefix);
  // per-file setup and collection sit outside each file's own span; spread it evenly
  const wall = reports.reduce((sum, report) => sum + (Math.max(...report.testResults.map((result) => result.endTime)) - report.startTime) * (report.workers ?? 1), 0);
  const spans = results.reduce((sum, result) => sum + result.endTime - result.startTime, 0);
  const overhead = (wall - spans) / results.length;
  const spansOf = {};
  results.forEach((result, i) => {
    (spansOf[names[i].slice(prefix.length + 1)] ??= []).push(result.endTime - result.startTime + overhead);
  });
  // A disk-heavy file swings by half between runners, so reports from several runs give its median, not one draw.
  return Object.fromEntries(Object.entries(spansOf).sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, values]) => [file, Math.round(median(values) / 100) / 10]));
}

function vitestFiles(root) {
  const out = execFileSync(process.execPath, ["--require=./scripts/node-test-windows.cjs", path.join(root, "node_modules/vitest/vitest.mjs"), "list", "--filesOnly", "--json"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  return JSON.parse(out).map(({ file }) => path.relative(root, file).replaceAll("\\", "/"));
}

function main([first, ...rest]) {
  if (first === "--update") {
    const reports = rest.map((file) => ({ ...JSON.parse(readFileSync(file, "utf8")), workers: Number(file.match(/-(\d+)workers\.json$/)?.[1] ?? 1) }));
    const root = fileURLToPath(new URL("../", import.meta.url));
    // reports from PR runs also time files that only their branch has
    const timings = Object.entries(timingsFromReports(reports)).filter(([file]) => existsSync(path.join(root, file)));
    writeFileSync(timingsUrl, `${JSON.stringify(Object.fromEntries(timings), null, 2)}\n`);
    return;
  }
  const [index, count] = [Number(first), Number(rest[0])];
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count) {
    throw new Error("usage: vitest-shards.mjs <k> <n> | --update <vitest-json>...");
  }
  const files = vitestFiles(fileURLToPath(new URL("../", import.meta.url)));
  const overlaps = overlappingPaths(files);
  if (overlaps.length) throw new Error(`vitest-shards: overlapping test paths: ${overlaps.join(", ")}`);
  const timings = JSON.parse(readFileSync(timingsUrl, "utf8"));
  const untimed = files.filter((file) => !(file in timings)).length;
  // An untimed file is packed at the mean, so stale timings let one shard run long and set the run's wall time.
  if (index === 1 && untimed > files.length / 10) console.error(`::warning::${untimed} of ${files.length} test files have no shard timing; refresh with node scripts/vitest-shards.mjs --update <the vitest-N.json artifacts of a few green runs>`);
  if (rest[1] === "--ci") {
    const { files: selected, workers } = ciShards(files, timings, count)[index - 1];
    if (workers > 1) console.log(`--fileParallelism\n--maxWorkers=${workers}`);
    console.log(`--outputFile.json=vitest-${index}-${workers}workers.json`);
    console.log(selected.join("\n"));
  } else console.log(packShards(files, timings, count)[index - 1].files.join("\n"));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2));
}
