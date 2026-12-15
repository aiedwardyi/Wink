import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { withChat } from "./browser.ts";
import { eventFixture } from "./fixture.ts";

const folder = ".omb-scratch/T3-APP-CHAT-shots";
await mkdir(folder, { recursive: true });
const fixture = eventFixture();
const shots: string[] = [];
await withChat(fixture.open, async open => {
  const errors: string[] = [];
  const page = await open({ viewport: { width: 1440, height: 900 }, colorScheme: "light" }, page => {
    page.on("pageerror", e => { console.error(e.message); errors.push(e.message); });
    page.on("response", res => { if (res.status() >= 400) console.log(res.status(), new URL(res.url()).pathname); });
    page.on("request", req => {
      if (req.method() === "POST" && /\/messages$/.test(req.url()) && !req.url().includes("/api/t3/")) errors.push("Unexpected Wink send");
    });
  });
  const editor = page.getByTestId("composer-editor");
  const shot = async (name: string) => {
    await page.screenshot({ path: folder + "/" + name + ".png" });
    shots.push(name + ".png");
    await writeFile(folder + "/manifest.json", JSON.stringify({ source: "scripted bridge", width: 1440, shots }, null, 2));
  };
  await editor.waitFor();
  await page.locator("[data-model-label]").waitFor();
  console.log("Chat rendered");
  await editor.fill("Check the schedule for Friday.");
  await editor.press("Enter");
  const stop = page.getByRole("button", { name: "Stop generation" });
  await stop.waitFor();
  fixture.event(0, "delta", "Friday has two open slots.");
  await page.getByText("Friday has two open slots.").waitFor();
  await shot("stream");
  await stop.click();
  await page.getByText(/Run interrupted/).waitFor();
  assert.equal(fixture.stops.length, 1);
  await page.locator("[data-model-label]").click();
  await page.locator('[data-quick-model="gpt-5.5"]').click();
  await page.locator("[data-model-label]").filter({ hasText: "gpt-5.5" }).waitFor();
  await page.keyboard.press("Escape");
  await page.locator("[data-quick-model-picker]").waitFor({ state: "hidden" });
  await editor.fill("What about Monday?");
  await editor.press("Enter");
  await stop.waitFor();
  assert.equal(fixture.calls[1].model, "gpt-5.5");
  fixture.event(1, "done", "Monday morning is free.");
  await page.getByText("Monday morning is free.").waitFor();
  await page.locator("[data-model-change]").waitFor();
  await shot("switch");
  assert.deepEqual(errors, []);
  console.log("PASS send, stream, Stop, Quick model switch, divider and second reply");
}, { app: true, executable: process.argv[2], sidebar: true,
  live: { instances: [{ instanceId: "codex", displayName: "Codex", driverKind: "codex",
    models: { default: "gpt-5.4", options: ["gpt-5.4", "gpt-5.5"].map(id => ({ id, label: id })) },
    snapshot: { state: "available", authenticated: true } }], selection: { instanceId: "codex", model: "gpt-5.4" } },
  handlers: { recover: async () => ({ drafts: [] }) },
});
assert.ok(fixture.closed);
