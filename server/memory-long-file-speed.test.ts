// What a 2 MiB memory file holds the server up for, timed in turns with 1.0.351 on the same PC.
import { expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testHome } from "./testing/test-home.ts";
import { createMemoryLookup } from "./memory-lookup.ts";
import { acceptFacts } from "./memory-pass.ts";
import { memoryNotice } from "./memory-health.ts";
import { peekMemory, rememberMemoryWrite } from "./memory-save.ts";
import { loadWindow } from "./memory-sleep.ts";
import { planDream } from "./dream-judge.ts";
import { buildBrief } from "./live-call.ts";
import { syncBotMemory, readMemorySnapshots, type MemorySyncLedger } from "./memory-sync.ts";
import { systemLedger } from "./drivers/system-ledger.ts";
import { withoutRolledNotes, withSystemChanges } from "./turn-context.ts";
import * as w from "./workspace.ts";
import { prior, date, rig, topic } from "./testing/memory-long-file.ts";
const id = "blocks";
const stamp = " (noted 2026-09-11)\n";
const body = " Exhibit surfaces are fragile. Use padded gloves when moving the display. Keep crates away from the north doorway and check the painted areas each morning. ";
const fileOf = (width: number) => Array.from({length: 2097152/width}, (_,i)=> ("- Exhibit " + i + body + body).slice(0,width-stamp.length) + stamp).join("");
const samples = new Map<string, number[][]>();
const log = (name: string, dt: number, longest = dt) => {
  const list = samples.get(name) ?? [];
  list.push([dt,longest]); samples.set(name,list);
};
const time = <T,>(name: string, job: () => T) => {
  const t = performance.now(), res = job();
  log(name, performance.now() - t);
  return res;
};
async function gaps<T>(name: string, job: () => Promise<T>) {
  await new Promise<void>(r=>setImmediate(r));
  const start = performance.now();
  let prior = start, gap = 0;
  const tick = () => { const next = performance.now(); gap = Math.max(gap,next-prior); prior = next; };
  const beat = () => { tick(); handle = setImmediate(beat); };
  let handle = setImmediate(beat);
  try { return await job(); }
  finally { clearImmediate(handle); tick(); log(name,prior-start,gap); }
}
it.each([256,64])("holds the server up no longer than 1.0.351 at 2 MiB of %i-byte dated bullets", async width => {
  samples.clear();
  const raw = fileOf(width);
  expect(Buffer.byteLength(raw)).toBe(2097152);
  const old = await prior();
  const start = performance.now();
  for (let i = 0; i < 3; i++) {
    if (i > 0 && performance.now()-start > 24000) break;
    w.writeMemoryFile(id,raw);
    // SAFETY: the brief reads only these fields of a bot.
    const bot = {id,name:"Gallery",modelSelection:{instanceId:"test",model:"test"}} as never;
    const dir = w.workspaceDir(id);
    const ledger = systemLedger(true,undefined,{anchored:true});
    const legacy = time("baselinePrompt",()=>old.w.memorySystemPrompt(id));
    expect(legacy).toContain("Trim it this session");
    time("baselineHealth",()=>old.w.memoryHealth(id));
    time("pureLoaded",()=>w.ownerMemory(raw));
    time("singleLoad",()=>w.loadMemory(id, { owner: true })!.text);
    time("savedNotes",()=>w.savedNotes(id));
    const chat = time("roomPrompt",()=>w.memorySystemPrompt(id,true));
    const held = chat.replace("- Exhibit " + (2097152 / width - 1) + " ", "- Last exhibit ");
    expect(held !== chat).toBe(true);
    ledger.record("current",held);
    time("ledgerChange",()=>ledger.prompt("current",chat,raw));
    time("pinnedChange",()=>withSystemChanges("",withoutRolledNotes(held,chat,raw),chat));
    time("freshDispatch",()=>[w.memorySystemPrompt(id),w.savedNotes(id).all]);
    time("resumedDispatch",()=>{
      const system = w.memorySystemPrompt(id);
      return withSystemChanges("",withoutRolledNotes(system,system,w.savedNotes(id).all),system);
    });
    time("health",()=>memoryNotice(w.memoryHealth(id)));
    time("settingsGet",()=>[w.readMemoryFile(id),w.listMemoryTopics(id)]);
    time("toolStart",()=>peekMemory(id));
    time("toolEnd",()=>rememberMemoryWrite(id));
    await gaps("brief",()=>buildBrief(bot,[],"visitor",date));
    time("sleepWindow",()=>loadWindow(raw));
    time("livePlanNoFlags",()=>planDream(raw,[],"2026-12-22"));
    const drive = join(testHome(),"sync-" + width + "-" + i);
    mkdirSync(drive);
    const first: MemorySyncLedger = {bots:{}}, second: MemorySyncLedger = {bots:{}};
    time("syncPublish",()=>syncBotMemory(drive,"bot-1",dir,first,{host:"one"}));
    const snapshots = await gaps("syncSnapshotRead",()=>readMemorySnapshots(drive,"bot-1"));
    const peer = "other-" + width + "-" + i;
    time("syncPullAndHealth",()=>{
      const res = syncBotMemory(drive,"bot-1",w.ensureWorkspace(peer),second,{host:"two",snapshots});
      expect(res["MEMORY.md"]).toBe("pulled");
      return w.memoryHealth(peer);
    });
    const deps = {dataDir:testHome(),notesPath:()=>undefined};
    const db = createMemoryLookup(deps);
    const odb = old.l.createMemoryLookup(deps);
    await gaps("baselineRebuild",()=>odb.refresh(id,true));
    await gaps("recallRebuild",()=>db.refresh(id,true));
    await gaps("sameSignature",()=>db.settled(id,"private",undefined));
    time("search",()=>db.take(id,"private",undefined,"padded gloves on display"));
    const captured = "Orchid deliveries go to the east gate";
    time("accept",()=>{ const fact = {fact:captured,quote:captured}; return acceptFacts([fact],fact.quote,raw); });
    time("baselineAccept",()=>{ const fact = {fact:captured,quote:captured}; return old.p.acceptFacts([fact],fact.quote,raw); });
    const beside = "baseline-" + width + "-" + i;
    w.writeMemoryFile(beside,raw);
    const earlier = rig(beside,old);
    await gaps("baselineAppend",()=>earlier.say(captured));
    earlier.end();
    const pass = rig(id);
    await gaps("autoAppend",()=>pass.say(captured));
    expect(pass.receipts).toHaveLength(1);
    pass.end();
    await gaps("rebuildPast2MiB",()=>db.refresh(id,true));
    const change = rig(id);
    await gaps("autoCorrection",()=>change.say("Orchid deliveries go to the west gate","- "+captured+" (noted 2026-12-22)"));
    expect(change.receipts).toHaveLength(1);
    change.end();
  }
  const small = "brief-owner-" + width;
  w.writeMemoryFile(small,"- Test note\n");
  writeFileSync(topic(small),raw);
  time("2MiBSideAndSmallMain",()=>w.memorySystemPrompt(small));
  // the middle of three, so one slow disk write does not decide it
  const longest = (name: string) => samples.get(name)!.map(row => row[1]!).sort((a,b) => a-b)[samples.get(name)!.length >> 1]!;
  const limit = longest("baselineRebuild");
  for (const name of ["recallRebuild","rebuildPast2MiB","freshDispatch","resumedDispatch","health","brief","toolEnd","accept","autoAppend","autoCorrection"]) expect(longest(name), name).toBeLessThanOrEqual(limit);
}, 50000);

