import { expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { writeFileSync } from "node:fs";
import { createBotRoutes } from "./bot-routes.ts";
import { aboutYouFacts, aboutYouPrompt, addToAboutYou, addToBotMemory, botImportFacts, aboutYouPastTheCut, botImportPastTheCut } from "./about-you.ts";
import { memoryNotesEnabled } from "./config.ts";
import { memoryNotice, createMemoryHealthCheck } from "./memory-health.ts";
import { buildBrief } from "./live-call.ts";
import { guestTurnInput } from "./drivers/turn-access.ts";
import { systemLedger } from "./drivers/system-ledger.ts";
import { withRolledNotes, withSystemChanges, withoutRolledNotes } from "./turn-context.ts";
import { owner, room as group, solo } from "./testing/memory-dispatch.ts";
import { prior, date, filler, topic, rig, lookup, take, evidence } from "./testing/memory-long-file.ts";
import * as w from "./workspace.ts";

const marker = "My private orchid collection is at Birch Cottage";
const bullet = "- " + marker + " (noted 2026-12-20)\n";
// SAFETY: what these paths read of a bot.
const bot = (id:string) => ({ id, name:"Gallery",modelSelection:{instanceId:"test",model:"fixture"}} as never);

it("checks actual dispatch expressions and guest wrapper with a private overflow fact", async () => {
  const old = await prior();
  const id = "audience";
  w.writeMemoryFile(id,"- General room opening at noon\n");
  writeFileSync(topic(id),"# Auto notes overflow\n\nAuto Notes saved here while MEMORY.md was full.\n\n" + bullet);
  const trials = [
    {name:"parallel room", room:true, parallel:true, readOnly:true},
    {name:"guest", room:true, readOnly:true, guest:true},
    {name:"joined task", lane:true, beside:true, readOnly:true, guest:true},
    {name:"webhook", webhook:true},
    {name:"auto notes off", off:true},
    {name:"box", cloud:true},
    {name:"scheduled chat", notOwner:true},
    {name:"teammate", commsDepth:1},
    {name:"owner"},
  ];
  const result = [];
  for (const trial of trials) {
    const got = [old.w,w].map(api=>{
      const workspace = api.supportsWorkspaceFiles(trial.cloud ? "boxAgent" : "codex");
      const context = { ...trial, cfg:{features:{memoryNotes:!trial.off}}, bot:bot(id), workspace, privateWorkspace:workspace,
        webhook:Boolean(trial.webhook), taskOnly:Boolean(trial.webhook), ownTools:false, commsDepth:trial.commsDepth ?? 0, opts:{guest:trial.guest,readOnly:trial.readOnly}, threadId:"thread",
        notOwnerChats:()=>new Set(trial.notOwner ? ["thread"] : []),
        lane:Boolean(trial.lane), beside:Boolean(trial.beside), parallel:Boolean(trial.parallel),
        memoryNotesEnabled,memorySystemPrompt:api.memorySystemPrompt,tracePart:(_:string,t:string)=>t, heldSystem:undefined, notesShare:undefined };
      const system = runInNewContext(trial.room ? group : `${owner}\n${solo}`, context);
      // SAFETY: the wrapper reads only these fields.
      return guestTurnInput({threadId:"thread",text:"hello",system,readOnly:trial.readOnly,webhook:trial.webhook} as never).system!.includes(marker);
    });
    result.push([trial.name,...got]);
    expect(got[0]).toBe(false);
    if (trial.cloud) expect(got[1]).toBe(false);
  }
  const brief = await buildBrief(bot(id),[],"guest",date);
  expect(brief.includes(marker)).toBe(true);
  expect(old.w.loadMemory(id,16304)?.text.includes(marker)).toBe(false);
  expect(result.filter(([t,,included])=>included && !["owner","auto notes off"].includes(String(t)))).toEqual([]);
  expect(result.find(([t]) => t === "owner")).toEqual(["owner", false, true]);
});

it("a small edit to a file grown by Auto Notes still saves in Settings", async () => {
  const id = "big-editor";
  const row = "- A gallery note for the display curator".padEnd(127,".") + "\n";
  w.writeMemoryFile(id,row.repeat(2048));
  expect(Buffer.byteLength(w.memoryFileRaw(id))).toBe(w.MEMORY_FILE_MAX_BYTES);
  const pass = rig(id);
  await pass.say(marker);
  pass.end();
  expect(pass.receipts).toHaveLength(1);
  const before = w.readMemoryFile(id);
  expect(before.text.includes(marker)).toBe(false);
  expect(evidence(id)).toContain(marker);
  // SAFETY: the memory routes use only these.
  const routes = createBotRoutes({ store:{bot}, noteTalked:()=>{}, memoryHealthCheck:createMemoryHealthCheck({health:w.memoryHealth}), refreshLookup:async()=>{} } as never);
  const req = new IncomingMessage(new Socket());
  req.push(Buffer.from(JSON.stringify({text:before.text.replace("curator","visitor"),baseRevision:before.revision})));
  req.push(null);
  const res = new ServerResponse(req);
  vi.spyOn(res,"end");
  // SAFETY: the route reads the bot id from the first group.
  await routes.putMemory(req,res,["",id] as RegExpMatchArray);
  expect(res.statusCode).toBe(200);
});

it("a pointer that slipped off the prompt cannot make an unread side file pass health", async () => {
  const old = await prior();
  const id = "hidden-link";
  const note = "- Read memory/glazing.md before packing any ceramics\n";
  w.writeMemoryFile(id, filler(172) + note + filler(120,172).replaceAll("2026-01-01","2026-12-01"));
  writeFileSync(topic(id,"glazing.md"),"- Inspect every shipment\n");
  expect(old.w.memorySystemPrompt(id).includes(note)).toBe(false);
  expect(old.w.memoryHealth(id).orphans).toContain("glazing.md");
  expect(w.memorySystemPrompt(id).includes(note)).toBe(false);
  expect(memoryNotice(w.memoryHealth(id))).toContain("glazing.md");
});

it("shared and one-bot imports keep separate cuts and recall when there is room", async () => {
  const id = "imports";
  const prefix = Array.from({length:202},(_,n)=>"Museum gallery "+n+" has a velvet rope");
  const shared = "Copper falcons stay near the desk", own = "Crystal herons are on the mezzanine";
  const data = (s:string)=>({keep:[...prefix,s],source:"Test"});
  w.writeMemoryFile(id,filler(310));
  const raw = w.memoryFileRaw(id);
  expect(addToAboutYou(data(shared),"2026-12-20")).toMatchObject({added:203});
  expect(addToBotMemory(id,data(own),"2026-12-20")).toMatchObject({added:203});
  expect(w.memoryFileRaw(id)===raw).toBe(true);
  expect(aboutYouPrompt(id)).toContain("Museum gallery 0");
  expect(aboutYouFacts()).not.toContain(shared);
  expect(botImportFacts(id)).not.toContain(own);
  expect(aboutYouPastTheCut()).toContain(shared);
  expect(botImportPastTheCut(id)).toContain(own);
  expect(botImportPastTheCut("someone-else")).toBe("");
  const db = lookup();
  await db.refresh(id,true);
  expect(take(db,id,"copper falcons")).toContain(shared);
  expect(take(db,id,"crystal herons")).toContain(own);
  const row = "- A gallery exhibit being restored".padEnd(255,".") + "\n";
  w.writeMemoryFile(id,row.repeat(8192));
  expect(aboutYouPrompt(id)).toContain("Museum gallery 0");
  for (const code of [await prior(),undefined]) {
    const atLimit = lookup(code);
    await atLimit.refresh(id,true);
    expect(take(atLimit,id,"copper falcons")).toBe("");
    expect(take(atLimit,id,"crystal herons")).toBe("");
  }
});

it("the voice brief warns if only part of a very long rule fits", async () => {
  const id = "voice";
  const raw = "- Never open " + "orchid ".repeat(4000) + "without asking first.";
  w.writeMemoryFile(id,raw);
  const brief = await buildBrief(bot(id),[],"visitor",date);
  const notes = brief.split("YOUR NOTES:\n")[1]!.split(/\n\n(?:RECENT CHAT:|ABOUT THEM)/)[0]!;
  expect(Buffer.byteLength(notes)).toBe(16304);
  expect(notes.includes("without asking first")).toBe(false);
  expect(w.memorySystemPrompt(id).includes("cut off")).toBe(true);
  expect(/not shown|cut off/.test(notes)).toBe(true);
});

it("when a rule rolls out and is then deleted, an existing session learns it no longer applies", () => {
  const id = "rolled";
  const rule = "- Always send the report to the north desk (noted 2026-01-02)\n";
  // the oldest of the last lines, which the next note pushes out
  w.writeMemoryFile(id,filler(210)+rule+filler(69,210));
  const begin = w.memorySystemPrompt(id);
  expect(begin).toContain(rule.trim());
  const ledger = systemLedger(true,undefined,{anchored:true});
  ledger.record("chat",begin);
  w.writeMemoryFile(id,w.memoryFileRaw(id)+"- Open late (noted 2026-06-04)\n");
  const next = w.memorySystemPrompt(id), saved = w.savedNotes(id).all;
  expect(next).not.toContain(rule.trim());
  // still saved, so nothing says it is gone
  expect(ledger.prompt("chat",next,saved)).not.toContain(rule.trim());
  ledger.record("chat",next);
  const held = withRolledNotes(begin,next,saved);
  w.writeMemoryFile(id,w.memoryFileRaw(id).replace(rule,""));
  const after = w.memorySystemPrompt(id), left = w.savedNotes(id).all;
  expect(ledger.prompt("chat",after,left)).toContain(rule.trim());
  expect(withSystemChanges("",withoutRolledNotes(held,after,left),after)).toContain(rule.trim());
});
it("Auto Notes is informed of missing context when determining what to replace", async () => {
  const old = await prior();
  const row = "- Always check orchid shipments before packing (noted 2026-01-12)\n";
  for(const [id,version] of [["helper-old",old],["helper-new",undefined]] as const) {
    w.writeMemoryFile(id,filler(120)+row+filler(120,120).replaceAll("2026-01-01","2026-12-20"));
    const pass = rig(id,version);
    await pass.say("The jade urn is on display");
    pass.end();
    const prompt = pass.calls[0]!;
    const notes = prompt.split("<notes>")[1]!.split("</notes>")[0]!;
    expect(notes.includes(row.trim()) || notes.includes("not shown")).toBe(true);
  }
});

it("the supported PUT without a base revision cannot erase an acknowledged addition", async () => {
  const id = "put-without-base";
  w.writeMemoryFile(id,filler(100));
  const opened = w.readMemoryFile(id);
  const pass = rig(id);
  await pass.say(marker);
  pass.end();
  expect(pass.receipts).toHaveLength(1);
  expect(evidence(id)).toContain(marker);
  // SAFETY: the memory routes use only these.
  const routes = createBotRoutes({store:{bot},noteTalked:()=>{},memoryHealthCheck:createMemoryHealthCheck({health:w.memoryHealth}),refreshLookup:async()=>{}} as never);
  const send = async (baseRevision?:string) => {
    const req = new IncomingMessage(new Socket());
    req.push(Buffer.from(JSON.stringify({text:opened.text.replace("exhibit 1 ","exhibit one "),baseRevision})));
    req.push(null);
    const res = new ServerResponse(req);
    vi.spyOn(res,"end");
    // SAFETY: the route reads the bot id from the first group.
    await routes.putMemory(req,res,["",id] as RegExpMatchArray);
    return res.statusCode;
  };
  const guarded = await send(opened.revision);
  expect(guarded).toBe(409);
  expect(evidence(id)).toContain(marker);
  const unguarded = await send();
  expect(unguarded === 409 || evidence(id).includes(marker)).toBe(true);
});

