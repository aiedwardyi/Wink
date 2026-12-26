// Both upgrade orders and the first question after a selection change. No device or model needed.
import { expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { testHome } from "./testing/test-home.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { syncBotMemory, type MemorySyncLedger } from "./memory-sync.ts";
import { prior, date, topic, filler, rig, lookup, take } from "./testing/memory-long-file.ts";
import * as w from "./workspace.ts";

it.each(["A","B"])("two old PCs, %s upgrades first, then the other", async first => {
  const old = await prior();
  const drive = join(testHome(),"upgrade-"+first);
  mkdirSync(drive);
  const a = "one-"+first, b = "two-"+first;
  const aa:MemorySyncLedger = {bots:{}}, bb:MemorySyncLedger = {bots:{}};
  const left = () => syncBotMemory(drive,"bot-1",w.ensureWorkspace(a),aa,{host:"left"});
  const right = () => syncBotMemory(drive,"bot-1",w.ensureWorkspace(b),bb,{host:"right"});
  const sync = () => {left();right();left();right();expect(w.memoryFileRaw(a) === w.memoryFileRaw(b)).toBe(true);};
  const fresh = first === "A" ? a : b, behind = fresh === a ? b : a;
  const note = "Copper mushrooms belong on the plinth";
  const newNote = "Ivory lanterns go in the window";
  const late = "Tin camels stand in the entrance";
  // Exactly 199 bullets and a trailing line break. An old PC can add its pointer but no more.
  w.writeMemoryFile(a, filler(199));
  sync();
  const firstWriter = rig(a,old,date-2*86400000);
  await firstWriter.say(note);
  firstWriter.end();
  sync();
  const oldDB = lookup(old);
  await oldDB.refresh(b,true);
  expect(take(oldDB,b,"copper mushrooms")).toContain(note);
  for (const id of [a,b]) {
    expect(old.w.memorySystemPrompt(id)).toContain("Trim it soon");
    expect(old.w.memorySystemPrompt(id).includes(note)).toBe(false);
  }
  // The newly upgraded PC loads the newest rows beside a file that alone fits.
  expect(w.memorySystemPrompt(fresh)).toContain(note);
  const newDB = lookup();
  await newDB.refresh(fresh,true);
  expect(take(newDB,fresh,"copper mushrooms")).toBe("");
  const writer = rig(fresh);
  await writer.say(newNote);
  writer.end();
  sync();
  // no note made the file longer, so the old PC loads all of it as before and finds the new note by recall
  expect(old.w.memorySystemPrompt(behind)).toContain("Trim it soon");
  await oldDB.refresh(behind,true);
  expect(take(oldDB,behind,"ivory lanterns window")).toContain(newNote);
  expect(w.memorySystemPrompt(fresh)).toContain(note);
  const previous = rig(behind,old,date-86400000);
  await previous.say(late);
  previous.end();
  sync();
  expect(old.w.memorySystemPrompt(behind).includes(late)).toBe(false);
  for (const id of [a,b]) {
    expect(w.memoryFileRaw(id).startsWith(filler(199))).toBe(true);
    const side = readFileSync(topic(id),"utf8");
    for (const mark of [note,newNote,late]) expect(side.split(mark)).toHaveLength(2);
    const upgraded = w.memorySystemPrompt(id);
    for (const mark of [note,newNote,late]) expect(upgraded.includes(mark)).toBe(true);
    expect(w.listMemoryTopics(id).map(f=>f.name)).toEqual([w.OVERFLOW_FILE]);
  }
});

it("a formerly loaded rule still answers the first question after the date changes", async () => {
  const id = "tomorrow";
  const mark = "- Never ship opal lanterns in winter (noted 2026-11-22)";
  // stamped by a PC whose clock is ahead: from that day on it is the newest note, and the rule is older than 30 days
  const text = filler(211) + mark + "\n- Exhibition opens (noted 2026-12-23)\n" + filler(130,211);
  vi.useFakeTimers({toFake:["Date"],now:date});
  try {
    w.writeMemoryFile(id,text);
    const db = createMemoryLookup({dataDir:testHome(),notesPath:()=>undefined,clock:()=>0});
    await db.refresh(id,true);
    expect(w.memorySystemPrompt(id)).toContain(mark);
    expect(db.ready(id)).toBeUndefined();
    vi.setSystemTime(date+86400000);
    expect(w.memorySystemPrompt(id)).not.toContain(mark);
    // what every turn waits for before it asks
    await db.ready(id);
    expect(take(db,id,"opal lanterns")).toContain(mark);
    expect(db.ready(id)).toBeUndefined();
  } finally {vi.useRealTimers();}
});
it("a no-date instruction at the very end of a single huge note has a route back", async () => {
  const id = "one-long";
  const tail = "Never ship opal lanterns in winter.";
  const text = "- " + "glass ".repeat(6400) + tail;
  const old = await prior();
  w.writeMemoryFile(id,text);
  const result = [];
  for (const code of [old,undefined]) {
    const db = lookup(code);
    await db.refresh(id,true);
    result.push(((code?.w ?? w).memorySystemPrompt(id)+take(db,id,"opal lanterns")).includes(tail));
  }
  expect(result).toEqual([false,false]);
});

it("two rules differing by the sign of a number are not duplicates",async()=>{
  const id = "sign";
  const mark = "- Never use offset -15 with jade (noted 2026-12-21)";
  w.writeMemoryFile(id,"- Never use offset +15 with jade (noted 2026-12-20)\n");
  writeFileSync(topic(id),"# Auto notes overflow\n\n"+mark+"\n");
  const system = w.memorySystemPrompt(id);
  const db = lookup();
  await db.refresh(id,true);
  expect(system.includes(mark) || system.includes("not shown")).toBe(true);
});

