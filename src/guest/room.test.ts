// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisitorFrame, VisitorLine, VisitorState } from "../../shared/visitors";
import { BUSY_MS, DoorError } from "./door";
import { rowsOf } from "./feed";
import { type GuestDoor, QUIET_MS, Room, takeFiles } from "./room";
import type { Unsent } from "./seat";

const ME = "visitor-1";
const state: VisitorState = { me: { id: ME, name: "Kim" }, group: "Menu", host: "Eddie", people: [], bots: [], working: [] };
const line = (seq: number, text = `line ${seq}`, author = "eddie"): VisitorLine =>
  ({ id: `l${seq}`, seq, at: Date.now(), author: { kind: "person", id: author, name: author }, text });
const open = (...lines: VisitorLine[]) => ({ kind: "open", state, lines, more: false, reset: false }) satisfies VisitorFrame;

interface Stream { after?: number; first?: number; beat: () => void; take: (frame: VisitorFrame) => void; end: () => void; cut: () => boolean }

class FakeDoor implements GuestDoor {
  streams: Stream[] = [];
  refuse: DoorError | null = null;
  sends: { sendId: string; text: string; fileIds?: string[] }[] = [];
  answers: ((line: { sendId: string; text: string }) => Promise<VisitorLine>)[] = [];
  stream(after: number | undefined, signal: AbortSignal, beat: () => void, take: (frame: VisitorFrame) => void, first?: number) {
    return new Promise<void>((resolve, reject) => {
      this.streams.push({ after, first, beat, take, end: resolve, cut: () => signal.aborted });
      if (this.refuse) return reject(this.refuse);
      signal.addEventListener("abort", () => reject(new DoorError("away")));
    });
  }
  async send(sent: { sendId: string; text: string }) {
    this.sends.push(sent);
    return (this.answers.shift() ?? (async () => line(100 + this.sends.length, sent.text, ME)))(sent);
  }
  older: GuestDoor["older"] = async () => ({ lines: [], more: false });
  reacts: { lineId: string; emoji: string; on: boolean }[] = [];
  react: GuestDoor["react"] = async (mark) => void this.reacts.push(mark);
  upload = async () => ({ id: "f", name: "f.png", type: "image/png", bytes: 1 });
  picture = async () => new Blob();
  open = async () => "";
  leave = async () => {};
  get last() {
    return this.streams.at(-1)!;
  }
}

let door: FakeDoor;
let stop: (() => void) | undefined;
const enter = (unsent?: Unsent[], keep?: (lines: Unsent[]) => void) => {
  const room = new Room(door, ME, unsent, keep);
  stop = room.start();
  return room;
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const texts = (room: Room) => room.now().feed.lines.map((each) => each.text);
const rows = (room: Room) => rowsOf(room.now().feed, room.now().out, room.rows).filter((row) => row.kind === "line" || row.kind === "out");
const drawn = (room: Room) => rows(room).map((row) => (row.kind === "line" ? row.line.text : `${row.item.text} (waiting)`));
const online = (yes: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(yes);
const show = (how: "hidden" | "visible") => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(how);
  document.dispatchEvent(new Event("visibilitychange"));
};
const silent = async () => { throw new DoorError("away"); };

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  door = new FakeDoor();
});
afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("reactions", () => {
  const by = (id: string) => ({ kind: "visitor" as const, id, name: id === ME ? "Kim" : "Lee" });
  const on = (room: Room, id = "l1") => (room.now().feed.marks?.get(id) ?? []).map((mark) => `${mark.emoji} ${mark.by.name}`);

  it("show at the tap, go out in order, and a second tap takes them back", async () => {
    const room = enter();
    door.last.take(open(line(1)));
    door.last.take({ kind: "marks", reset: true, lines: [{ id: "l1", marks: [{ emoji: "👍", by: by("visitor-2") }] }] });
    room.react("l1", "👍");
    expect(on(room)).toEqual(["👍 Lee", "👍 Kim"]);
    room.react("l1", "👍");
    expect(on(room)).toEqual(["👍 Lee"]);
    await pass(0);
    expect(door.reacts).toEqual([{ lineId: "l1", emoji: "👍", on: true }, { lineId: "l1", emoji: "👍", on: false }]);
  });

  it("go again when they did not arrive", async () => {
    const room = enter();
    door.last.take(open(line(1)));
    door.react = silent;
    room.react("l1", "🔥");
    expect(on(room)).toEqual(["🔥 Kim"]);
    await pass(0);
    expect(on(room)).toEqual([]);
    expect(room.now().ended).toBeFalsy();
  });

  it.each([
    ["none arrives", [false, false], ["👍 Lee"]],
    ["only the first arrives", [true, false], ["👍 Lee", "👍 Kim"]],
    ["only the second arrives", [false, true], ["👍 Lee"]],
    ["only the third arrives", [false, false, true], ["👍 Lee", "👍 Kim"]],
  ])("show what stands at the PC after quick taps, %s", async (_name, arrives, shown) => {
    const room = enter();
    door.last.take(open(line(1)));
    door.last.take({ kind: "marks", reset: true, lines: [{ id: "l1", marks: [{ emoji: "👍", by: by("visitor-2") }] }] });
    const answers = [...arrives];
    door.react = async () => { if (!answers.shift()) throw new DoorError("busy"); };
    for (const _ of arrives) room.react("l1", "👍");
    await pass(0);
    expect(answers).toEqual([]);
    expect(on(room)).toEqual(shown);
  });

  it.each([
    ["the first is saved, the second is not", [{ saved: true, answer: false }, { saved: false, answer: false }], ["👍 Lee", "👍 Kim"]],
    ["both are saved, the first is answered", [{ saved: true, answer: true }, { saved: true, answer: false }], ["👍 Lee"]],
  ])("show what the stream brought when an answer got lost, %s", async (_name, taps, shown) => {
    const room = enter();
    const marks = (mine: boolean): VisitorFrame => ({ kind: "marks", lines: [{ id: "l1", marks: ["visitor-2", ...(mine ? [ME] : [])].map((id) => ({ emoji: "👍", by: by(id) })) }] });
    door.last.take(open(line(1)));
    door.last.take(marks(false));
    const left = [...taps];
    door.react = async ({ on }) => {
      const { saved, answer } = left.shift()!;
      if (saved) door.last.take(marks(on));
      if (!answer) throw new DoorError("away");
    };
    for (const _ of taps) room.react("l1", "👍");
    await pass(0);
    expect(left).toEqual([]);
    expect(on(room)).toEqual(shown);
  });

  it.each([false, true])("keeps a removal while an older page loads, reconnect %s", async (reconnect) => {
    const room = enter();
    door.last.take({ ...open(line(2)), more: true });
    const marks = [{ emoji: "👍", by: by("visitor-2") }];
    door.older = async () => ({ lines: [line(1)], more: false, marks: [{ id: "l1", marks }] });
    const older = room.loadOlder();
    door.last.take({ kind: "marks", lines: [{ id: "l1", marks: [] }] });
    if (reconnect) {
      door.last.take(open());
      door.last.take({ kind: "marks", reset: true, lines: [] });
    }
    await older;
    expect(texts(room)).toEqual(["line 1", "line 2"]);
    expect(on(room)).toEqual([]);
  });

  it("stay when their line comes again, and are the door's own after a cut", async () => {
    const room = enter();
    door.last.take(open(line(4), line(5)));
    door.last.take({ kind: "marks", lines: [{ id: "l5", marks: [{ emoji: "👍", by: by("visitor-2") }] }] });
    door.last.take({ kind: "line", line: line(5, "again") });
    expect(on(room, "l5")).toEqual(["👍 Lee"]);
    door.last.end();
    await pass(1_000);
    expect(door.last).toMatchObject({ after: 5, first: 4 });
    door.last.take(open());
    door.last.take({ kind: "marks", reset: true, lines: [] });
    expect(on(room, "l5")).toEqual([]);
  });
});

describe("a stream that stops", () => {
  it("opens again after 40 quiet seconds, from the last line on", async () => {
    const room = enter();
    door.last.take(open(line(1), line(2)));
    await pass(QUIET_MS - 5_000);
    door.last.beat();
    await pass(QUIET_MS - 5_000);
    expect(door.streams).toHaveLength(1);
    await pass(8_000);
    expect(door.streams).toHaveLength(2);
    expect(door.last.after).toBe(2);
    door.last.take(open(line(2), line(3)));
    expect(texts(room)).toEqual(["line 1", "line 2", "line 3"]);
  });

  it.each([
    ["the page was asleep", () => { show("hidden"); vi.setSystemTime(Date.now() + 60_000); show("visible"); }],
    ["the net came back", () => window.dispatchEvent(new Event("online"))],
    ["the page came out of the browser's memory", () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))],
  ])("opens again at once when %s", async (_why, happens) => {
    enter();
    door.last.take(open(line(1)));
    happens();
    await pass(0);
    expect(door.streams[0]!.cut()).toBe(true);
    expect(door.streams).toHaveLength(2);
    expect(door.last.after).toBe(1);
  });

  it("goes on from what a stream brought, not from the guest's own line, which can be newer than one that was missed", async () => {
    const room = enter();
    door.last.take(open(line(1)));
    door.last.end();
    door.answers.push(async () => line(3, "mine", ME));
    room.send("mine");
    await pass(1_000);
    expect(texts(room)).toEqual(["line 1", "mine"]);
    expect(door.last.after).toBe(1);
    door.last.take(open(line(2), line(3, "mine", ME)));
    expect(texts(room)).toEqual(["line 1", "line 2", "mine"]);
  });

  it("asks for the newest page while no stream has brought a line, also when the guest's own is there already", async () => {
    const room = enter();
    room.send("first");
    await pass(0);
    expect(texts(room)).toEqual(["first"]);
    door.last.end();
    await pass(1_000);
    expect(door.last.after).toBeUndefined();
    door.last.take({ ...open(line(100), line(101, "first", ME)), more: true, reset: true });
    expect(texts(room)).toEqual(["line 100", "first"]);
    expect(room.now().feed.more).toBe(true);
  });

  it("puts older lines only in front of the page they were asked for", async () => {
    const room = enter();
    door.last.take({ ...open(line(3)), more: true });
    let bring!: (page: { lines: VisitorLine[]; more: boolean }) => void;
    door.older = () => new Promise((done) => { bring = done; });
    const asked = room.loadOlder();
    door.last.take({ ...open(line(205)), more: true, reset: true });
    bring({ lines: [line(1), line(2)], more: false });
    await asked;
    expect([texts(room), room.now().feed.more, room.now().older]).toEqual([["line 205"], true, false]);
  });

  it("takes nothing more from a stream it left", async () => {
    const room = enter();
    const first = door.last;
    first.take(open(line(1)));
    window.dispatchEvent(new Event("online"));
    await pass(0);
    first.take({ kind: "line", line: line(2) });
    expect(texts(room)).toEqual(["line 1"]);
  });

  it("names a full door, a lost net and a silent PC, each as what it is", async () => {
    const room = enter();
    door.last.take(open());
    door.refuse = new DoorError("busy");
    door.last.end();
    await pass(20_000);
    expect(room.now().link).toBe("busy");
    door.refuse = new DoorError("away");
    await pass(20_000);
    expect(room.now().link).toBe("away");
    online(false);
    await pass(1_000);
    expect(room.now().link).toBe("offline");
    online(true);
    door.refuse = null;
    window.dispatchEvent(new Event("online"));
    await pass(0);
    door.last.take(open());
    expect(room.now().link).toBe("live");
  });

  it("ends for good when the link has ended", async () => {
    const room = enter();
    door.last.take(open());
    door.refuse = new DoorError("ended");
    door.last.end();
    await pass(60_000);
    expect(room.now().ended).toBe("link");
    expect(door.streams).toHaveLength(2);
  });
});

describe("a line the guest sends", () => {
  it("shows at once and is there once when the stream brings it before the answer", async () => {
    const room = enter();
    door.last.take(open());
    let answer!: (line: VisitorLine) => void;
    door.answers.push(() => new Promise((resolve) => { answer = resolve; }));
    room.send("B, please");
    expect(room.now().out.map((item) => item.text)).toEqual(["B, please"]);
    await pass(0);
    const mine = line(5, "B, please", ME);
    door.last.take({ kind: "line", line: mine });
    expect(drawn(room)).toEqual(["B, please"]);
    answer(mine);
    await pass(0);
    expect(drawn(room)).toEqual(["B, please"]);
    expect(room.now().out).toEqual([]);
  });

  it("goes again with the same id when only the answer got lost", async () => {
    const room = enter();
    door.last.take(open());
    door.answers.push(silent);
    room.send("hello");
    await pass(0);
    expect(door.streams).toHaveLength(2);
    door.last.take(open());
    await pass(0);
    expect(door.sends).toHaveLength(2);
    expect(new Set(door.sends.map((sent) => sent.sendId)).size).toBe(1);
    expect(texts(room)).toEqual(["hello"]);
  });

  it("does not hold up words while a video is on its way, and goes with the video's own words", async () => {
    const room = enter();
    door.last.take(open());
    let up!: () => void;
    door.upload = () => new Promise((done) => { up = () => done({ id: "v", name: "a.mov", type: "video/quicktime", bytes: 1 }); });
    const clip = () => [{ name: "a.mov", type: "video/quicktime", bytes: 1, blob: new Blob(["x"]) }];
    room.send("look at this", clip());
    room.send("one more", clip());
    room.send("are you there?");
    room.send("hello?");
    await pass(0);
    expect(door.sends.map((sent) => sent.text)).toEqual(["are you there?", "hello?"]);
    up();
    await pass(0);
    expect(door.sends.at(-1)).toMatchObject({ text: "look at this", fileIds: ["v"] });
    up();
    await pass(0);
    expect(door.sends.map((sent) => sent.text)).toEqual(["are you there?", "hello?", "look at this", "one more"]);
    expect(room.now().out).toEqual([]);
  });

  it("waits by itself when it was too fast", async () => {
    const room = enter();
    door.last.take(open());
    door.answers.push(async () => { throw new DoorError("busy"); });
    room.send("one");
    room.send("two");
    await pass(0);
    expect(room.now().out.map((item) => Boolean(item.busy))).toEqual([true, false]);
    await pass(10_000);
    expect(door.sends.map((sent) => sent.text)).toEqual(["one", "one", "two"]);
    expect(room.now().out).toEqual([]);
    expect(door.streams).toHaveLength(1);
  });

  it("asks a stumbling door a few times and then says so, never in a storm", async () => {
    const room = enter();
    door.last.take(open());
    door.answers.push(...Array.from({ length: 50 }, () => silent));
    room.send("hello");
    await pass(0);
    door.last.take(open());
    await pass(60_000);
    expect(room.now().out[0]!.failed).toBe(true);
    expect(door.sends.length).toBeLessThan(8);
    expect(door.streams.length).toBeLessThan(5);
  });

  it("keeps its order behind a refused one, which can go again", async () => {
    const room = enter();
    door.last.take(open());
    door.answers.push(async () => { throw new DoorError("bad request"); });
    room.send("first");
    room.send("second");
    await pass(0);
    expect(room.now().out.map((item) => [item.text, item.failed])).toEqual([["first", true]]);
    room.retry(room.now().out[0]!.sendId);
    await pass(0);
    expect(room.now().out).toEqual([]);
  });
});

describe("a page the phone dropped", () => {
  it("sends what was still waiting, with the id it had", async () => {
    let kept: Unsent[] = [];
    door.refuse = new DoorError("away");
    enter([], (lines) => { kept = lines; }).send("on the way");
    expect(kept.map((each) => each.text)).toEqual(["on the way"]);
    stop!();
    door = new FakeDoor();
    const room = enter(kept, (lines) => { kept = lines; });
    expect(room.now().out.map((item) => item.text)).toEqual(["on the way"]);
    const id = kept[0]!.sendId;
    door.last.take(open());
    await pass(0);
    expect(door.sends.map((sent) => sent.sendId)).toEqual([id]);
    expect(kept).toEqual([]);
  });

  it("asks once more for a line that did arrive, by its id, and shows it once", async () => {
    const room = enter([{ sendId: "a", text: "ok", at: Date.now() }]);
    door.answers.push(async () => line(2, "ok", ME));
    door.last.take(open(line(2, "ok", ME)));
    expect(drawn(room)).toEqual(["ok"]);
    await pass(0);
    expect(door.sends.map((sent) => sent.sendId)).toEqual(["a"]);
    expect(drawn(room)).toEqual(["ok"]);
    expect(room.now().out).toEqual([]);
  });

  it.each([5_000, 60_000, 3_600_000])("sends the same words again, whatever the guest wrote %d ms before", async (before) => {
    let kept: Unsent[] = [{ sendId: "second", text: "OK", at: Date.now() }, { sendId: "third", text: "Thanks", at: Date.now() }];
    const room = enter(kept, (lines) => { kept = lines; });
    let answer!: (line: VisitorLine) => void;
    door.answers.push(() => new Promise((resolve) => { answer = resolve; }));
    door.last.take(open({ ...line(1, "OK", ME), at: Date.now() - before }, line(2, "And Friday?")));
    await pass(0);
    expect(kept.map((each) => each.sendId)).toEqual(["second", "third"]);
    answer(line(3, "OK", ME));
    await pass(0);
    expect(door.sends.map((sent) => sent.sendId)).toEqual(["second", "third"]);
    expect(drawn(room)).toEqual(["OK", "And Friday?", "OK", "Thanks"]);
    expect(new Set(rows(room).map((row) => row.key)).size).toBe(4);
    expect(kept).toEqual([]);
  });

  it("shows a line again that only looked arrived when it cannot go out", async () => {
    const room = enter([{ sendId: "second", text: "OK", at: Date.now() }]);
    door.answers.push(async () => { throw new DoorError("bad request"); });
    door.last.take(open(line(1, "OK", ME)));
    await pass(0);
    expect(drawn(room)).toEqual(["OK", "OK (waiting)"]);
    expect(room.now().out[0]!.failed).toBe(true);
    expect(new Set(rows(room).map((row) => row.key)).size).toBe(2);
  });

  const pdf = () => ({ name: "menu.pdf", type: "application/pdf", bytes: 3, blob: new Blob(["pdf"]) });

  it("releases the photo of a discarded line whose second file failed", async () => {
    const freed = vi.spyOn(URL, "revokeObjectURL");
    const room = enter();
    door.last.take(open());
    const png = { name: "f.png", type: "image/png", bytes: 1, blob: new Blob(["x"], { type: "image/png" }) };
    vi.spyOn(door, "upload").mockResolvedValueOnce(await door.upload()).mockRejectedValueOnce(new DoorError("type"));
    room.send("Menu", [png, pdf()]);
    await pass(0);
    const url = await room.pictures.get("files/f");
    const item = room.now().out[0]!;
    expect(item.failed).toBe(true);
    room.discard(item.sendId);
    await pass(0);
    expect(freed).toHaveBeenCalledWith(url);
  });

  it("releases the earlier picture when a copy takes its place", async () => {
    const freed = vi.spyOn(URL, "revokeObjectURL");
    const room = enter();
    const png = new Blob(["x"], { type: "image/png" });
    room.pictures.put("f", png);
    const url = await room.pictures.get("files/f");
    room.pictures.put("f", png);
    await pass(0);
    expect(freed).toHaveBeenCalledWith(url);
  });

  it("refreshes pictures only on lines still on the page", () => {
    const room = enter();
    const layout = { ...line(20), author: { kind: "bot" as const, id: "b", name: "Wink" } };
    const file = { id: "f", name: "layout.png", type: "image/png", bytes: 1 };
    door.last.take({ ...open(layout), more: true });
    door.last.take({ ...open(line(21)), pictures: { 1: [file], 20: [file] } });
    expect(room.now().feed.lines).toEqual([{ ...layout, files: [file] }, expect.objectContaining({ seq: 21 })]);
    door.last.take({ ...open(), pictures: {} });
    expect(room.now().feed.lines[0]!.files).toBeUndefined();
    expect(room.now().feed.deleted?.has("f")).toBe(true);
  });

  it.each(["line", "open"])("releases a picture when a bot's line comes back without its link on %s", async (kind) => {
    const freed = vi.spyOn(URL, "revokeObjectURL");
    const room = enter();
    const layout = { ...line(1), author: { kind: "bot" as const, id: "b", name: "Wink" } };
    const file = { id: "f", name: "layout.png", type: "image/png", bytes: 1 };
    door.last.take(open({ ...layout, files: [file] }));
    room.pictures.put("f", new Blob(["x"], { type: "image/png" }));
    const url = await room.pictures.get("files/f");
    door.last.take(kind === "open" ? open(layout) : { kind: "line", line: layout });
    await pass(0);
    expect(freed).toHaveBeenCalledWith(url);
    expect(room.now().feed.deleted?.has("f")).toBe(true);
  });

  it("releases a deleted picture even if the answer was still coming in", async () => {
    const freed = vi.spyOn(URL, "revokeObjectURL");
    const room = enter();
    door.last.take(open(line(1)));
    door.picture = async () => new Blob(["x"], { type: "image/png" });
    const url = room.pictures.get("files/f");
    door.last.take({ kind: "deleted", files: ["f"] });
    expect(freed).toHaveBeenCalledWith(await url);
  });

  it("keeps a refused line and its recovery copy while the next send is in flight", async () => {
    let kept: Unsent[] = [];
    const room = enter([], (lines) => { kept = lines; });
    door.last.take(open());
    let accept!: (posted: VisitorLine) => void;
    door.answers.push(async () => { throw new DoorError("busy"); }, () => new Promise((resolve) => { accept = resolve; }));
    room.send("Draft agenda");
    await pass(0);
    const { sendId } = kept[0]!;
    expect(room.now().out[0]!.busy).toBe(true);
    await pass(BUSY_MS);
    expect(door.sends.map((post) => post.sendId)).toEqual([sendId, sendId]);
    expect(room.now().out[0]!.busy).toBeFalsy();
    room.discard(sendId);
    expect(kept.map((post) => post.sendId)).toEqual([sendId]);
    accept(line(1, "Draft agenda", ME));
    await pass(0);
    expect(kept).toEqual([]);
    expect(drawn(room)).toEqual(["Draft agenda"]);
  });

  it("goes on with the next line when the guest takes back a file the PC keeps turning away", async () => {
    const room = enter();
    door.last.take(open());
    door.upload = async () => { throw new DoorError("busy"); };
    room.send("", [pdf()]);
    room.send("hello");
    await pass(20_000);
    expect(door.sends).toEqual([]);
    room.discard(room.now().out[0]!.sendId);
    await pass(5_000);
    expect(door.sends.map((sent) => sent.text)).toEqual(["hello"]);
  });

  it("keeps the words of a line whose file was not up yet, with the file's name", async () => {
    let kept: Unsent[] = [];
    door.upload = async () => { throw new DoorError("away"); };
    enter([], (lines) => { kept = lines; }).send("Our menu", [pdf()]);
    await pass(0);
    expect(kept).toEqual([{ sendId: expect.any(String), text: "Our menu", at: Date.now(), lost: ["menu.pdf"] }]);
  });

  it("sends a line whose files were all up, with the files it had", async () => {
    let kept: Unsent[] = [];
    door.answers.push(silent);
    enter([], (lines) => { kept = lines; }).send("Our menu", [pdf()]);
    await pass(0);
    stop!();
    const [sent] = door.sends;
    door = new FakeDoor();
    door.upload = async () => { throw new Error("sent up twice"); };
    const room = enter(kept);
    door.last.take(open());
    await pass(0);
    expect(door.sends).toEqual([{ sendId: sent!.sendId, text: "Our menu", fileIds: ["f"] }]);
    expect(room.now().out).toEqual([]);
  });
});

describe("files a guest picks", () => {
  const file = (name: string, type: string, bytes = 10) => Object.defineProperty(new File(["x"], name, { type }), "size", { value: bytes });
  it("takes photos and PDFs, also when the phone gives no type", () => {
    const { files, problem } = takeFiles([], [file("a.JPG", ""), file("b.pdf", "application/pdf")]);
    expect(files.map((each) => each.type)).toEqual(["image/jpeg", "application/pdf"]);
    expect(problem).toBeUndefined();
  });
  it.each(["application/octet-stream", "binary/octet-stream"])("takes a file the phone calls %s by its ending", (type) => {
    const picked = ["photo.jpg", "IMG_2.JPG", "사진.png", "clip.mp4", "IMG_1.MOV", "paper.pdf"].map((name) => file(name, type));
    expect(takeFiles([], picked)).toMatchObject({ files: ["image/jpeg", "image/jpeg", "image/png", "video/mp4", "video/quicktime", "application/pdf"].map((each) => ({ type: each })) });
    expect(takeFiles([], [file("big.png", type, 26 * 1024 ** 2)]).problem).toEqual({ key: "tooBig", name: "big.png", max: 25 });
    for (const name of ["run.exe", "page.svg", "photo.jpg.exe", "photo"]) expect(takeFiles([], [file(name, type)])).toMatchObject({ files: [], problem: { key: "wrongType", name } });
  });
  it("still refuses a type that says something else than the ending", () => {
    for (const type of ["text/html", "application/x-msdownload", "image/heic"]) expect(takeFiles([], [file("photo.jpg", type)]).problem?.key).toBe("wrongType");
  });
  it("takes a phone's videos and sound, whatever the phone calls them", () => {
    const picked = [file("IMG_1.MOV", "video/quicktime", 400 * 1024 ** 2), file("a.3gp", "video/3gpp"), file("b.mkv", "video/x-matroska"), file("c.m4a", "audio/x-m4a"), file("d.mp3", "audio/mp3"), file("e.wav", "audio/x-wav"), file("f.mp4", ""), file("g.m4a", "")];
    expect(takeFiles([], picked)).toMatchObject({ files: ["video/quicktime", "video/mp4", "video/webm", "audio/mp4", "audio/mpeg", "audio/wav", "video/mp4", "audio/mp4"].map((type) => ({ type })) });
    expect(takeFiles([], [file("a.mov", "video/quicktime", 500 * 1024 ** 2 + 1)]).problem).toEqual({ key: "tooBig", name: "a.mov", max: 500 });
    expect(takeFiles([], [file("a.avi", "video/x-msvideo")]).problem?.key).toBe("wrongType");
    expect(takeFiles([], [file("a.mov", "text/html")]).problem?.key).toBe("wrongType");
  });
  it("says what is wrong and keeps the good ones", () => {
    expect(takeFiles([], [file("run.exe", "application/x-msdownload"), file("a.png", "image/png")])).toMatchObject({ files: [{ name: "a.png" }], problem: { key: "wrongType" } });
    expect(takeFiles([], [file("a.svg", "image/svg+xml")]).problem?.key).toBe("wrongType");
    expect(takeFiles([], [file("big.png", "image/png", 26 * 1024 * 1024)]).problem).toEqual({ key: "tooBig", name: "big.png", max: 25 });
    expect(takeFiles([], Array.from({ length: 11 }, (_, i) => file(`${i}.png`, "image/png")))).toMatchObject({ files: { length: 10 }, problem: { key: "tooMany" } });
  });
});
