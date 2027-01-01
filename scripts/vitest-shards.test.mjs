import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { ciShards, overlappingPaths, packShards, timingsFromReports } from "./vitest-shards.mjs";

const timings = JSON.parse(readFileSync(new URL("./vitest-timings.json", import.meta.url), "utf8"));

describe("packShards", () => {
  it("puts every file in exactly one shard", () => {
    const files = [...Object.keys(timings), "server/new-file.test.ts"];
    const packed = packShards(files, timings, 4).flatMap((shard) => shard.files);
    expect(packed.toSorted()).toEqual(files.toSorted());
  });

  it("balances the committed timings within a few seconds", () => {
    const seconds = packShards(Object.keys(timings), timings, 4).map((shard) => shard.seconds);
    expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThan(5);
  });

  it("costs an untimed file at the mean, which the few slow files lift above the median", () => {
    const [shard] = packShards(["a", "b", "c", "new"], { a: 1, b: 2, c: 9 }, 1);
    expect(shard.seconds).toBe(16);
  });

  it("packs the same way whatever order the files arrive in", () => {
    const files = Object.keys(timings);
    expect(packShards(files.toReversed(), timings, 4)).toEqual(packShards(files, timings, 4));
  });

  it("refuses a shard that would get no files", () => {
    expect(() => packShards(["a", "b"], {}, 3)).toThrow(/empty shard/);
  });
});

describe("ciShards", () => {
  it("keeps server, Electron and live shell tests serial and covers every file once", () => {
    const files = Object.keys(timings);
    const { jobs } = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
    const matrix = jobs.vitest.strategy.matrix.shard;
    const shards = ciShards(files, timings, matrix.length);
    expect(matrix).toEqual(shards.map((_, i) => i + 1));
    expect(shards.flatMap(shard => shard.files).sort()).toEqual(files.sort());
    const serial = shards.filter(shard => shard.workers === 1).flatMap(shard => shard.files);
    expect(serial).toEqual(expect.arrayContaining(files.filter(file => /^(server|electron)\//.test(file))));
    expect(serial).toContain("src/components/MacTerminalInstall.test.ts");
    expect(serial).not.toContain("scripts/vitest-shards.test.mjs");
    expect(shards.filter(shard => shard.workers === 2)).toHaveLength(5);
  });

  it("names the file or shard and a remedy when either outgrows its budget", () => {
    const files = ["server/a", "server/b", "src/a", "src/b", "src/c", "src/d", "src/e"];
    expect(() => ciShards(files, { "server/a": 271 }, 6)).toThrow(/server\/a.*Split/);
    expect(() => ciShards(files, { "server/a": 190, "server/b": 171 }, 6)).toThrow(/shard 1.*361s.*rebalance/);
  });
});

describe("overlappingPaths", () => {
  it("flags a path that a longer path contains", () => {
    expect(overlappingPaths(["server/a.test.ts", "companion/server/a.test.ts", "src/b.test.ts"])).toEqual([
      "server/a.test.ts in companion/server/a.test.ts",
    ]);
  });

  it("finds none in the committed timings", () => {
    expect(overlappingPaths(Object.keys(timings))).toEqual([]);
  });
});

describe("timingsFromReports", () => {
  it("counts both workers' time when parallel files overlap", () => {
    const report = { workers: 2, startTime: 0, testResults: [
      { name: "/repo/src/a", startTime: 500, endTime: 2000 },
      { name: "/repo/shared/b", startTime: 500, endTime: 2000 },
    ] };
    expect(timingsFromReports([report])).toEqual({ "src/a": 2, "shared/b": 2 });
  });

  it("strips the checkout root and spreads untracked wall time per file", () => {
    const report = {
      startTime: 0,
      testResults: [
        { name: "D:\\a\\Wink\\Wink\\server\\a.test.ts", startTime: 1000, endTime: 3000 },
        { name: "D:\\a\\Wink\\Wink\\src\\b.test.ts", startTime: 4000, endTime: 5000 },
      ],
    };
    expect(timingsFromReports([report])).toEqual({ "server/a.test.ts": 3, "src/b.test.ts": 2 });
  });

  it("takes a file's median over the runs it is given", () => {
    const run = (ms) => ({ startTime: 0, testResults: [{ name: "D:\\a\\Wink\\Wink\\server\\a.test.ts", startTime: 0, endTime: ms }, { name: "D:\\a\\Wink\\Wink\\src\\b.test.ts", startTime: ms, endTime: ms + 1000 }] });
    expect(timingsFromReports([run(2000), run(3000), run(9000)])).toEqual({ "server/a.test.ts": 3, "src/b.test.ts": 1 });
  });
});
