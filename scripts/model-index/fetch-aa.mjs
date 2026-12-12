// Refreshes AA snapshots from its API or a saved response. Usage: node scripts/model-index/fetch-aa.mjs [--aa-raw file]
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { get, keepFilledRows, percent, readModels, readSnapshot, saveRaw, sortRows, sourceIds, Unverifiable, writeSnapshot } from "./lib.mjs";

export const API_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
export const INDEX_PAGE = "https://artificialanalysis.ai/models";
export const BENCHMARKS = {
  "aa-intelligence-index": { field: "artificial_analysis_intelligence_index", checksPublishedVersion: true },
};
export const MANUAL = [
  { name: "aa-gdpval", why: "AA's LLM API has no GDPval field" },
  { name: "aa-frontiercode", why: "AA's LLM API has no FrontierCode field" },
  { name: "aa-terminal-bench", why: "AA's free LLM API has no Terminal-Bench field" },
];

// Public leaderboard selectors include every effort, even those hidden on first load.
export const CHARTS = {
  "aa-intelligence-index": { slug: "artificial-analysis-intelligence-index", title: "Artificial Analysis Intelligence Index v" },
  "aa-terminal-bench": { slug: "terminalbench-4-1", title: "Terminal-Bench ", tasks: 66, fraction: true },
  "aa-frontiercode": { slug: "frontiercode-2-0", title: "FrontierCode-AA ", tasks: 132, fraction: true },
  "aa-gdpval": { slug: "gdpval-aa", title: "GDPval-AA v", tasks: 220 },
};

const chartUrl = (slug) => `https://artificialanalysis.ai/evaluations/${slug}`;

export function buildChartSnapshot({ html, data, models, previous, retrievedAt }) {
  const { benchmark, version } = previous;
  const { slug, title, tasks, fraction } = CHARTS[benchmark];
  const expected = `${title}${version}${tasks ? " Benchmark" : ""} | Artificial Analysis`;
  if (!html.includes(`<title>${expected}</title>`) || (tasks && !new RegExp(`\\b${tasks} tasks\\b`).test(html))) {
    throw new Unverifiable(`${benchmark}: benchmark version or task count changed`);
  }
  if (!Array.isArray(data) || !data.length) throw new Unverifiable(`${benchmark}: missing chart data`);
  const ids = sourceIds(models, "aa");
  const url = chartUrl(slug);
  const rows = [];
  const unmapped = [];
  const seen = new Set();
  for (const entry of data) {
    if (!entry?.release?.slug || !entry.slug) throw new Unverifiable(`${benchmark}: invalid model record`);
    const model = ids[entry.release.slug];
    const effort = entry.effort?.slug;
    if (!model || !["low", "medium", "high", "xhigh", "max"].includes(effort)) {
      unmapped.push(entry.slug);
      continue;
    }
    if (entry.score === null) continue;
    const key = `${model} ${effort}`;
    if (seen.has(key)) throw new Unverifiable(`${benchmark}: repeated ${key}`);
    seen.add(key);
    if (!Number.isFinite(entry.score) || entry.score < 0 || (fraction && entry.score > 1)) {
      throw new Unverifiable(`${benchmark}: invalid score for ${key}`);
    }
    // AA gives the weighted per-task cost for Intelligence and the whole evaluation cost for individual benchmarks.
    const cost = tasks ? entry.evalCost : entry.costPerTask?.cost;
    if (cost != null && (!Number.isFinite(cost.total) || cost.total <= 0)) throw new Unverifiable(`${benchmark}: invalid cost for ${key}`);
    rows.push({
      model, effort, value: fraction ? percent(entry.score) : entry.score,
      ...(cost && { cost_per_task: cost.total / (tasks ?? 1), cost_benchmark: benchmark, cost_source: url }),
      source_url: url, retrieved_at: retrievedAt, kind: "independent",
    });
  }
  if (!rows.length) throw new Unverifiable(`${benchmark}: no score maps to a Wink model`);
  if (!rows.some((row) => row.cost_per_task)) throw new Unverifiable(`${benchmark}: missing run costs`);
  const snapshot = { ...previous, updated: null, rows: sortRows(rows, models) };
  return { snapshot: keepFilledRows(previous, snapshot, models), unmapped: unmapped.sort() };
}

export async function fetchChart(previous, models) {
  const { benchmark } = previous;
  const { slug } = CHARTS[benchmark];
  const { text: html } = await get(chartUrl(slug));
  saveRaw(benchmark, html, "html");
  const { text, retrievedAt } = await get(`https://artificialanalysis.ai/api/evaluations/${slug}/models`);
  saveRaw(benchmark, text, "json");
  return buildChartSnapshot({ html, data: JSON.parse(text), models, previous, retrievedAt });
}

export function rawFileArg(args) {
  if (args.length === 0) return undefined;
  if (args.length !== 2 || args[0] !== "--aa-raw" || !args[1] || args[1].startsWith("-")) throw new Error("usage: --aa-raw <file>");
  return args[1];
}

export function parseResponse(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Unverifiable("AA response is not JSON");
  }
  if (!Array.isArray(data?.data) || data.data.length === 0) throw new Unverifiable("AA response shape changed");
  for (const row of data.data) {
    if (typeof row.id !== "string" || typeof row.slug !== "string" || typeof row.name !== "string" || !row.evaluations || typeof row.evaluations !== "object") {
      throw new Unverifiable("AA model shape changed");
    }
  }
  return data.data;
}

function places(value) {
  const [digits, exponent = "0"] = String(value).split("e");
  return Math.max(0, (digits.split(".")[1]?.length ?? 0) - Number(exponent));
}

/** The API's index field has no version, so the public page names the one it serves. */
export function publishedIndexVersion(html) {
  const versions = new Set([...html.matchAll(/Intelligence Index v(\d+(?:\.\d+)+)/g)].map((m) => m[1]));
  if (versions.size !== 1) throw new Unverifiable("AA Intelligence Index version not found on its public page");
  return [...versions][0];
}

export function buildSnapshot({ rows, models, retrievedAt, previous, indexVersion }) {
  const benchmark = BENCHMARKS[previous.benchmark];
  if (!benchmark) throw new Unverifiable("AA benchmark has no API field");
  if (benchmark.checksPublishedVersion && indexVersion && indexVersion !== previous.version) {
    throw new Unverifiable(`AA Intelligence Index is now v${indexVersion}, snapshot is ${previous.version}; move the snapshot to the new version before refreshing`);
  }
  if (!rows.some((row) => Object.hasOwn(row.evaluations, benchmark.field))) throw new Unverifiable(`AA API has no ${benchmark.field} field`);
  // JSON drops a trailing zero (56.0 parses as 56), so precision comes from the whole response; past 10 places is float noise
  const precision = Math.min(10, Math.max(0, ...rows.map((row) => row.evaluations[benchmark.field]).filter(Number.isFinite).map(places)));
  const ids = sourceIds(models, "aa");
  const out = [];
  const unmapped = [];
  const needsCost = [];
  const old = new Map(previous.rows.map((row) => [`${row.model} ${row.effort}`, row]));
  const landed = new Set();
  for (const row of rows) {
    const tier = row.slug.match(/-(low|medium|high|xhigh|max)$/)?.[1];
    const base = tier ? row.slug.slice(0, -tier.length - 1) : row.slug;
    const model = ids[row.id] ?? ids[row.slug] ?? ids[base];
    if (!model) {
      unmapped.push(row.slug);
      continue;
    }
    const score = row.evaluations[benchmark.field];
    if (score === null || score === undefined) continue;
    if (!Number.isFinite(score) || score < 0) throw new Unverifiable("AA score is not in the expected scale");
    const named = row.name.match(/\((Low|Medium|High|Xhigh|Max)(?:,|\))/i)?.[1].toLowerCase();
    if (named && tier && named !== tier) throw new Unverifiable("AA effort disagrees between name and slug");
    const effort = named ?? tier ?? "max";
    const key = `${model} ${effort}`;
    if (landed.has(key)) throw new Unverifiable(`repeated ${key}`);
    landed.add(key);
    const prev = old.get(key);
    const carried = {};
    let value = score;
    if (prev && Number(prev.value.toFixed(precision)) === Number(score.toFixed(precision))) {
      // the free API rounds; a model page value it agrees with keeps its full precision
      value = prev.value;
      for (const field of ["cost_per_task", "cost_benchmark", "cost_source", "interval", "harness"]) {
        if (Object.hasOwn(prev, field)) carried[field] = prev[field];
      }
    } else needsCost.push(key);
    out.push({ model, effort, value, ...carried, source_url: `https://artificialanalysis.ai/models/${row.slug}`, retrieved_at: retrievedAt, kind: "independent" });
  }
  if (out.length === 0) throw new Unverifiable(`no AA ${benchmark.field} score maps to a Wink model`);
  return { snapshot: keepFilledRows(previous, { ...previous, updated: null, rows: sortRows(out, models) }, models), unmapped: unmapped.sort(), needsCost };
}

export async function loadResponse({ rawFile, apiKey = process.env.AA_API_KEY, keyFile = join(homedir(), ".aa", "key") } = {}) {
  if (rawFile) {
    try {
      return { rows: parseResponse(readFileSync(rawFile, "utf8")), retrievedAt: statSync(rawFile).mtime.toISOString() };
    } catch {
      throw new Unverifiable("AA saved response could not be read or parsed");
    }
  }
  let key = apiKey?.trim();
  if (!key) {
    try {
      key = readFileSync(keyFile, "utf8").trim();
    } catch (error) {
      if (error.code !== "ENOENT") throw new Unverifiable("AA key file could not be read");
    }
  }
  if (key) {
    try {
      const rows = [];
      for (let page = 1, more = true; more; page++) {
        if (page > 50) throw new Error();
        const response = await fetch(`${API_URL}?page=${page}`, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(60_000) });
        if (response.status !== 200) throw new Error();
        const text = await response.text();
        rows.push(...parseResponse(text));
        more = JSON.parse(text).pagination?.has_more === true;
      }
      saveRaw("aa-models", JSON.stringify({ data: rows }), "json");
      return { rows, retrievedAt: new Date().toISOString(), indexVersion: publishedIndexVersion((await get(INDEX_PAGE)).text) };
    } catch (error) {
      if (error instanceof Unverifiable) throw error;
      throw new Unverifiable("AA API request failed; snapshot untouched");
    }
  }
  return null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const response = await loadResponse({ rawFile: rawFileArg(process.argv.slice(2)) });
    if (!response) console.log("AA: skipped; set AA_API_KEY, save ~/.aa/key, or pass --aa-raw <file>");
    else {
      for (const name of Object.keys(BENCHMARKS)) {
        try {
          const { snapshot, needsCost } = buildSnapshot({ ...response, models: readModels(), previous: readSnapshot(name) });
          writeSnapshot(name, snapshot);
          console.log(`${name}: ${snapshot.rows.length} rows`);
          if (needsCost.length) console.log(`  needs hand check: cost: ${needsCost.join(", ")}`);
        } catch (error) {
          console.error(`${name}: UNVERIFIABLE - ${error.message}`);
          process.exitCode = 1;
        }
      }
    }
    for (const { name, why } of MANUAL) console.log(`${name}: MANUAL - ${why}`);
  } catch (error) {
    console.error(`AA: UNVERIFIABLE - ${error.message}`);
    process.exitCode = 1;
  }
}
