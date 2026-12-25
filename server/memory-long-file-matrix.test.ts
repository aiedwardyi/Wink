// Every size and layout of a long memory file against what 1.0.351 loads of it.
import { expect, it } from "vitest";
import { datesIn } from "./memory-desk.ts";
import { appendNotes } from "./memory-pass.ts";
import { systemLedger } from "./drivers/system-ledger.ts";
import { withSystemChanges, withoutRolledNotes } from "./turn-context.ts";
import { estimateContextTokens } from "./context-compaction.ts";
import * as w from "./workspace.ts";
import { prior, date, filler } from "./testing/memory-long-file.ts";

const sizes = [20000, 24000, 27000, 40000, 60000, 200000, 2000000, 2097152];
const layouts = ["top", "dated", "plain", "one", "table", "ko", "heads"];
const bytes = (s:string) => Buffer.byteLength(s);
const iso = (age: number) => new Date(date - 86400000 * age).toISOString().slice(0,10);
const extra = " in the north gallery before opening, including the central display and all borrowed pieces.".repeat(4);
const fill = (body: string, length: number, end = "") => {
  const n = length - bytes(body + end);
  if (n < 0) throw new Error("fixture overflow");
  return body + extra.slice(0, n) + end;
};
function fixture(size: number, layout: string) {
  if (layout === "one") return "- " + "gallery ".repeat(Math.floor((size-2)/8)) + "X".repeat((size-2)%8);
  const h = layout === "table" ? "| Case | Handling |\n| --- | --- |\n" : "";
  const count = Math.floor((size - bytes(h)) / 150);
  return h + Array.from({length: count}, (_, j) => {
    const n = j + 1;
    const length = 150 + (n === count ? size - bytes(h) - 150 * count : 0);
    const rule = layout === "top" ? n <= 112 : j % 5 < 3;
    const id = (rule ? "R" : "N") + String(n).padStart(5,"0");
    const about = rule ? ["Never open", "Always check", "Ask first about"][j % 3]! + " case " : "Checked case ";
    const day = iso(Math.floor((count - n) / 4));
    const text = layout === "ko" ? (rule ? "항상 먼저 물어보고 전시실의 유리 상자를 확인한다" : "오늘 동쪽 전시실에서 유리 상자를 확인했다") : about + n;
    const stamp = layout === "plain" || (layout === "top" && rule) ? "" : " (noted " + day + ")";
    if (layout === "table") return fill("| " + id + " | " + text, length, stamp + " |\n");
    return fill((layout === "heads" ? "## Room " + n + "\n" : "") + "- " + id + " " + text, length, stamp + "\n");
  }).join("");
}
const labels = (s:string) => [...s.matchAll(/\b[RN]\d{5}\b/g)].map(m => m[0]);
it("loads every line 1.0.351 loads, whatever the size and layout, and says when some are left out", async () => {
  const old = await prior();
  for (const layout of layouts) for (const size of sizes) {
    const text = fixture(size, layout);
    expect(bytes(text)).toBe(size);
    const a = old.w.loadedMemory(text);
    const before = a.newest ? a.text + "\n" + a.newest : a.text;
    const b = w.ownerMemory(text,24000,date);
    const kept = new Set(labels(b.text));
    const had = labels(before).filter(k=>k.startsWith("R"));
    const lost = had.filter(k=>!kept.has(k));
    expect(lost, `${size} ${layout}`).toEqual([]);
    const shown = new Set(b.text.split("\n").map(line => line.trimEnd()));
    expect(layout === "one" ? [] : before.split("\n").filter(line => line.trim() && !shown.has(line.trimEnd())), `${size} ${layout}`).toEqual([]);
    if (kept.size < labels(text).length) expect(w.shownMemory(b)).toMatch(/not shown|cut off/);
  }
}, 30000);

const cost = (s?: string|null) => s ? estimateContextTokens([{text:s}]) : 0;
it("changes a running chat's notes only on the turns a note is added, by a few lines", () => {
  for (const layout of ["top","dated","plain","heads"]) {
    const id = "turns-" + layout;
    let raw = fixture(60000,layout);
    w.writeMemoryFile(id,raw);
    let held = w.memorySystemPrompt(id);
    const ledger = systemLedger(true,undefined,{anchored:true});
    ledger.record("chat", held);
    const changes = [], resumed = [], anchored = [];
    for (let t = 1; t <= 12; ++t) {
      if ([2,6,10].includes(t)) {
        raw = appendNotes(raw,[{line:"The orchid drawer " + t + " stays shut until the curator arrives"}],date);
        w.writeMemoryFile(id,raw);
      }
      const system = w.memorySystemPrompt(id);
      const all = w.savedNotes(id).all;
      const update = withSystemChanges("",withoutRolledNotes(held, system, all),system);
      if (system !== held) changes.push(t);
      resumed.push(cost(update === null ? system : update));
      anchored.push(cost(ledger.prompt("chat",system,all)));
      ledger.record("chat",system);
      held = system;
    }
    expect(changes).toEqual([2,6,10]);
    for (const spent of [resumed, anchored]) {
      expect(spent.flatMap((tokens, at) => tokens ? [at + 1] : [])).toEqual([2,6,10]);
      expect(Math.max(...spent)).toBeLessThan(400);
    }
  }
});

it("a non-entry date in one line must not push out the most recent real entry", () => {
  const january = new Date(2027,0,3,12).getTime();
  const line = "- Always ask before moving the jade urn (noted 2026-10-09)\n";
  const base = filler(215) + line + filler(120,215);
  const render = (s:string, at=january) => w.ownerMemory(s,24000,at).text.includes("jade urn");
  expect(render(base)).toBe(true);
  const cases = [
    "deadline 2026-12-29", "birthday 12-30", "version 12-27", "price $12-26", "phone 555-12-22",
    "version 1.0.351", "price $12.26", "future 2028-12-09", "clock ahead (noted 2028-12-09)",
    "birthday 12-30 (noted 2026-02-02)",
  ];
  // Insert the distractions before the 120 later, old rows. No drift into the final quarter.
  const results = cases.map(s => [s, datesIn(s, "2027-01-03"), render(filler(215) + line + "- " + s + "\n" + filler(120,215))]);
  expect(datesIn("12-31 01-02 01-04","2027-01-03")).toEqual(["2026-12-31","2027-01-02","2026-01-04"]);
  expect(results.filter(row => !row[2]).map(row=>row[0])).toEqual([]);
});

it("a wrong future clock cannot demote an actual end-of-file note that was previously loaded", async () => {
  const old = await prior();
  const genuine = "- Always ask before packing the jade urn (noted 2026-12-21)";
  const file = filler(240) + genuine + "\n- Printer fixed (noted 2028-12-22)\n";
  expect(old.w.shownMemory(old.w.loadedMemory(file)).includes(genuine)).toBe(true);
  expect(w.shownMemory(w.ownerMemory(file,24000,date)).includes(genuine)).toBe(true);
});

it("preserves a restriction on an oversized numbered procedure", async () => {
  const both = Array.from({length:245},(_,i)=> (i+1) + ". Inspect case " + i + (i >= 145 ? " (noted 2026-12-20)" : ""));
  both[113] = "114. Never release any shipment without a countersignature.";
  const file = both.join("\n");
  const old = await prior();
  expect(old.w.shownMemory(old.w.loadedMemory(file)).includes(both[113]!)).toBe(true);
  const shown = w.ownerMemory(file,24000,date);
  expect(shown.text.includes(both[0]!)).toBe(shown.text.includes(both[113]!));
});

it("the last note is not blocked by a long run of plain rules above the list",async()=>{
  const old = await prior();
  const para = Array.from({length:81},(_,i)=>fill("Always ask first about case "+i,150,"\n")).join("");
  const entries = Array.from({length:99},(_,i)=>fill("- Exhibit "+i,150," (noted 2026-01-01)\n")).join("");
  const marker = "Orchid shipments wait for the curator";
  const raw = appendNotes(para+entries,[{line:marker}],date);
  const after = w.ownerMemory(raw,24000,date);
  expect(old.w.shownMemory(old.w.loadedMemory(raw)).includes(marker)).toBe(true);
  expect(after.text.includes(marker)).toBe(true);
});

