import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { STATS_SCHEMA_ID } from "../shared/stats-schema-id.ts";
import { statsRelayGap } from "./check-stats-relay.mjs";

const servers = [];
afterEach(() => Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done)))));

async function relay(health) {
  const server = createServer((req, res) => {
    if (req.url !== "/v1/healthz") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(health));
  });
  servers.push(server);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${server.address().port}/v1/stats`;
}

const check = (url) => new Promise((done) => execFile(process.execPath, ["scripts/check-stats-relay.mjs"], { windowsHide: true, env: { ...process.env, WINK_STATS_URL: url } },
  (error, out) => done({ code: error?.code ?? 0, out })));

describe("stats relay release gate", () => {
  it("fails a relay that reads an older schema, naming the fix", async () => {
    const url = await relay({ ok: true, statsSchema: "0123456789abcdef" });
    expect(await statsRelayGap(url)).toBe(`the stats relay at ${new URL(url).host} reads stats schema 0123456789abcdef, this commit sends ${STATS_SCHEMA_ID}: redeploy the relay from this commit first, with --stats-read-key-sha256`);
    expect(await check(url)).toMatchObject({ code: 1, out: expect.stringContaining("redeploy the relay from this commit first") });
  });

  it("fails a relay too old to say its schema", async () => {
    expect(await statsRelayGap(await relay({ ok: true }))).toMatch(/reads stats schema none, .*redeploy the relay from this commit first, with --stats-read-key-sha256$/);
  });

  it("fails when the relay cannot be read", async () => {
    const url = await relay({});
    await new Promise((done) => servers.pop().close(done));
    expect(await statsRelayGap(url)).toMatch(/could not read .*\/v1\/healthz.*redeploy the relay from this commit first/);
  });

  it("passes a relay that reads this commit's schema", async () => {
    const url = await relay({ ok: true, statsSchema: STATS_SCHEMA_ID });
    expect(await statsRelayGap(url)).toBeNull();
    expect(await check(url)).toMatchObject({ code: 0 });
  });
});
