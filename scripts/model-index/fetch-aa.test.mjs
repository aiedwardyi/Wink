import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { API_URL, BENCHMARKS, buildChartSnapshot, buildSnapshot, INDEX_PAGE, loadResponse, MANUAL, parseResponse, publishedIndexVersion, rawFileArg } from "./fetch-aa.mjs";
import { beginRun, Unverifiable } from "./lib.mjs";

const { describe, it } = process.env.NODE_TEST_CONTEXT ? await import("node:test") : await import("vitest");
const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "aa-models.json");
const scratch = join(tmpdir(), "wink-MODEL-REFRESH");
mkdirSync(scratch, { recursive: true });
const rows = () => parseResponse(readFileSync(fixture, "utf8"));
const models = {
  "claude-opus-5-5": { sources: { aa: ["claude-opus-5-5"] } },
  "gpt-6.1-sol": { sources: { aa: ["gpt-6-1-sol"] } },
};
const previous = { benchmark: "aa-intelligence-index", version: "4.3.2", index: "intelligence", label: "Artificial Analysis Intelligence Index v4.3.2", updated: null, rows: [] };
const build = (extra = {}) => buildSnapshot({ rows: rows(), models, retrievedAt: "2026-10-28T00:00:00.000Z", previous, ...extra });

describe("AA public evaluation charts", () => {
  const model = { slug: "claude-opus-5-5-high", release: { slug: "claude-opus-5-5" }, effort: { slug: "high" }, score: 0.5 };
  function chart(benchmark, version, title, data) {
    const html = `<title>${title} | Artificial Analysis</title><p>66 tasks, 132 tasks, 220 tasks</p>`;
    return buildChartSnapshot({ html, data, models, previous: { benchmark, version, rows: [] }, retrievedAt: "2026-12-12T00:00:00Z" }).snapshot;
  }

  it("takes the weighted Intelligence cost without substituting an evaluation total or a different effort", () => {
    const row = { ...model, score: 52.04, costPerTask: { cost: { total: 3.46 } }, evalCost: { total: 9000 } };
    const title = "Artificial Analysis Intelligence Index v5.0.2";
    const result = chart("aa-intelligence-index", "5.0.2", title, [row, { ...row, effort: null }, { ...row, effort: { slug: "persistent" } }]);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].value, 52.04);
    assert.equal(result.rows[0].cost_per_task, 3.46);
    assert.equal(result.rows[0].effort, "high");
    const missing = { ...row, effort: { slug: "low" }, costPerTask: null };
    const partial = chart("aa-intelligence-index", "5.0.2", title, [row, missing]);
    assert.equal(partial.rows.find((entry) => entry.effort === "low").cost_per_task, undefined);
    assert.throws(() => chart("aa-intelligence-index", "5.0.2", title, [missing]), /missing run costs/);
    assert.throws(() => chart("aa-intelligence-index", "5.0.1", title, [row]), /version/);
  });

  for (const [benchmark, version, title, tasks, score, value] of [
    ["aa-terminal-bench", "4.1", "Terminal-Bench 4.1 Benchmark", 66, 0.484848484848485, 48.4848484848485],
    ["aa-frontiercode", "2.0", "FrontierCode-AA 2.0 Benchmark", 132, 0.45, 45],
    ["aa-gdpval", "2.1", "GDPval-AA v2.1 Benchmark", 220, 1548.98, 1548.98],
  ]) {
    it(`reads ${benchmark} at source precision with its own cost per task`, () => {
      const row = { ...model, score, evalCost: { total: tasks * 2.5 } };
      const run = (data) => chart(benchmark, version, title, data);
      const [first] = run([row]).rows;
      assert.equal(first.value, value);
      assert.equal(first.cost_per_task, 2.5);
      assert.equal(first.cost_benchmark, benchmark);
      assert.equal(first.source_url, first.cost_source);
      assert.throws(() => run([row, row]), /repeated/);
      assert.throws(() => run([{ ...row, score: "bad" }]), /invalid score/);
      assert.throws(() => run([{ ...row, evalCost: {} }]), /invalid cost/);
      assert.throws(() => chart(benchmark, version, "Other", [row]), /version/);
    });
  }
});

describe("AA response", () => {
  it("maps named Max, Xhigh and High rows without mixing pricing into scores", () => {
    const { snapshot, unmapped } = build();
    assert.deepEqual(snapshot.rows.map(({ model, effort, value }) => [model, effort, value]), [
      ["claude-opus-5-5", "xhigh", 55.8], ["claude-opus-5-5", "max", 62.9], ["gpt-6.1-sol", "high", 87.2],
    ]);
    assert.deepEqual(unmapped, []);
    assert.equal(snapshot.rows[0].source_url, "https://artificialanalysis.ai/models/claude-opus-5-5-xhigh");
    assert.equal(snapshot.rows[0].retrieved_at, "2026-10-28T00:00:00.000Z");
    assert.equal(snapshot.rows[0].kind, "independent");
    assert.equal(snapshot.rows[0].cost_per_task, undefined);
    assert.equal(snapshot.updated, null);
  });

  it("skips null scores", () => {
    const { snapshot } = build({ rows: rows().map((row) => (row.slug === "gpt-6-1-sol-high" ? { ...row, evaluations: { artificial_analysis_intelligence_index: null } } : row)) });
    assert.deepEqual(snapshot.rows.map(({ effort, value }) => [effort, value]), [["xhigh", 55.8], ["max", 62.9]]);
    assert.deepEqual(MANUAL.map(({ name }) => name), ["aa-gdpval", "aa-frontiercode", "aa-terminal-bench"]);
  });

  it("stops the Intelligence Index when AA publishes another version", () => {
    assert.throws(() => build({ indexVersion: "5.0.1" }), (error) => error instanceof Unverifiable && /is now v5\.0\.1, snapshot is 4\.3\.2/.test(error.message));
    assert.equal(build({ indexVersion: "4.3.2" }).snapshot.rows.length, 3);
  });

  it("reads one Intelligence Index version from the public page, or fails", () => {
    assert.equal(publishedIndexVersion("Intelligence Index v5.0.1 incorporates 9 evaluations. Intelligence Index v5.0.1"), "5.0.1");
    assert.throws(() => publishedIndexVersion("no version here"), Unverifiable);
    assert.throws(() => publishedIndexVersion("Intelligence Index v5.0.1, Intelligence Index v6.0"), Unverifiable);
  });

  it("keeps a filled effort absent from the AA response until a new real score arrives", () => {
    const filled = { model: "gpt-6.1-sol", effort: "max", value: 88, score_date: { date: "2026-10-20", kind: "checked" }, source_url: "https://artificialanalysis.ai/models/gpt-6-1-sol", retrieved_at: "2026-10-20T00:00:00Z", kind: "independent" };
    const prior = { ...previous, rows: [filled] };
    assert.deepEqual(build({ previous: prior }).snapshot.rows.find((row) => row.model === filled.model && row.effort === "max"), filled);
    const current = rows().find((row) => row.slug === "gpt-6-1-sol-high");
    const newer = { ...current, slug: "gpt-6-1-sol", name: "GPT-6.1 Sol (Max)" };
    const updated = build({ previous: prior, rows: [newer] }).snapshot.rows[0];
    assert.equal(updated.score_date, undefined);
    assert.equal(updated.value, 87.2);
  });

  it("carries auxiliary fields only when the same model and effort keep their score", () => {
    const fields = { cost_per_task: 1.25, cost_benchmark: "aa-intelligence-index", cost_source: "https://artificialanalysis.ai/models/claude-opus-5-5", interval: { low: 60, high: 65 }, harness: "Default" };
    const prior = { ...previous, rows: [
      { model: "claude-opus-5-5", effort: "max", value: 62.9, ...fields },
      { model: "claude-opus-5-5", effort: "xhigh", value: 54, ...fields },
    ] };
    const { snapshot, needsCost } = build({ previous: prior });
    const unchanged = snapshot.rows.find((row) => row.effort === "max");
    for (const [field, value] of Object.entries(fields)) assert.deepEqual(unchanged[field], value);
    for (const row of snapshot.rows.filter((row) => row !== unchanged)) {
      for (const field of Object.keys(fields)) assert.equal(Object.hasOwn(row, field), false);
    }
    assert.deepEqual(needsCost, ["claude-opus-5-5 xhigh", "gpt-6.1-sol high"]);
  });

  it("rejects malformed, absent, nonnumeric, duplicate and unassigned scores", () => {
    assert.throws(() => parseResponse("not json"), Unverifiable);
    assert.throws(() => parseResponse('{"status":401,"data":[]}'), Unverifiable);
    assert.throws(() => parseResponse('{"status":200,"data":[{}]}'), Unverifiable);
    assert.throws(() => build({ rows: rows().map((row) => ({ ...row, evaluations: {} })) }), /no artificial_analysis/);
    assert.throws(() => build({ rows: [rows()[0], rows()[0]] }), /repeated/);
    assert.throws(() => build({ rows: [{ ...rows()[0], evaluations: { artificial_analysis_intelligence_index: "62.9" } }] }), /scale/);
    assert.throws(() => build({ rows: [{ ...rows()[1], name: "Claude Opus 5.5 (High)" }] }), /effort/);
    assert.equal(build({ rows: [{ ...rows()[0], name: "Claude Opus 5.5" }] }).snapshot.rows[0].effort, "max");
    assert.throws(() => build({ models: {} }), /no AA/);
    const stable = build({ models: { opus: { sources: { aa: ["opus-max"] } } } });
    assert.equal(stable.snapshot.rows[0].model, "opus");
  });

  it("keeps the precise score and its cost when it rounds to the API score", () => {
    const prior = { ...previous, rows: [{ model: "claude-opus-5-5", effort: "max", value: 49.6258, cost_per_task: 1.25, cost_benchmark: "aa-intelligence-index", cost_source: "https://artificialanalysis.ai/models/claude-opus-5-5" }] };
    const { snapshot, needsCost } = build({ previous: prior, rows: [{ ...rows()[0], evaluations: { artificial_analysis_intelligence_index: 49.6 } }] });
    assert.equal(snapshot.rows[0].value, 49.6258);
    for (const field of ["cost_per_task", "cost_benchmark", "cost_source"]) assert.equal(snapshot.rows[0][field], prior.rows[0][field]);
    assert.deepEqual(needsCost, []);
  });

  it("leaves a real score move without cost and flags it for a hand check", () => {
    const prior = { ...previous, rows: [{ model: "claude-opus-5-5", effort: "max", value: 49.6258, cost_per_task: 1.25 }] };
    const { snapshot, needsCost } = build({ previous: prior, rows: [{ ...rows()[0], evaluations: { artificial_analysis_intelligence_index: 49.7 } }] });
    assert.equal(snapshot.rows[0].value, 49.7);
    assert.equal(Object.hasOwn(snapshot.rows[0], "cost_per_task"), false);
    assert.deepEqual(needsCost, ["claude-opus-5-5 max"]);
  });

  it("treats a whole-number API score as a move when the response carries decimals", () => {
    const prior = { ...previous, rows: [{ model: "claude-opus-5-5", effort: "max", value: 55.6, cost_per_task: 1.25 }] };
    const { snapshot, needsCost } = build({ previous: prior, rows: [{ ...rows()[0], evaluations: { artificial_analysis_intelligence_index: 56 } }, { ...rows()[1], evaluations: { artificial_analysis_intelligence_index: 51.8 } }] });
    assert.equal(Object.hasOwn(snapshot.rows.find((row) => row.effort === "max"), "cost_per_task"), false);
    assert.ok(needsCost.includes("claude-opus-5-5 max"));
  });

});

describe("AA input", () => {
  it("validates --aa-raw before fetching any source", () => {
    assert.equal(rawFileArg([]), undefined);
    assert.equal(rawFileArg(["--aa-raw", fixture]), fixture);
    for (const args of [["--aa-raw"], ["--aa-raw", "--other"], ["--typo"]]) assert.throws(() => rawFileArg(args), /usage/);
  });

  it("skips without credentials and dates a saved response by its file timestamp", async () => {
    const options = { apiKey: "", keyFile: join(tmpdir(), "wink-MODEL-REFRESH", "no-key") };
    assert.equal(await loadResponse(options), null);
    const saved = await loadResponse({ ...options, rawFile: fixture });
    assert.deepEqual(saved.rows, rows());
    assert.equal(saved.retrievedAt, statSync(fixture).mtime.toISOString());
  });

  it("prefers --aa-raw, then the environment key, then the trimmed file key, and redacts failures", async () => {
    const dir = mkdtempSync(join(scratch, "aa-"));
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, "  file-secret\n");
    const original = globalThis.fetch;
    const keys = [];
    globalThis.fetch = async (url, options) => {
      if (url === INDEX_PAGE) {
        assert.equal(options.headers["x-api-key"], undefined);
        return { status: 200, text: async () => "Intelligence Index v5.0.1 incorporates 9 evaluations" };
      }
      assert.equal(url, `${API_URL}?page=1`);
      keys.push(options.headers["x-api-key"]);
      return { status: 200, text: async () => readFileSync(fixture, "utf8") };
    };
    try {
      beginRun();
      assert.equal((await loadResponse({ apiKey: " env-secret ", keyFile })).indexVersion, "5.0.1");
      beginRun();
      await loadResponse({ apiKey: "", keyFile });
      assert.deepEqual(keys, ["env-secret", "file-secret"]);
      assert.deepEqual((await loadResponse({ apiKey: "env-secret", keyFile, rawFile: fixture })).rows, rows());
      assert.equal(keys.length, 2);
      globalThis.fetch = async () => { throw new Error("env-secret"); };
      await assert.rejects(loadResponse({ apiKey: "env-secret", keyFile }), (error) => !error.message.includes("env-secret") && /request failed/.test(error.message));
      globalThis.fetch = async () => ({ status: 401, text: async () => "env-secret" });
      await assert.rejects(loadResponse({ apiKey: "env-secret", keyFile }), /request failed/);
    } finally {
      globalThis.fetch = original;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AA free API", () => {
  it("reads every page of the free language models list, and leaves Terminal-Bench to a hand check", async () => {
    const pages = rows().map((row, i, all) => JSON.stringify({ tier: "free", intelligence_index_version: 5, pagination: { page: i + 1, has_more: i < all.length - 1 }, data: [row] }));
    const original = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (url) => {
      if (url === INDEX_PAGE) return { status: 200, text: async () => "Intelligence Index v5.0.1" };
      urls.push(url);
      return { status: 200, text: async () => pages[urls.length - 1] };
    };
    try {
      beginRun();
      const response = await loadResponse({ apiKey: "key", keyFile: join(scratch, "no-key") });
      assert.deepEqual(urls, pages.map((_, i) => `https://artificialanalysis.ai/api/v2/language/models/free?page=${i + 1}`));
      assert.deepEqual(response.rows, rows());
    } finally {
      globalThis.fetch = original;
    }
    assert.deepEqual(Object.keys(BENCHMARKS), ["aa-intelligence-index"]);
    assert(MANUAL.some(({ name }) => name === "aa-terminal-bench"));
  });
});

describe("AA refresh integration", () => {
  it("refreshes just Intelligence from saved API data and all four AA charts with --aa-public", () => {
    const dir = mkdtempSync(join(scratch, "refresh-"));
    const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
    try {
      cpSync(join(root, "scripts/model-index"), join(dir, "scripts/model-index"), { recursive: true });
      cpSync(join(root, "shared/model-index-sources"), join(dir, "shared/model-index-sources"), { recursive: true });
      const stub = pathToFileURL(join(dir, "offline.mjs"));
      writeFileSync(stub, `
        import { readFileSync } from "node:fs";
        let clock = Date.now();
        Date.now = () => clock += 1000;
        const fixture = (name) => readFileSync(new URL("./scripts/model-index/fixtures/" + name, import.meta.url), "utf8");
        const pages = { "platform.claude.com": "anthropic", "ai.google.dev": "google", "dev.meta.ai": "meta", "developers.openai.com": "openai", "docs.x.ai": "xai" };
        globalThis.fetch = async (url) => {
          const parsed = new URL(url);
          if (parsed.hostname === "artificialanalysis.ai") {
            const pages = {
              "artificial-analysis-intelligence-index": "Artificial Analysis Intelligence Index v5.1.1",
              "terminalbench-4-1": "Terminal-Bench 4.1 Benchmark",
              "frontiercode-2-0": "FrontierCode-AA 2.0 Benchmark",
              "gdpval-aa": "GDPval-AA v2.1 Benchmark",
            };
            const row = { slug: "claude-opus-5-6-high", release: { slug: "claude-opus-5-6" }, effort: { slug: "high" },
              score: 0.45, costPerTask: { cost: { total: 2 } }, evalCost: { total: 132 } };
            for (const [slug, title] of Object.entries(pages)) {
              if (parsed.pathname === "/evaluations/" + slug) return { status: 200, text: async () => "<title>" + title + " | Artificial Analysis</title>66 tasks, 132 tasks, 220 tasks" };
              if (parsed.pathname === "/api/evaluations/" + slug + "/models") return { status: 200, text: async () => JSON.stringify([row]) };
            }
            throw new Error("unexpected live API call");
          }
          if (parsed.hostname === "ai.google.dev" && parsed.searchParams.get("hl") !== "en") throw new Error("missing English locale");
          if (parsed.hostname === "developers.openai.com" && parsed.pathname.includes("/models/")) {
            const name = parsed.pathname.split("/").at(-1);
            const rates = { "gpt-6-astra": [10, 1, 50], "gpt-6.1-sol": [2, 0.1, 10], "gpt-6-luna": [0.1, 0.01, 0.5] };
            const [input, cached, output] = rates[name];
            return { status: 200, text: async () => "Input $" + input + " Cached input $" + cached + " Cache writes $1 Output $" + output
              + " Prompts with more than 272K input tokens are priced at 2x input and cache rates and 1.5x output for the full request." };
          }
          const file = pages[parsed.hostname] ? pages[parsed.hostname] + "-pricing.html"
            : parsed.hostname === "www.rams.ai" ? (parsed.pathname === "/index" ? "rams-board.html" : "rams-index.json")
            : parsed.pathname.endsWith("legal_research") ? "vals-legal-research-v2.html" : "vals-cyber.html";
          return { status: 200, text: async () => fixture(file) };
        };
      `);
      const env = { ...process.env, AA_API_KEY: "", USERPROFILE: dir, HOME: dir };
      const script = join(dir, "scripts/model-index/refresh.mjs");
      const run = spawnSync(process.execPath, ["--import", stub.href, script, "--aa-raw", fixture], { windowsHide: true, encoding: "utf8", env });
      assert.equal(run.status, 2, run.stderr + run.stdout);
      for (const name of ["rams-index", "vals-legal-research", "vals-cyberbench", "list-prices", "aa-intelligence-index"]) assert.match(run.stdout, new RegExp(`${name}: (CHANGED|no change)`));
      for (const name of ["aa-gdpval", "aa-frontiercode", "aa-terminal-bench", "vals-legalbench", "lmarena-webdev"]) {
        if (name.startsWith("aa-")) assert.match(run.stdout, new RegExp(`${name}: MANUAL`));
        assert.equal(readFileSync(join(dir, "shared/model-index-sources", name + ".json"), "utf8"), readFileSync(join(root, "shared/model-index-sources", name + ".json"), "utf8"));
      }
      const webdev = JSON.parse(readFileSync(join(dir, "shared/model-index-sources/lmarena-webdev.json")));
      assert(webdev.rows.some((row) => row.model === "gpt-6.1-terra" && row.score_date && row.value === 1672.6547058209349));
      assert(!run.stdout.includes("lmarena-webdev:"));
      const design = JSON.parse(readFileSync(join(dir, "shared/model-index-sources/rams-index.json")));
      assert.equal(design.rows.length, 16);
      assert(design.rows.every((row) => row.cost_per_task > 0 && row.interval));
      const legal = JSON.parse(readFileSync(join(dir, "shared/model-index-sources/vals-legal-research.json")));
      const legalBefore = JSON.parse(readFileSync(join(root, "shared/model-index-sources/vals-legal-research.json")));
      for (const row of legalBefore.rows) assert(legal.rows.some((next) => next.model === row.model && next.effort === row.effort && next.value === row.value && next.cost_per_task === row.cost_per_task));
      const intelligence = JSON.parse(readFileSync(join(dir, "shared/model-index-sources/aa-intelligence-index.json")));
      assert.deepEqual(intelligence.rows.map((row) => row.model), ["gpt-6.1-sol"]);
      assert.match(run.stdout, /needs hand check: cost:/);
      assert(intelligence.rows.every((row) => row.source_url.startsWith("https://artificialanalysis.ai/models/")));
      assert.match(readFileSync(join(dir, "shared/model-index-data.ts"), "utf8"), /score: 87.2/);
      const skipped = spawnSync(process.execPath, ["--import", stub.href, script], { windowsHide: true, encoding: "utf8", env });
      assert.equal(skipped.status, 0, skipped.stderr + skipped.stdout);
      assert.match(skipped.stdout, /AA: skipped/);
      const charts = spawnSync(process.execPath, ["--import", stub.href, script, "--aa-public"], { windowsHide: true, encoding: "utf8", env });
      assert.equal(charts.status, 2, charts.stderr + charts.stdout);
      assert.doesNotMatch(charts.stdout, /MANUAL|AA: skipped/);
      for (const name of ["aa-intelligence-index", "aa-terminal-bench", "aa-frontiercode", "aa-gdpval"]) {
        assert.match(charts.stdout, new RegExp(name + ": CHANGED, 1 rows"));
      }
      const bad = spawnSync(process.execPath, ["--import", stub.href, script, "--aa-raw", "--typo"], { windowsHide: true, encoding: "utf8", env });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /usage/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
