import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { controls, latest } from "../inner/controls.ts";
import { withConnected } from "./connected.mjs";
import { bubble, settled, submit } from "./proof.ts";
import { choose, openQuick, selected } from "./picker-proof.ts";

const mode = process.argv[2];
const root = process.env.WINK_VERIFY_ROOT;
if (!root || root !== process.env.USERPROFILE || root !== process.env.HOME ||
    process.env.OMB_DATA_DIR !== join(root, "OMB_DATA_DIR") || process.argv.length !== 3 ||
    (mode !== "preview" && mode !== "preview-check")) throw new Error("Use the isolated launcher");

async function check(wink: Page, native: Page) {
  assert.notEqual(wink.context(), native.context());
  assert.equal((await fetch(wink.url(), {redirect:"error"})).status, 403);
  const session = await fetch(new URL("/api/auth/session", native.url()), {redirect:"error"});
  assert.ok([401,403].includes(session.status) || (session.ok && (await session.json()).authenticated === false));
  await native.getByRole("button", {name:"Dismiss",exact:true}).click();
  const { send } = controls(native);
  await openQuick(native);
  await choose(native, "gpt-5.5");
  const initial = "Draft the report for Friday.";
  await Promise.all([submit(wink,initial),send(initial)]);
  await Promise.all([bubble(wink,"bot","Checking the schedule.").waitFor(),latest(native,"Checking the schedule.")]);
  const change = "Use Monday instead.";
  await Promise.all([submit(wink,change),send(change)]);
  await Promise.all([settled(wink,"The report is due Monday."),latest(native,"The report is due Monday.")]);
  await Promise.all([wink.reload(),native.reload()]);
  await selected(native,"gpt-5.5");
  await Promise.all([bubble(wink,"bot","The report is due Monday.").waitFor(),latest(native,"The report is due Monday.")]);
  console.log("Anonymous access denied. Both conversations, Steer, the Quick picker and reload passed.");
}

const closed = (page: Page) => page.isClosed() ? Promise.resolve() :
  new Promise<void>(done => page.once("close", () => done()));
const removed: string[] = [];
await withConnected({
  source: "scripted", mode,
  afterClose(path) { removed.push(path); },
  async drive({wink,page}) {
    if (mode === "preview-check") return check(wink, page);
    console.log("Close both preview windows when finished. Leave this console open until then.");
    await Promise.all([closed(wink),closed(page)]);
  },
});
assert.equal(removed.length, 3);
assert.ok(removed.every(path => !existsSync(path)), "A trial folder was not cleared");
console.log("The isolated session has closed.");
