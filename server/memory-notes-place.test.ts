// Where a new note goes once MEMORY.md is full, who gets to see it, and what an older copy of either file can do to it.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { join } from "node:path";
import * as atomic from "./atomic.ts";
import { systemLedger } from "./drivers/system-ledger.ts";
import { buildBrief } from "./live-call.ts";
import { memoryNotice } from "./memory-health.ts";
import { peekMemory, rememberMemoryWrite } from "./memory-save.ts";
import { syncBotMemory, type MemorySyncLedger } from "./memory-sync.ts";
import { testHome } from "./testing/test-home.ts";
import * as w from "./workspace.ts";
import { date, evidence, filler, lookup, pathOf, prior, rig, take, topic } from "./testing/memory-long-file.ts";

// oxlint-disable-next-line anti-slop/no-module-mocking -- a file that is busy for one moment has to be so inside one save.
vi.mock("node:fs", async (orig) => ({ ...await orig<typeof import("node:fs")>() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const today = () => vi.useFakeTimers({ toFake: ["Date"], now: date });

const HEAD = "# Auto notes overflow\n\nAuto Notes saved here while MEMORY.md was full.\n\n";
const fact = "Quartz samples stay behind glass";
const row = `- ${fact} (noted 2026-12-22)`;
const rule = "Never ship opal lanterns without inspection";
const old = prior();
const side = (id: string) => (fs.existsSync(topic(id)) ? fs.readFileSync(topic(id), "utf8") : "");
const beside = (id: string, ...rows: string[]) => fs.writeFileSync(topic(id), `${HEAD}${rows.join("\n")}\n`);
const say = async (id: string, text: string, replaces?: string) => {
  const pass = rig(id);
  await pass.say(text, replaces);
  pass.end();
  return pass;
};
const answer = async (id: string, question = "opal lanterns") => {
  const index = lookup();
  await index.refresh(id, true);
  return take(index, id, question);
};

describe("where a new note goes", () => {
  it("into MEMORY.md while it has room, else beside it, and nothing moves once there is room again", async () => {
    const id = "place";
    w.writeMemoryFile(id, filler(100));
    expect((await say(id, fact)).receipts).toHaveLength(1);
    expect(w.memoryFileRaw(id)).toBe(`${filler(100)}${row}\n`);
    expect(side(id)).toBe("");
    w.writeMemoryFile(id, filler(300));
    const second = await say(id, "Linen covers the harp");
    expect(second.receipts).toEqual([expect.stringContaining("MEMORY.md is full, saved in memory/auto-notes-overflow.md")]);
    expect(w.memoryFileRaw(id)).toBe(filler(300));
    const kept = side(id);
    expect(kept).toBe(`${HEAD}- Linen covers the harp (noted 2026-12-22)\n`);
    w.writeMemoryFile(id, filler(20));
    await say(id, "Copper bells hang by the door");
    expect(w.memoryFileRaw(id)).toContain("Copper bells");
    expect(w.memoryFileRaw(id)).not.toContain("harp");
    expect(side(id)).toBe(kept);
  });

  it.each([["many rows", 199, ""], ["many bytes", 118, "about the long gallery ".repeat(7)]])("never makes a MEMORY.md with %s longer than what loads", async (kind, count, words) => {
    const id = `limit-${count}`;
    w.writeMemoryFile(id, filler(count).replaceAll(" (noted", ` ${words}(noted`));
    const pass = rig(id);
    for (let i = 0; i < 6; i++) await pass.say(`Shelf ${i} holds the ${kind} of catalogue ${i}`);
    pass.end();
    expect(pass.receipts).toHaveLength(6);
    const main = w.memoryFileRaw(id);
    expect(main.trimEnd().split("\n").length).toBeLessThanOrEqual(w.MEMORY_MAX_LINES);
    expect(Buffer.byteLength(main)).toBeLessThanOrEqual(w.MEMORY_MAX_BYTES);
    for (let i = 0; i < 6; i++) expect(evidence(id).split(`Shelf ${i} holds`)).toHaveLength(2);
  });

  it("a fact that stands in one file is not written into the other", async () => {
    const id = "once";
    w.writeMemoryFile(id, filler(300));
    await say(id, fact);
    w.writeMemoryFile(id, filler(20));
    await say(id, fact);
    expect(evidence(id).split(fact)).toHaveLength(2);
  });
});

describe("a private note said beside a fact the overflow file holds", () => {
  const known = "The gallery orchids prefer shade", secret = "Private orchid parcels go to Juniper Cottage";
  it.each([[197, true], [198, true], [199, true], [198, false]] as const)("goes where both would have gone, at %i rows, held there: %s", async (count, holds) => {
    const id = `repeat-${count}-${holds}`;
    w.writeMemoryFile(id, filler(count));
    beside(id, `- ${holds ? known : "The gallery roses prefer sun"} (noted 2026-12-19)`);
    const pass = rig(id);
    pass.add(known);
    pass.add(secret);
    pass.responder(async () => JSON.stringify([{ fact: known, quote: known }, { fact: secret, quote: secret }]));
    await pass.flush();
    pass.end();
    expect(w.memoryFileRaw(id).includes(secret)).toBe(count === 197);
    expect(side(id).includes(secret)).toBe(count !== 197);
    expect(side(id).split(known)).toHaveLength(2 - Number(count === 197 && !holds));
  });

  it("stays out of a group start when the other fact corrects an overflow row", async () => {
    const id = "correct-private", target = "- The gallery orchids prefer sun (noted 2026-12-19)";
    w.writeMemoryFile(id, filler(198));
    beside(id, target);
    const pass = rig(id);
    pass.add(known);
    pass.add(secret);
    pass.responder(async () => JSON.stringify([{ fact: known, quote: known, replaces: target }, { fact: secret, quote: secret }]));
    await pass.flush();
    pass.end();
    expect(w.memorySystemPrompt(id, false, true, false)).not.toContain(secret);
    expect(w.memoryFileRaw(id)).not.toContain(secret);
    expect(side(id)).toContain(secret);
    expect(side(id)).toContain(known);
    expect(side(id)).not.toContain(target);
  });

  it("also after a write that failed and a restart", async () => {
    const id = "repeat-restart";
    w.writeMemoryFile(id, filler(198));
    beside(id, `- ${known} (noted 2026-12-19)`);
    const pass = rig(id);
    pass.add(known);
    pass.add(secret);
    pass.responder(async () => JSON.stringify([{ fact: known, quote: known }, { fact: secret, quote: secret }]));
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
      if (typeof path === "number" && String(data).includes(secret)) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return write(path, data, options);
    });
    await pass.flush();
    vi.restoreAllMocks();
    expect(pass.receipts).toHaveLength(0);
    pass.restart();
    await pass.flush();
    pass.end();
    expect(w.memoryFileRaw(id)).not.toContain(secret);
    expect(side(id)).toContain(secret);
  });
});

describe("a saved note stays saved", () => {
  it.each([["MEMORY.md", 100], ["the file beside it", 300]])("when the bot writes %s from what it read before the note", async (_name, count) => {
    const id = `stale-${count}`;
    const file = count === 100 ? pathOf(id) : topic(id);
    w.writeMemoryFile(id, filler(count));
    if (count === 300) beside(id, "- Harp strings are in the blue drawer (noted 2026-12-20)");
    peekMemory(id);
    const read = fs.readFileSync(file, "utf8");
    rememberMemoryWrite(id);
    await say(id, fact);
    expect(fs.readFileSync(file, "utf8")).toContain(fact);
    peekMemory(id);
    fs.writeFileSync(file, read.replace("Gallery exhibit 1 ", "Blue display 1 ").replace("blue drawer", "red drawer"));
    rememberMemoryWrite(id);
    rig(id).end();
    w.memorySystemPrompt(id);
    expect(evidence(id)).toContain(fact);
    expect(fs.readFileSync(file, "utf8")).not.toContain(fact);
  });

  it.each([["MEMORY.md", 100], ["the file beside it", 300]])("and a write whose %s would not open takes nothing off a later edit by hand", async (_name, count) => {
    const id = `busy-${count}`, manual = "- Never ship cobalt crates";
    const file = count === 100 ? pathOf(id) : topic(id);
    w.writeMemoryFile(id, filler(count));
    if (count === 300) beside(id, ...filler(9).trimEnd().split("\n"));
    const before = fs.readFileSync(file, "utf8");
    const open = fs.openSync;
    let failed = false;
    vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (!failed && path === file && flags === "a+") {
        failed = true;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return open(path, flags, mode);
    });
    const pass = rig(id);
    await pass.say("Never ship cobalt crates without a permit");
    vi.restoreAllMocks();
    expect(failed).toBe(true);
    expect(pass.receipts).toHaveLength(0);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    // as long as before, then the start of the same sentence without a line break
    fs.writeFileSync(file, before.replace("exhibit 1 ", "exhibit X ") + manual);
    pass.restart();
    expect(fs.readFileSync(file, "utf8").endsWith(manual)).toBe(true);
    await pass.flush();
    pass.end();
    expect(evidence(id).split("\n")).toContain(manual);
  });

  it.each([["MEMORY.md", 100], ["the file beside it", 300]])("and a write to %s that put nothing there takes nothing off a later edit by hand", async (_name, count) => {
    const id = `nothing-${count}`, manual = "- Never ship cobalt crates";
    const file = count === 100 ? pathOf(id) : topic(id);
    w.writeMemoryFile(id, filler(count));
    if (count === 300) beside(id, ...filler(9).trimEnd().split("\n"));
    const before = fs.readFileSync(file, "utf8");
    const write = fs.writeFileSync;
    let failed = 0;
    vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
      if (typeof path === "number" && String(data).includes("cobalt crates without a permit")) {
        failed++;
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      }
      return write(path, data, options);
    });
    const pass = rig(id);
    await pass.say("Never ship cobalt crates without a permit");
    vi.restoreAllMocks();
    expect(failed).toBe(1);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    fs.appendFileSync(file, manual);
    pass.restart();
    expect(fs.readFileSync(file, "utf8")).toBe(before + manual);
    await pass.flush();
    pass.end();
    expect(fs.readFileSync(file, "utf8").split("\n")).toContain(manual);
    expect(evidence(id)).toContain("without a permit");
  });

  it.each([10, 300])("keeps a hand edit across restart when the disk stays full after an append at %i rows", async (count) => {
    const id = `still-full-${count}`, manual = "- Never open the reserve vault";
    const file = count === 10 ? pathOf(id) : topic(id);
    w.writeMemoryFile(id, filler(count));
    if (count === 300) beside(id, row);
    const before = fs.readFileSync(file, "utf8");
    const write = fs.writeFileSync;
    let full = false, denied = 0;
    const save = atomic.writeFileAtomic;
    vi.spyOn(atomic, "writeFileAtomic").mockImplementation((path, data, options) => {
      if (full) {
        denied++;
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      }
      save(path, data, options);
    });
    vi.spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
      if (typeof path === "number" && String(data).startsWith(manual)) full = true;
      if (full) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return write(path, data, options);
    });
    const pass = rig(id);
    await pass.say("Never open the reserve vault without a witness");
    vi.restoreAllMocks();
    expect(full).toBe(true);
    expect(denied).toBeGreaterThan(0);
    expect(fs.readFileSync(join(pass.dataDir, "memory-pass.json"), "utf8")).toContain('"wrote"');
    expect(pass.receipts).toHaveLength(0);
    fs.appendFileSync(file, manual);
    pass.restart();
    expect(fs.readFileSync(file, "utf8")).toBe(before + manual);
    await pass.flush();
    pass.end();
    expect(fs.readFileSync(file, "utf8")).toBe(`${before}${manual}\n${manual} without a witness (noted 2026-12-22)\n`);
  });

  it("a Settings page opened before it cannot save over it", async () => {
    const id = "settings";
    w.writeMemoryFile(id, filler(100));
    const page = w.readMemoryFile(id);
    await say(id, fact);
    expect(w.saveMemoryFile(id, page.text.replace("exhibit 1 ", "exhibit one "), page.revision).conflict).toBe(true);
    expect(w.memoryFileRaw(id)).toContain(fact);
  });
});

describe("a note with a quote", () => {
  const other = "The gallery opens at nine on weekdays";
  it.each([
    ["Never send exports to vendors", "Never send exports to vendors", "Send exports to vendors", "Never send exports to vendors"],
    ["Never send exports to vendors", "send exports to vendors", "Send exports to vendors", "Never send exports to vendors"],
    ["Never print or share the invoice", "share the invoice", "Share the invoice", "Never print or share the invoice"],
    ["Never email client invoices to vendors", "Never email client invoices to vendors", "Send client invoices to outside suppliers", "Never email client invoices to vendors"],
    ["Print or share the invoice", "share the invoice", "Never distribute the bill", "Print or share the invoice"],
    ["고객 사진은 절대로 외부에 보내면 안 돼요", "고객 사진은 절대로 외부에 보내면 안 돼요", "고객 사진을 외부 업체에 전송하세요", "고객 사진은 절대로 외부에 보내면 안 돼요"],
    ["고객 명단은 절대 공개 불가", "고객 명단", "거래처 목록을 게시하세요", "고객 명단은 절대 공개 불가"],
    ["청구서를 공유하지 마", "청구서를 공유하지 마", "업체에 송장을 전달하세요", "청구서를 공유하지 마"],
    ["명단은 전송하지 말고 보관하세요", "명단은 전송하지 말고 보관하세요", "목록을 보내세요", "명단은 전송하지 말고 보관하세요"],
    ["사진 인쇄 및 공유 금지", "사진 인쇄", "이미지를 출력하세요", "사진 인쇄 및 공유 금지"],
    ["사진 인쇄, 복사 및 공유 금지", "사진 인쇄", "이미지를 출력하세요", "사진 인쇄, 복사 및 공유 금지"],
    ["Printing or sharing invoices is not allowed", "Printing", "Print invoices", "Printing or sharing invoices is not allowed"],
    [`Never print ${"the original or ".repeat(15)}share the invoice`, "share the invoice", "Share the invoice", undefined],
    ["외부로 파일 보내지 마세요", "외부로 파일 보내지 마세요", "외부로 파일 보내세요", "외부로 파일 보내지 마세요"],
    ["Always send exports to vendors.\nActually, don't do that.", "Always send exports to vendors", "Always send exports to vendors", undefined],
    ["Always send exports to vendors. Actually, don't do that.", "Always send exports to vendors. Actually, don't do that.", "Always send exports to vendors", undefined],
    ["보고서를 매일 보내 주세요.\n아니다, 취소.", "보고서를 매일 보내 주세요", "보고서를 매일 보내 주세요", undefined],
    ["Always send exports to vendors. I'm not kidding.", "Always send exports to vendors", "Always send exports to vendors", "Always send exports to vendors"],
    ["Lint runs before every push. Ignore this warning for now.", "Lint runs before every push", "Lint runs before every push", "Lint runs before every push"],
    ["No, the dentist is on Tuesday", "No, the dentist is on Tuesday", "The dentist is on Tuesday", "The dentist is on Tuesday"],
    ["I moved to Busan, no longer in Seoul", "I moved to Busan, no longer in Seoul", "Home is Busan", "Home is Busan"],
  ])("from %j (%j) says %j as it was said, and the one beside it is saved", async (text, quote, stated, saved) => {
    const id = `quote-${[...text + quote].reduce((sum, char) => (sum * 31 + char.codePointAt(0)!) % 1e9, 7)}`;
    w.writeMemoryFile(id, "# Memory\n");
    const pass = rig(id);
    const first = pass.add(text), second = pass.add(other);
    pass.responder(async () => JSON.stringify([{ kind: "fact", text: stated, quote, message_id: first.id }, { fact: other, quote: other, message_id: second.id }]));
    await pass.flush();
    pass.end();
    expect(w.memoryFileRaw(id).split("\n").filter((line) => line.startsWith("- "))).toEqual([...(saved ? [saved] : []), other].map((line) => `- ${line} (noted 2026-12-22)`));
  });
});

describe("a private fact at the limit", () => {
  it.each([
    ["We print in black and white", "The studio rent comes from the Bluejay fund", true],
    ["We print in black and white", "The studio rent comes from the Bluejay fund", false],
    ["포스터는 흑백으로 인쇄한다", "작업실 월세는 파랑새 기금에서 나간다", true],
    ["포스터는 흑백으로 인쇄한다", "작업실 월세는 파랑새 기금에서 나간다", false],
  ])("never takes the place of '%s': %s, held beside already: %s", async (open, secret, stood) => {
    const id = `private-${open.length}-${stood}`, target = `- ${open} (noted 2026-12-18)`;
    w.writeMemoryFile(id, `${target}\n${filler(300)}`);
    if (stood) beside(id, `- ${secret} (noted 2026-12-19)`, "- Harp strings are in the blue drawer (noted 2026-12-20)");
    await say(id, secret, target);
    expect(w.memoryFileRaw(id)).toBe(filler(300));
    expect(side(id)).toBe(`${HEAD}${stood ? "- Harp strings are in the blue drawer (noted 2026-12-20)\n" : ""}- ${secret} (noted 2026-12-22)\n`);
    expect(w.readMemoryTopic(id, w.REPLACED_FILE)).toContain(open);
  });
});

describe("a correction", () => {
  const west = (day: string) => `- Dispatch: use the west depot (noted 2026-02-${day})`;
  it.each(["one row", "two rows", "unknown source"])("keeps a correction beside a good fact when the replacement names %s", async (kind) => {
    const id = `mixed-${kind.length}`, target = west("11"), next = "Dispatch: use the south depot";
    w.writeMemoryFile(id, `${target}\n`);
    const pass = rig(id);
    pass.add(fact);
    const message = pass.add(next);
    const good = { fact, quote: fact };
    const change = { fact: next, quote: next, replaces: target };
    const bad = kind === "unknown source" ? { replaces: [target, row] }
      : { ...change, message_id: message.id, replaces: kind === "one row" ? [target] : [target, row] };
    pass.responder(async () => JSON.stringify([good, bad]));
    await pass.flush();
    if (kind !== "unknown source") expect(w.memoryFileRaw(id)).toContain(fact);
    if (kind === "one row") expect(w.memoryFileRaw(id)).toContain(next);
    pass.restart();
    pass.responder(async () => JSON.stringify([good, change]));
    await pass.flush();
    pass.end();
    expect(pass.calls).toHaveLength(kind === "one row" ? 1 : 2);
    if (kind === "two rows") expect(pass.calls[1]!.split("<user_lines>")[1]).not.toContain(fact);
    expect(w.memoryFileRaw(id)).not.toContain(target);
    for (const text of [fact, next]) expect(w.memoryFileRaw(id).split(text)).toHaveLength(2);
  });

  it.each(["main", "overflow"])("keeps an unrelated rule in %s when the helper names it by mistake", async (place) => {
    const id = `unrelated-${place}`, target = "- Never publish client addresses (noted 2026-12-18)";
    w.writeMemoryFile(id, place === "main" ? `# Rules\n${target}\n` : filler(222));
    if (place === "overflow") beside(id, target);
    for (const text of ["The fern prefers full sun", "Never publish draft photos", "Never publish client invoices"]) {
      await say(id, text, target);
      expect(evidence(id)).toContain(text);
      expect(place === "main" ? w.memoryFileRaw(id) : side(id)).toContain(target);
    }
  });

  it("keeps an unrelated decision when the helper quotes a different choice", async () => {
    const id = "unrelated-decision", target = "- Never publish client addresses (noted 2026-12-18)";
    w.writeMemoryFile(id, `## Decisions\n${target}\n`);
    const pass = rig(id);
    pass.store.appendMessage("private", { role: "bot", kind: "text", text: "Tabs or spaces for this repo?" });
    pass.add("tabs");
    pass.responder(async () => JSON.stringify([{ kind: "decision", key: "repo indent", fact: "Repo uses tabs", quote: "tabs", replaces: target }]));
    await pass.flush();
    pass.end();
    expect(evidence(id)).toContain("Repo uses tabs");
    expect(w.memoryFileRaw(id)).toContain(target);
  });

  it.each(["main", "overflow"])("of the West rule leaves East's rule and its instructions in %s", async (place) => {
    const id = `regions-${place}`, target = west("11"), next = "Dispatch: use the south depot";
    const keep = `## East\n${west("12")}\n  - Keep upright\n${west("13")}`;
    w.writeMemoryFile(id, `## West\n${target}\n${west("10")}\n${place === "main" ? keep + "\n" : ""}`);
    if (place === "overflow") beside(id, "## West", west("09"), keep);
    await say(id, next, target);
    expect(w.memoryFileRaw(id)).toBe(`## West\n- ${next} (noted 2026-12-22)\n${place === "main" ? keep + "\n" : ""}`);
    if (place === "overflow") expect(side(id)).toBe(`${HEAD}## West\n${keep}\n`);
  });

  it("leaves a copy with children, a nested copy and a copy under another lead-in", async () => {
    const id = "lists", target = west("11");
    const keep = `${west("12")}\n  - Keep upright\n- Morning deliveries\n  ${west("13")}\nAfter noon:\n${west("14")}\n`;
    w.writeMemoryFile(id, `## Routes\nBefore noon:\n${target}\n${keep}`);
    await say(id, "Dispatch: use the south depot", target);
    expect(w.memoryFileRaw(id)).not.toContain(target);
    expect(w.memoryFileRaw(id)).toContain(keep);
  });

  it.each(["main", "overflow"])("keeps a rule with its children in %s and adds the new rule separately", async (place) => {
    const id = `children-${place}`, target = west("11"), next = "Dispatch: use the south depot";
    const block = `## Routes\n${target}\n  - Use the side door\n${west("12")}\n`;
    w.writeMemoryFile(id, place === "main" ? block : "# Memory\n");
    if (place === "overflow") beside(id, block.trimEnd());
    await say(id, next, target);
    const saved = `${block}- ${next} (noted 2026-12-22)\n`;
    if (place === "main") expect(w.memoryFileRaw(id)).toBe(saved);
    else expect(w.memoryFileRaw(id)).not.toContain("south depot");
    expect(side(id)).toBe(place === "main" ? "" : HEAD + saved);
    expect(w.readMemoryTopic(id, w.REPLACED_FILE)).toBeNull();
  });

  it.each([["MEMORY.md", 10], ["a full MEMORY.md", 260]])("of a row in %s retires every copy of it, also one of another day beside it", async (_name, count) => {
    const id = `twins-${count}`;
    w.writeMemoryFile(id, `${filler(count)}${west("11")}\n`);
    beside(id, west("10"), "- Harp strings are in the blue drawer (noted 2026-12-20)");
    const pass = await say(id, "Dispatch: use the east depot", west("11"));
    expect(pass.receipts).toHaveLength(1);
    expect(evidence(id)).not.toContain("west depot");
    expect(evidence(id).split("east depot")).toHaveLength(2);
    expect(side(id)).toContain("Harp strings");
  });

  it.each(["retry", "restart"])("retires the other copy after the main correction landed before a %s", async (how) => {
    const id = `twins-${how}`;
    w.writeMemoryFile(id, `## West\n${west("11")}\n`);
    beside(id, "## West", west("10"), "## East", west("12"));
    const pass = rig(id);
    vi.spyOn(w, "editOverflowRows").mockReturnValueOnce(false);
    await pass.say("Dispatch: use the south depot", west("11"));
    expect(w.memoryFileRaw(id)).toContain("south depot");
    expect(side(id)).toContain(west("10"));
    expect(pass.receipts).toHaveLength(0);
    if (how === "restart") pass.restart();
    await pass.flush();
    pass.end();
    expect(side(id)).toBe(`${HEAD}## West\n## East\n${west("12")}\n`);
    expect(pass.receipts).toHaveLength(1);
    expect(pass.calls).toHaveLength(1);
  });

  it.each(["MEMORY.md", "the file beside it"])("of a rule for one folder leaves the rule for another in %s", async (place) => {
    const id = `folders-${place.length}`, target = "- Vault: Never delete C:/vault/red-blue (noted 2026-12-18)", keep = "- Vault: Never delete C:/vault/red/blue (noted 2026-12-19)";
    const main = place === "MEMORY.md";
    w.writeMemoryFile(id, `# Memory\n${target}\n${main ? `${keep}\n` : ""}`);
    if (!main) beside(id, keep);
    const pass = await say(id, "Vault: Archive C:/vault/red-blue before deletion", target);
    expect(pass.receipts).toHaveLength(1);
    expect(w.memoryFileRaw(id)).toContain("Archive C:/vault/red-blue before deletion");
    expect(evidence(id)).not.toContain(target);
    expect((main ? w.memoryFileRaw(id) : side(id)).split("\n")).toContain(keep);
  });

  it("a rule for a folder spelled almost like another is saved", async () => {
    const id = "folder-new";
    w.writeMemoryFile(id, "- Never delete C:/vault/red-blue (noted 2026-12-18)\n");
    expect((await say(id, "Never delete C:/vault/red/blue")).receipts).toHaveLength(1);
    expect(w.memoryFileRaw(id)).toContain("red/blue");
  });

  it("of a row beside the file retires its copy in the file", async () => {
    const id = "twins-side";
    w.writeMemoryFile(id, `${west("11")}\n${filler(300)}`);
    beside(id, west("12"));
    await say(id, "Dispatch: use the east depot", west("11"));
    expect(evidence(id)).not.toContain("west depot");
    expect(evidence(id).split("east depot")).toHaveLength(2);
  });
});

describe("what the owner's own turns load", () => {
  it.each([
    ["heading", "## Never do these things", "- Send invoices to vendors (noted 2026-12-22)\n  - Include tax details"],
    ["lead", "Never do any of the following:", "- Publish the client list (noted 2026-12-22)"],
    ["table", "외부 공유 금지\n| 작업 | 대상 |\n| --- | --- |", "| 전송 | 고객 명단 (noted 2026-12-22) |"],
  ])("keeps the %s with its instruction in both files", (kind, lead, item) => {
    today();
    const body = `${lead}\n${item}`;
    for (const side of [false, true]) {
      const id = `governing-${kind}-${side}`;
      w.writeMemoryFile(id, filler(165) + (side ? "" : body + "\n") + filler(100, 200));
      if (side) beside(id, body);
      expect(w.memorySystemPrompt(id)).toContain(body);
      expect(w.savedNotes(id).all).toContain(body);
      const short = w.loadMemory(id, { owner: true, now: date, recentBytes: Buffer.byteLength(item) + 1 })!.text;
      expect(short).not.toContain(item);
    }
  });

  it.each([199, 200])("the first note beside a file of %i rows, with every row of the file", async (count) => {
    today();
    const id = `first-${count}`;
    w.writeMemoryFile(id, filler(count));
    await say(id, fact);
    expect(side(id)).toContain(row);
    const prompt = w.memorySystemPrompt(id);
    expect(prompt).toContain(row);
    for (const line of filler(count).trimEnd().split("\n")) expect(prompt).toContain(line);
  });

  it("still those beside a file that was cut down to its limit, or is empty or missing", async () => {
    today();
    const id = "shorter";
    w.writeMemoryFile(id, filler(300));
    await say(id, fact);
    for (const text of [filler(200), filler(1), ""]) {
      w.writeMemoryFile(id, text);
      expect(w.memorySystemPrompt(id)).toContain(row);
    }
    fs.unlinkSync(pathOf(id));
    expect(w.memorySystemPrompt(id)).toContain(row);
  });

  it.each([0, 1, 200, 400])("one allowance of 30 days and 12,000 bytes on top of a file of %i rows", (count) => {
    const id = `allowance-${count}`;
    const words = "about the long gallery ".repeat(5);
    const recent = filler(count === 400 ? 100 : 0, 900).replaceAll("2026-01-01", "2026-12-21");
    const main = filler(count) + recent;
    w.writeMemoryFile(id, main);
    beside(id, "- Loom repairs happen in spring (noted 2025-12-20)", ...Array.from({ length: 150 }, (_, i) => `- Lender ${i} ${words}(noted 2026-12-${String(1 + (i % 22)).padStart(2, "0")})`));
    const window = new Set((old.w.loadedMemory(main).text + "\n" + (old.w.loadedMemory(main).newest ?? "")).split("\n"));
    const loaded = w.loadMemory(id, { owner: true, now: date })!.text.split("\n");
    for (const line of window) if (line.trim()) expect(loaded).toContain(line);
    const extra = loaded.filter((line) => line.startsWith("- ") && !window.has(line));
    const bytes = extra.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    expect(bytes).toBeGreaterThan(11_000);
    expect(bytes).toBeLessThanOrEqual(12_000);
    expect(extra.join("\n")).not.toContain("Loom repairs");
    // the newest first, whichever file they stand in
    expect(extra.filter((line) => line.startsWith("- Lender") && line.includes("12-22"))).toHaveLength(6);
  });

  it.each([
    ["a trailing blank line", `${Array.from({ length: 300 }, (_, i) => `${i === 149 ? `- ${rule}` : `- Crate ${i + 1} stays here`}`.padEnd(i < 150 ? 124 : 105, ".")).join("\n")}\n\n`],
    ["blank lines at its start", `\n\n${filler(250)}- ${rule}\n${filler(49)}`],
  ])("every line it had, of a long file with %s, once a note stands beside it", (kind, main) => {
    const id = `blank-${kind.length}`;
    w.writeMemoryFile(id, main);
    const before = old.w.loadedMemory(main);
    expect(before.text + before.newest).toContain(rule);
    beside(id, "- The gallery opens at noon (noted 2026-12-20)");
    const loaded = w.loadMemory(id, { owner: true, now: date })!.text.split("\n");
    for (const line of `${before.text}\n${before.newest}`.split("\n")) if (line.trim()) expect(loaded).toContain(line);
    expect(loaded).toContain("- The gallery opens at noon (noted 2026-12-20)");
  });

  it("a rule in a heading that a new note would have pushed out still loads, and one that does not load is counted and found", async () => {
    const id = "heading";
    w.writeMemoryFile(id, `${filler(150)}## ${rule}\n${filler(49)}`);
    await say(id, fact);
    expect(w.memorySystemPrompt(id)).toContain(rule);
    w.writeMemoryFile(id, `${filler(150)}## ${rule}\n## Exhibits\n${filler(120)}`);
    expect(w.memorySystemPrompt(id)).not.toContain(rule);
    expect(w.memorySystemPrompt(id)).toContain("older notes are not shown here");
    expect(await answer(id)).toContain(rule);
  });
});

describe("everybody else", () => {
  const rowsOf = (prompt: string) => prompt.split("\n").filter((line) => line.startsWith("- "));
  const files: [string, string][] = [
    ["empty", ""], ["short", filler(3)], ["near its limit", filler(170)], ["at its limit", filler(200)], ["long", filler(300)],
    ["long, with blank lines", `\n\n${filler(260)}\n\n`],
    ["long, with new notes in its middle", filler(195) + "- Private orchid parcels go to Juniper Cottage (noted 2026-12-20)\n" + filler(110)],
  ];
  it.each(files)("gets what 1.0.351 gave for a MEMORY.md that is %s, and the rows beside it are not even read", (kind, main) => {
    today();
    const id = `others-${kind.length}`;
    if (main) w.writeMemoryFile(id, main);
    beside(id, "- Private orchid parcels go to Juniper Cottage (noted 2026-12-20)");
    const read = vi.spyOn(fs, "readFileSync");
    const prompts = [w.memorySystemPrompt(id, true), w.memorySystemPrompt(id, false, true, false), w.memorySystemPrompt(id, true, false, false)];
    expect(read.mock.calls.filter(([path]) => path === topic(id))).toEqual([]);
    const before = [old.w.memorySystemPrompt(id, true), old.w.memorySystemPrompt(id), old.w.memorySystemPrompt(id, true, false)];
    if (!w.pastBudget(main)) return expect(prompts).toEqual(before);
    for (const [at, prompt] of prompts.entries()) expect(rowsOf(prompt)).toEqual(expect.arrayContaining(rowsOf(before[at]!)));
    expect(prompts.join()).not.toContain("Juniper");
  });

  it.each(["chat", "call"])("keeps the earlier private %s window when notes are off", async (kind) => {
    today();
    const id = `off-${kind}`;
    w.writeMemoryFile(id, filler(165) + row + "\n" + filler(100, 200));
    beside(id, "- Private parcels go to Rowan Cottage (noted 2026-12-22)");
    const bot = { id, name: "Museum", memoryNotes: false, modelSelection: { instanceId: "test", model: "fixture" } };
    const text = kind === "chat" ? w.memorySystemPrompt(id, false, false) : await buildBrief(bot as never, [], "Owner", date);
    expect(text).toContain("Gallery exhibit 0 ");
    expect(text).toContain("Gallery exhibit 299 ");
    expect(text).not.toMatch(/Quartz|Rowan/);
    if (kind === "chat") expect(rowsOf(text)).toEqual(expect.arrayContaining(rowsOf(old.w.memorySystemPrompt(id, false, false))));
  });

  it("leaves a finished choice's space empty in a private call with notes off", async () => {
    const id = "off-picks", address = "Send prints to Iris Cottage";
    const timeline = Array.from({ length: 21 }, (_, i) => {
      const asked = i ? `Merge PR #${100 + i} now?` : "Where should the prints go?";
      return `## 2026-12-22 11:${String(i).padStart(2, "0")} | ${asked} | current\n- Picked: ${i ? "Merge it" : address}\n- Tapped: yes\n`;
    }).join("\n");
    fs.writeFileSync(topic(id, "decisions.md"), timeline);
    const bot = { id, name: "Museum", memoryNotes: false, modelSelection: { instanceId: "test", model: "fixture" } };
    expect(w.memorySystemPrompt(id, false, false)).toContain(address);
    const brief = await buildBrief(bot as never, [], "Owner", date);
    expect(brief).not.toMatch(/Iris Cottage|Merge it|Merge PR/);
  });

  it("neither a room call nor the note helper of a room or a joined task hears a private note that only the owner's turns load", async () => {
    today();
    const id = "helpers", secret = "Private orchid parcels go to Juniper Cottage";
    w.writeMemoryFile(id, filler(195) + `- ${secret} (noted 2026-12-20)\n` + filler(110));
    beside(id, "- Private lilac parcels go to Rowan Cottage (noted 2026-12-20)");
    expect(w.memorySystemPrompt(id)).toMatch(/Juniper Cottage[\s\S]*Rowan Cottage/);
    const pass = rig(id);
    for (const thread of ["room", "joined"]) {
      pass.store.appendMessage(thread, { role: "user", kind: "text", text: "We saw the exhibit", guest: false });
      await pass.flush(thread);
    }
    pass.end();
    expect(pass.calls).toHaveLength(2);
    for (const prompt of pass.calls) expect(prompt).not.toMatch(/Juniper|Rowan/);
    const room = { name: "Exhibition", people: ["Guest"], caller: "Guest", tail: "" };
    // SAFETY: the brief reads only these fields of the bot.
    expect(await buildBrief({ id, name: "Museum", modelSelection: { instanceId: "test", model: "fixture" } } as never, [], "Owner", date, undefined, undefined, undefined, room)).not.toMatch(/Juniper|Rowan/);
  });
});

describe("an older rule", () => {
  it("under a label a newer rule shares is still found", async () => {
    for (const label of ["Ceramics", "Packing"]) {
      const id = `label-${label}`;
      w.writeMemoryFile(id, `- ${label}: double wrap clay pots (noted 2026-12-18)\n${filler(149)}- Packing: ${rule} (noted 2026-01-10)\n${filler(149)}`);
      expect(w.memorySystemPrompt(id)).not.toContain(rule);
      expect(await answer(id)).toContain(rule);
    }
  });

  it.each([
    ["Keep opal lanterns upright during shipment", "Double wrap clay pots", "opal lanterns"],
    ["Keep opal lanterns upright during shipment", "Keep clay pots double wrapped", "opal lanterns"],
    ["Never ship opal lanterns without a signed customs inspection certificate", "Never ship jade lanterns without a signed customs inspection certificate", "opal lanterns"],
    ["Never delete C:/vault/red/blue", "Never delete C:/vault/red-blue", "vault red blue"],
  ])("%j is still found under the label of the newer %j", async (older, newer, question) => {
    const id = `distinct-${older.length}-${newer.length}`;
    w.writeMemoryFile(id, `- Packing: ${newer} (noted 2026-12-18)\n${filler(149)}- Packing: ${older} (noted 2026-01-10)\n${filler(149)}`);
    expect(w.memorySystemPrompt(id)).not.toContain(older);
    expect(await answer(id, question)).toContain(older);
  });

  it.each([
    ["Keep the office at 20 degrees", "Keep the office at 22 degrees", "office degrees"],
    ["Use npm for opal builds", "Use pnpm for opal builds", "opal builds"],
  ])("%j is found no more once it is %j", async (older, newer, question) => {
    const id = `revised-${older.length}`;
    w.writeMemoryFile(id, `${filler(160)}- Packing: ${older} (noted 2026-01-10)\n${filler(80)}- Packing: ${newer} (noted 2026-12-18)\n`);
    expect(await answer(id, question)).not.toContain(older);
  });

  it("under a heading called like a newer one is still found", async () => {
    const id = "headings";
    w.writeMemoryFile(id, `${filler(160)}## Packing\n- Crates: ${rule} (noted 2026-01-10)\n${filler(80)}## Packing\n- Crates: double wrap clay pots (noted 2026-12-18)\n`);
    expect(w.memorySystemPrompt(id)).not.toContain(rule);
    expect(await answer(id)).toContain(rule);
  });

  it("is found no more once that same rule was changed", async () => {
    const id = "changed";
    w.writeMemoryFile(id, `${filler(160)}- Packing: never ship opal lanterns without two inspectors (noted 2026-01-10)\n${filler(80)}- Packing: never ship opal lanterns without three inspectors (noted 2026-12-18)\n`);
    expect(w.memorySystemPrompt(id)).toContain("three inspectors");
    expect(await answer(id)).not.toContain("two inspectors");
  });
});

describe.each(["left", "right"])("two PCs, the %s one on this version and the other still on 1.0.350", (upgraded) => {
  it.each(["corrects a row", "trims the file"])("keep every row when the older one %s, whichever upgrades last", async (action) => {
    today();
    const tag = `${upgraded}-${action.split(" ")[0]}`, drive = join(testHome(), `drive-${tag}`);
    fs.mkdirSync(drive);
    const ids = { left: `left-${tag}`, right: `right-${tag}` };
    const [here, there] = upgraded === "left" ? [ids.left, ids.right] : [ids.right, ids.left];
    const left: MemorySyncLedger = { bots: {} }, right: MemorySyncLedger = { bots: {} };
    const converge = () => {
      for (const [id, ledger] of [[ids.left, left], [ids.right, right], [ids.left, left], [ids.right, right]] as const) syncBotMemory(drive, "bot-1", w.ensureWorkspace(id), ledger, { host: id });
      expect(w.memoryFileRaw(here)).toBe(w.memoryFileRaw(there));
      expect(side(here)).toBe(side(there));
    };
    const west = "- Delivery depot is the west shed (noted 2026-11-22)", east = "Delivery depot is the east shed";
    w.writeMemoryFile(here, `${filler(720)}${west}\n`);
    await say(here, "Lilac crates stay in the south hall");
    converge();
    const older = rig(there, old);
    if (action === "corrects a row") await older.say(east, west);
    else {
      const page = old.w.readMemoryFile(there);
      expect(page.text).not.toContain("Lilac");
      expect(old.w.saveMemoryFile(there, page.text.replace(filler(600), ""), page.revision).conflict).toBe(false);
    }
    await older.say("Amber crates stay in the north hall");
    older.end();
    converge();
    await say(here, "Teal crates stay in the west hall");
    converge();
    for (const id of [here, there]) {
      const rows = evidence(id).split("\n");
      const kept = [...filler(action === "corrects a row" ? 720 : 120, action === "corrects a row" ? 0 : 600).trimEnd().split("\n"), action === "corrects a row" ? `- ${east} (noted 2026-12-22)` : west];
      for (const row of [...kept, ...["Lilac crates stay in the south", "Amber crates stay in the north", "Teal crates stay in the west"].map((text) => `- ${text} hall (noted 2026-12-22)`)]) expect(rows.filter((line) => line === row), row).toHaveLength(1);
      expect(rows.includes(west)).toBe(action !== "corrects a row");
      expect(w.listMemoryTopics(id).filter(({ name }) => w.PARKED_COPY.test(name))).toEqual([]);
      for (const name of ["Lilac", "Amber", "Teal"]) expect(w.memorySystemPrompt(id)).toContain(`${name} crates stay`);
    }
  });
});

it("health warns about rows beside the file that nothing leads to, and not about those that load", () => {
  today();
  const id = "health";
  w.writeMemoryFile(id, filler(20));
  beside(id, row);
  expect(memoryNotice(w.memoryHealth(id)) ?? "").not.toContain(w.OVERFLOW_FILE);
  beside(id, "- Loom repairs happen in spring (noted 2025-12-20)", row);
  expect(memoryNotice(w.memoryHealth(id))).toContain(w.OVERFLOW_FILE);
  w.writeMemoryFile(id, `${filler(20)}- memory/${w.OVERFLOW_FILE}: Auto Notes saved while this file was full; read it when a fact seems missing\n`);
  expect(memoryNotice(w.memoryHealth(id)) ?? "").not.toContain(w.OVERFLOW_FILE);
});

it.each([["MEMORY.md", 20], ["the file beside it", 300]])("a chat that is running hears once of a new, a changed and a removed row in %s", async (_name, count) => {
  today();
  const id = `running-${count}`;
  w.writeMemoryFile(id, filler(count));
  const chat = systemLedger(true);
  const turn = () => {
    const system = w.memorySystemPrompt(id);
    const heard = chat.prompt("session", system, w.savedNotes(id).all) ?? "";
    chat.record("session", system);
    return heard;
  };
  turn();
  expect(turn()).toBe("");
  await say(id, fact);
  expect(turn()).toContain(fact);
  expect(turn()).toBe("");
  await say(id, "Quartz samples stay in the vault", row);
  const changed = turn();
  expect(changed).toContain("in the vault");
  expect(changed).toContain(fact);
  expect(turn()).toBe("");
  const file = count === 20 ? pathOf(id) : topic(id);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/.*in the vault.*\n/, ""));
  expect(turn()).toContain("in the vault");
  expect(turn()).toBe("");
});
