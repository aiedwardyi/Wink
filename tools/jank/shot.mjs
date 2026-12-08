// HOME=<scratch dir> PORT=<free port> ROOT=<checkout> node tools/jank/shot.mjs [label]: a fresh empty chat (Arcade banner + day separator) at 1440x900, for before/after look checks
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { api, runDir } from "./app.mjs";
import { config, log, portsFree, sleep, writeJson } from "./lib.mjs";
import { close, launch, openChat } from "./measure.mjs";

const cfg = config();
const sha = execFileSync("git", ["log", "-1", "--format=%H", "--", ".", ":(exclude)tools/jank"], { cwd: cfg.root, encoding: "utf8", windowsHide: true }).trim().slice(0, 9);
const ui = join(cfg.home, "ui", sha);
const prefix = join(cfg.home, "results", `${process.argv[2] ?? sha}-shot`);
let n = 1;
while (existsSync(`${prefix}-${n}`)) n++;
const out = `${prefix}-${n}`;
mkdirSync(out, { recursive: true });
await portsFree(Object.values(cfg.ports));
const meta = { root: cfg.root, sha, ui, started: new Date().toISOString() };
let ctx;
try {
  ctx = await launch(cfg, ui, { profile: false });
  meta.skin = ctx.skin;
  const { page } = ctx;
  const { instances } = await api(ctx.server, "GET", "/api/instances");
  const models = instances.find((entry) => entry.instanceId === "claude")?.models;
  await api(ctx.server, "POST", "/api/bots", { name: "Pill Check", title: "claude stub", cwd: join(runDir(cfg), "repo"), modelSelection: { mode: "pinned", instanceId: "claude", model: models?.default || models?.options?.[0]?.id } });
  const bot = (await api(ctx.server, "GET", "/api/bots?messages=0")).bots.find((entry) => entry.name === "Pill Check");
  await page.setViewportSize({ width: 1440, height: 900 });
  // the sidebar may not list a bot made after load until it refreshes
  try { await openChat(page, bot); } catch { await page.reload(); await openChat(page, bot); }
  const pill = page.locator("[data-day-separator]:visible").first();
  await pill.waitFor({ state: "visible", timeout: 20_000 });
  await sleep(2000);
  meta.banner = await page.locator("[data-prompt-banner]").count();
  meta.anchored = await page.locator("[data-arcade-banner]").count();
  meta.pill = await pill.evaluate((el) => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { text: el.textContent, width: style.width, margin: style.margin, padding: style.padding, radius: style.borderRadius, background: style.backgroundColor, color: style.color, font: style.font, rect: [rect.x, rect.y, rect.width, rect.height].map(Math.round) };
  });
  await page.screenshot({ path: join(out, "chat.png") });
  await pill.screenshot({ path: join(out, "pill.png") });
} catch (error) {
  meta.error = String(error?.stack ?? error);
  await ctx?.page?.screenshot({ path: join(out, "fail.png"), timeout: 10_000 }).catch(() => {});
  process.exitCode = 1;
} finally {
  meta.ended = new Date().toISOString();
  if (ctx) meta.leftRunning = (await close(ctx)).length;
  writeJson(join(out, "run.json"), meta);
}
log(out, JSON.stringify(meta.pill ?? meta.error?.slice(0, 300)));
