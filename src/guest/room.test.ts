// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisitorFrame, VisitorLine, VisitorState } from "../../shared/visitors";
import { DoorError } from "./door";
import { rowsOf } from "./feed";
import { type GuestDoor, QUIET_MS, Room, takeFiles } from "./room";
import type { Unsent } from "./seat";

const ME = "visitor-1";
const state: VisitorState = { me: { id: ME, name: "Kim" }, group: "Menu", host: "Eddie", people: [], bots: [], working: [] };
const line = (seq: number, text = `line ${seq}`, author = "eddie"): VisitorLine =>
  ({ id: `l${seq}`, seq, at: Date.now(), author: { kind: "person", id: author, name: author }, text });
const open = (...lines: VisitorLine[]) => ({ kind: "open", state, lines, more: false, reset: false }) satisfies VisitorFrame;

interface Stream { after?: number; beat: () => void; take: (frame: VisitorFrame) => void; end: () => void; cut: () => boolean }

class FakeDoor implements GuestDoor {
  streams: Stream[] = [];
  refuse: DoorError | null = null;
  sends: { sendId: string; text: string; fileIds?: string[] }[] = [];
  answers: ((line: { sendId: string; text: string }) => Promise<VisitorLine>)[] = [];
  stream(after: number | undefined, signal: AbortSignal, beat: () => void, take: (frame: VisitorFrame) => void) {
    return new Promise<void>((resolve, reject) => {
      this.streams.push({ after, beat, take, end: resolve, cut: () => signal.aborted });
      if (this.refuse) return reject(this.refuse);
      signal.addEventListener("abort", () => reject(new DoorError("away")));
    });
  }
  async send(sent: { sendId: string; text: string }) {
    this.sends.push(sent);
    return (this.answers.shift() ?? (async () => line(100 + this.sends.length, sent.text, ME)))(sent);
  }
  older: GuestDoor["older"] = async () => ({ lines: [], more: false });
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
const rows = (room: Room) => rowsOf(room.now().feed, room.now().out, room.rows).filter((row) => row.kind !== "day");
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
  it("says what is wrong and keeps the good ones", () => {
    expect(takeFiles([], [file("run.exe", "application/x-msdownload"), file("a.png", "image/png")])).toMatchObject({ files: [{ name: "a.png" }], problem: { key: "wrongType" } });
    expect(takeFiles([], [file("a.svg", "image/svg+xml")]).problem?.key).toBe("wrongType");
    expect(takeFiles([], [file("big.png", "image/png", 26 * 1024 * 1024)]).problem?.key).toBe("tooBig");
    expect(takeFiles([], Array.from({ length: 11 }, (_, i) => file(`${i}.png`, "image/png")))).toMatchObject({ files: { length: 10 }, problem: { key: "tooMany" } });
  });
});
