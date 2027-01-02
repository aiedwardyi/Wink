// Regression proofs, with no live bot, network or provider. Run only through the repo's Vitest setup.
import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as atomic from "./atomic.ts";
import { join } from "node:path";
import { testHome } from "./testing/test-home.ts";
import { syncBotMemory, type MemorySyncLedger } from "./memory-sync.ts";
import { appendNotes } from "./memory-pass.ts";
import * as w from "./workspace.ts";
import { prior, nowCode, date, topic, pathOf, evidence, filler, rig, lookup, take } from "./testing/memory-long-file.ts";

// oxlint-disable-next-line anti-slop/no-module-mocking -- a second writer or a full disk has to land inside one save.
vi.mock("node:fs", async (orig) => ({ ...await orig<typeof import("node:fs")>() }));
afterEach(() => vi.restoreAllMocks());
const raw = w.memoryFileRaw;
const newFact = "Orchid deliveries go to the east gate";
const older = "- Orchid deliveries go to the west gate (noted 2026-05-12)";
const full = filler(300);
const tail = (s: string) => s.split("\n").filter(row => /Orchid|Quartz/.test(row));

it("keeps a confirmed addition when a file editor saves its earlier snapshot", async () => {
  const old = await prior();
  for (const [code, count] of [[old, 300], [nowCode, 300], [nowCode, 100]] as const) {
    const id = `late-${code === old ? "old" : "new"}-${count}`;
    w.writeMemoryFile(id, filler(count));
    const open = w.readMemoryFile(id);
    const pass = rig(id, code);
    await pass.say(newFact);
    pass.end();
    expect(pass.receipts).toHaveLength(1);
    expect(evidence(id).includes(newFact)).toBe(true);
    const edited = open.text.replace("exhibit 1 ", "exhibit one ");
    const result = w.saveMemoryFile(id, edited, open.revision);
    // past the limit the note went beside the file, so this edit saw all of it
    if (code === nowCode) expect(result.conflict).toBe(count === 100);
    expect(evidence(id).includes(newFact)).toBe(true);
    // A conventional external Write/rename has no revision, unlike the Settings editor.
    w.writeMemoryFile(id, edited);
    expect(evidence(id).includes(newFact), id).toBe(true);
  }
});

it("a correction preserves a file replacement that commits after the pin check", async () => {
  const id = "pinned", file = pathOf(id);
  const before = full + older + "\n";
  w.writeMemoryFile(id, before);
  const atomicSave = atomic.writeFileAtomic;
  let replaced = false;
  vi.spyOn(atomic, "writeFileAtomic").mockImplementation((destination, ...args) => {
    if (!replaced && destination === file) {
      replaced = true;
      w.writeMemoryFile(id, before + "- Quartz deliveries go to the garden\n");
    }
    atomicSave(destination, ...args);
  });
  const pass = rig(id);
  await pass.say(newFact, older);
  pass.end();
  expect(replaced).toBe(true);
  expect(evidence(id).includes("Quartz")).toBe(true);
});

it.each([10,300])("a short disk write followed by a restart never leaves a false statement (%i rows)", async count => {
  const id = "short-" + count, file = pathOf(id);
  const initial = filler(count);
  w.writeMemoryFile(id, initial);
  const write = fs.writeFileSync;
  const line = "Orchid deliveries are permitted only after inspection";
  let failed = false;
  vi.spyOn(fs, "writeFileSync").mockImplementation((where, bytes, options) => {
    if (!failed && Number.isInteger(where) && String(bytes).includes(line)) {
      failed = true;
      write(where, String(bytes).slice(0, String(bytes).indexOf(" only after")));
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    }
    return write(where, bytes, options);
  });
  const pass = rig(id);
  await pass.say(line);
  expect(failed).toBe(true);
  expect(pass.receipts).toHaveLength(0);
  expect(fs.readFileSync(file, "utf8").startsWith(initial)).toBe(true);
  pass.restart();
  await pass.flush();
  pass.end();
  expect(raw(id).startsWith(initial)).toBe(true);
  expect(tail(evidence(id))).toEqual(["- " + line + " (noted 2026-12-22)"]);
});

it("rechecks a changed correction target before claiming it was saved", async () => {
  const id = "edit-correction";
  w.writeMemoryFile(id, full + older + "\n");
  const later = "- Orchid deliveries go to the north gate (noted 2026-12-23)";
  const pass = rig(id);
  await pass.say(newFact, older, () => w.writeMemoryFile(id, full + later + "\n"));
  pass.end();
  expect(raw(id).includes(later)).toBe(true);
  expect(pass.receipts.length && raw(id).includes(newFact)).toBeFalsy();
});

it("new private and room passes queue for one bot, BOM, CRLF, no final break and open blocks survive", async () => {
  const id = "two", before = "\uFEFF# Archive\r\n" + filler(100).replaceAll("\n", "\r\n") + "~~~md\r\n- example";
  w.writeMemoryFile(id, before);
  const pass = rig(id);
  const other = "Quartz is packed in linen";
  let active = 0, peak = 0;
  pass.responder(async prompt => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    const fact = prompt.includes(other) ? other : newFact;
    return JSON.stringify([{ fact, quote: fact }]);
  });
  pass.add(newFact);
  pass.add(other, "room");
  await Promise.all([pass.flush(), pass.flush("room")]);
  pass.end();
  expect(peak).toBe(1);
  expect(pass.receipts).toHaveLength(2);
  expect(raw(id).startsWith(before + "\n~~~\n- ")).toBe(true);
  for (const text of [newFact, other]) expect(raw(id).split(text)).toHaveLength(2);
  expect(appendNotes("<!-- sketch", [{ line: newFact }], date)).toContain("<!-- sketch\n-->\n- " + newFact);
});

function pair(id: string) {
  const drive = join(testHome(), "share-" + id);
  fs.mkdirSync(drive);
  const a = id + "-A", b = id + "-B";
  const aa: MemorySyncLedger = { bots: {} }, bb: MemorySyncLedger = { bots: {} };
  const left = () => syncBotMemory(drive, "bot-1", w.ensureWorkspace(a), aa, { host: "first" });
  const right = () => syncBotMemory(drive, "bot-1", w.ensureWorkspace(b), bb, { host: "second" });
  return { a, b, left, right, converge() { left(); right(); left(); right(); expect(raw(a) === raw(b)).toBe(true); } };
}
it.each([true, false])("mixed versions, old writes first = %s, a correction retires the old overflow statement", async oldFirst => {
  const old = await prior();
  const { a, b, converge } = pair("mix-" + oldFirst);
  w.writeMemoryFile(a, full);
  converge();
  const modern = rig(a), legacy = rig(b, old, new Date(2026, 11, 20, 12).getTime());
  const side = "Orchid deliveries go to the west gate";
  const fresh = "Quartz ships in linen";
  const addNew = async () => { await modern.say(fresh); converge(); };
  const addOld = async () => { await legacy.say(side); converge(); };
  if (oldFirst) { await addOld(); await addNew(); } else { await addNew(); await addOld(); }
  legacy.end();
  const priorPrompt = old.w.memorySystemPrompt(b);
  expect(priorPrompt).toContain("Trim it this session");
  expect(priorPrompt.includes(fresh)).toBe(false);
  expect(priorPrompt.includes(side)).toBe(false);
  const row = "- " + side + " (noted 2026-12-20)";
  expect(w.memorySystemPrompt(a)).toContain(row);
  await modern.say(newFact, row);
  modern.end();
  expect(modern.calls.at(-1)?.includes(row)).toBe(true);
  expect(modern.receipts).toHaveLength(2);
  converge();
  expect(w.readMemoryTopic(a, w.OVERFLOW_FILE)).toBe(w.readMemoryTopic(b, w.OVERFLOW_FILE));
  const bothNew = [a, b].map(id => tail(w.memorySystemPrompt(id)));
  expect(bothNew[0]).toEqual(bothNew[1]);
  expect(bothNew[0]?.join("").includes(newFact)).toBe(true);
  expect(bothNew[0]).not.toContain(row);
});

it("old Auto Notes can remove the original from a long main file and put its correction only beside it", async () => {
  const old = await prior();
  const { a, b, converge } = pair("legacy");
  const before = filler(800) + older + "\n";
  expect(Buffer.byteLength(before)).toBeGreaterThan(24000);
  w.writeMemoryFile(a, before);
  const modern = rig(a);
  await modern.say("Quartz ships in linen");
  modern.end();
  converge();
  const legacy = rig(b, old);
  await legacy.say(newFact, older);
  legacy.end();
  expect(legacy.calls[0]?.includes(older)).toBe(true);
  converge();
  for (const id of [a, b]) {
    expect(raw(id).includes(older)).toBe(false);
    expect(raw(id).includes(newFact)).toBe(false);
    expect(w.readMemoryTopic(id, w.OVERFLOW_FILE)).toContain(newFact);
    expect(old.w.memorySystemPrompt(id).includes(newFact)).toBe(false);
    expect(w.memorySystemPrompt(id).includes(newFact)).toBe(true);
    expect(raw(id).includes("Quartz")).toBe(false);
    expect(w.memorySystemPrompt(id).includes("Quartz")).toBe(true);
  }
});

it("a standing rule with the same label as another rule still loads or answers an exact query", async () => {
  const old = prior();
  const rule = "- Always: inspect the opal lantern before packing (noted 2026-03-02)";
  const file = (above: number) => filler(above) + rule + "\n" + filler(210 - above, above) +
    "- Always: ventilate the kiln (noted 2026-12-21)\n" + filler(110, 210).replaceAll("2026-01-01", "2026-12-20");
  const read = async (id: string, text: string) => {
    w.writeMemoryFile(id, text);
    const db = lookup();
    await db.refresh(id, true);
    return { before: old.w.memorySystemPrompt(id), prompt: w.memorySystemPrompt(id), reply: take(db, id, "opal lantern") };
  };
  const top = await read("two-rules", file(120));
  expect(top.before).toContain(rule);
  expect(top.prompt).toContain(rule);
  // past the top: recall has it, whatever the other rule's label is
  for (const [id, text] of [["two-rules-below", file(160)], ["different-label", file(160).replace("Always: ventilate", "Kiln: ventilate")]] as const) {
    const { prompt, reply } = await read(id, text);
    expect(prompt).toContain("not shown");
    expect(prompt).not.toContain(rule);
    expect(reply).toContain(rule);
  }
});
it("a malformed hand-entered stamp cannot stop the entire prompt loading", async () => {
  const old = await prior();
  const file = full + "- Flower fair (noted 2026-13-02)\n";
  expect(old.w.loadedMemory(file).truncated).toBe(true);
  expect(() => w.ownerMemory(file)).not.toThrow();
});

it.each(["EBUSY", "EIO"])("unreadable main (%s) holds the write, a retry after unlock works", async code => {
  const id = "lock-" + code, file = pathOf(id);
  w.writeMemoryFile(id, full);
  const read = fs.readFileSync;
  let locked = true;
  // SAFETY: the wrapper passes every other call through.
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
    if (locked && args[0] === file) throw Object.assign(new Error("temporarily unavailable"), { code });
    return read(...args);
  }) as typeof read);
  const pass = rig(id);
  await pass.say(newFact);
  expect(pass.calls).toHaveLength(0);
  expect(pass.receipts).toHaveLength(0);
  expect(read(file, "utf8") === full).toBe(true);
  locked = false;
  await pass.flush();
  pass.end();
  expect(raw(id)).toBe(full);
  expect(evidence(id).split(newFact)).toHaveLength(2);
});

it("read-back failure and an intervening edit must not double the saved note on replay", async () => {
  const id = "twice", file = topic(id);
  w.writeMemoryFile(id, full);
  const read = fs.readFileSync;
  let failed = false;
  // SAFETY: the wrapper passes every other call through.
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
    const value = read(...args);
    if (!failed && args[0] === file && String(value).includes(newFact)) {
      failed = true;
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    }
    return value;
  }) as typeof read);
  const pass = rig(id);
  await pass.say(newFact);
  expect(failed).toBe(true);
  expect(pass.receipts).toHaveLength(0);
  fs.appendFileSync(file, "- Quartz is packed in linen\n");
  pass.restart();
  await pass.flush();
  pass.end();
  expect(evidence(id).split(newFact).length - 1).toBe(1);
});

it("a trim of MEMORY.md on an older version propagates without a conflict and leaves the note beside it", async () => {
  const old = await prior();
  const { a, b, converge } = pair("trim");
  w.writeMemoryFile(a, full);
  const modern = rig(a);
  await modern.say(newFact);
  modern.end();
  converge();
  expect(old.w.memorySystemPrompt(b)).toContain("Trim it this session");
  const opened = old.w.readMemoryFile(b);
  expect(opened.text.includes(newFact)).toBe(false);
  // Script the inputs to an ordinary editor. No model runs or prediction about what it might do.
  fs.writeFileSync(topic(b, "gallery.md"), filler(100));
  const edited = "- Read memory/gallery.md before packing\n" + filler(100, 100);
  expect(old.w.saveMemoryFile(b, edited, opened.revision).conflict).toBe(false);
  converge();
  for (const id of [a,b]) {
    expect(w.readMemoryTopic(id,"gallery.md") === filler(100)).toBe(true);
    expect(w.listMemoryTopics(id).some(x => w.PARKED_COPY.test(x.name))).toBe(false);
    expect(w.memorySystemPrompt(id)).toContain(newFact);
  }
});

it("a hidden rule in a heading still answers recall", async () => {
  const id = "heading";
  const rule = "## Never unload opal lanterns without a permit";
  const before = filler(120) + rule + "\n- Pack in silk\n## Log\n" + filler(200, 200).replaceAll("2026-01-01", "2026-12-19");
  w.writeMemoryFile(id, before);
  expect((await prior()).w.memorySystemPrompt(id).includes(rule)).toBe(true);
  const db = lookup();
  await db.refresh(id, true);
  expect(w.memorySystemPrompt(id)).toContain(rule);
  // under a newer log that fills the room, recall has it
  w.writeMemoryFile(id, filler(160) + rule + "\n- Pack in silk\n## Log\n" + filler(200, 200).replaceAll("2026-01-01", "2026-12-19"));
  await db.refresh(id, true);
  expect(w.memorySystemPrompt(id)).not.toContain(rule);
  expect(take(db,id,"opal lanterns")).toContain(rule);
});

it("one verified addition at 2 MiB does not make an unrelated hidden note disappear from recall", async () => {
  const id = "edge";
  const note = "- Opal lanterns stay in the packing shed (noted 2026-01-12)\n";
  const head = filler(250) + note;
  const chunk = "- Exhibition maps " + "gallery ".repeat(29) + "(noted 2026-03-01)\n";
  const room = 2 * 1024 * 1024 - Buffer.byteLength(head);
  const before = head + chunk.repeat(Math.floor(room / chunk.length)) + "x".repeat(room % chunk.length);
  expect(Buffer.byteLength(before)).toBe(2097152);
  w.writeMemoryFile(id, before);
  expect(w.memorySystemPrompt(id).includes("packing shed")).toBe(false);
  const db = lookup();
  await db.refresh(id,true);
  expect(take(db,id,"opal lanterns")).toContain("packing shed");
  const pass = rig(id);
  await pass.say(newFact);
  pass.end();
  expect(pass.receipts).toHaveLength(1);
  expect(raw(id).startsWith(before)).toBe(true);
  const cold = lookup();
  await cold.refresh(id,true);
  expect((w.memorySystemPrompt(id) + take(cold,id,"opal lanterns")).includes("packing shed")).toBe(true);
}, 30000);

it("crash image with all bytes appended and pending state replays just once", async () => {
  const id = "crash-pending";
  w.writeMemoryFile(id,full);
  const pass = rig(id);
  pass.add(newFact);
  // Flush pending ids to disk. Reopen with that state and a durable append but no read-back or receipt.
  pass.end();
  const pending = JSON.parse(fs.readFileSync(join(pass.dataDir,"memory-pass.json"),"utf8"));
  expect(pending.threads.private).toHaveLength(1);
  w.appendLines(pathOf(id),appendNotes(full,[{line:newFact}],date).slice(full.length));
  pass.responder(async()=>JSON.stringify([{fact:newFact,quote:newFact}]));
  pass.restart();
  await pass.flush();
  pass.end();
  expect(raw(id).split(newFact)).toHaveLength(2);
  expect(pass.calls).toHaveLength(1);
});

it("unreadable cloud placeholder is skipped by sync while the other PC has a real file", () => {
  const {a,b,left,right,converge} = pair("placeholder");
  w.writeMemoryFile(a,full);
  converge();
  const file = pathOf(a);
  w.writeMemoryFile(a,full+"- New rule\n");
  const read = fs.readFileSync;
  let offline = true;
  // SAFETY: the wrapper passes every other call through.
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
    if (offline && args[0] === file) throw Object.assign(new Error("unavailable"), { code:"EIO" });
    return read(...args);
  }) as typeof read);
  expect(left()["MEMORY.md"]).toBe("skipped");
  right();
  expect(raw(b)===full).toBe(true);
  offline = false;
  expect(raw(a).endsWith("- New rule\n")).toBe(true);
});

it("an edit of the same file while generating that leaves no final newline survives an append",async()=>{
  const id = "during", text = full+"- Quartz is packed in linen";
  w.writeMemoryFile(id,full);
  const pass = rig(id);
  await pass.say(newFact,undefined,()=>w.writeMemoryFile(id,text));
  pass.end();
  expect(raw(id)).toBe(text);
  expect(evidence(id).split("\n- "+newFact)).toHaveLength(2);
  expect(pass.receipts).toHaveLength(1);
});

it("in-place addition in the same pin interval is carried across",async()=>{
  const id = "pinned-in-place", file = pathOf(id);
  const before = full + older + "\n";
  w.writeMemoryFile(id,before);
  const atomicSave = atomic.writeFileAtomic;
  let wrote = false;
  vi.spyOn(atomic,"writeFileAtomic").mockImplementation((destination,...args) => {
    if (!wrote && destination === file) {
      wrote = true;
      fs.appendFileSync(file,"- Quartz deliveries go to the garden\n");
    }
    atomicSave(destination,...args);
  });
  const pass = rig(id);
  await pass.say(newFact,older);
  pass.end();
  expect(wrote).toBe(true);
  expect(raw(id).includes("Quartz")).toBe(true);
  expect(raw(id).includes(newFact)).toBe(true);
  expect(pass.receipts).toHaveLength(1);
});

it.each([true,false])("concurrent additions across the pointer boundary, modern publishes first = %s",async modernFirst=>{
  const old = await prior();
  const {a,b,left,right,converge} = pair("concurrent-"+modernFirst);
  w.writeMemoryFile(a,filler(199));
  converge();
  const modern = rig(a), legacy = rig(b,old);
  const second = "Quartz deliveries go to the garden";
  await Promise.all([modern.say(newFact),legacy.say(second)]);
  modern.end();
  legacy.end();
  expect(modern.receipts).toHaveLength(1);
  expect(legacy.receipts).toHaveLength(1);
  const sequence = modernFirst ? [left,right,left,right] : [right,left,right,left];
  for (const sync of sequence) sync();
  converge();
  for (const id of [a,b]) for (const fact of [newFact,second]) expect(evidence(id).includes(fact)).toBe(true);
});

