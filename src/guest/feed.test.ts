import { describe, expect, it } from "vitest";
import type { VisitorLine, VisitorState } from "../../shared/visitors";
import { NO_FEED, rowsOf, takeFrame, takeOlder, takeOwn } from "./feed";

const state = { me: { id: "visitor-1", name: "Kim" }, group: "Menu", host: "Eddie", people: [], bots: [], working: [] } as unknown as VisitorState;
const line = (seq: number, author = "visitor-1", at = seq * 60_000): VisitorLine =>
  ({ id: `l${seq}`, seq, at, author: { kind: "person", id: author, name: author }, text: `line ${seq}` });
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => line(from + i));
const seqs = (feed: { lines: readonly VisitorLine[] }) => feed.lines.map((each) => each.seq);

describe("the lines a guest holds", () => {
  it("has each line once and in order after a stream opens again over lines it already has", () => {
    let feed = takeFrame(NO_FEED, { kind: "open", state, lines: lines(1, 5), more: false, reset: false });
    feed = takeFrame(feed, { kind: "line", line: line(7) });
    feed = takeFrame(feed, { kind: "line", line: line(7) });
    feed = takeFrame(feed, { kind: "open", state, lines: lines(5, 9), more: true, reset: false });
    expect(seqs(feed)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(feed.more).toBe(false);
    expect(feed.seen).toBe(9);
  });

  it("goes on from the newest line a stream brought, whatever else came in", () => {
    let feed = takeFrame(NO_FEED, { kind: "open", state, lines: lines(1, 3), more: true, reset: true });
    feed = takeOwn(feed, line(6));
    expect([feed.seen, seqs(feed)]).toEqual([3, [1, 2, 3, 6]]);
    // a picture landed: an old line comes again
    feed = takeFrame(feed, { kind: "line", line: line(2) });
    expect(feed.seen).toBe(3);
    feed = takeFrame(feed, { kind: "open", state, lines: [line(2), line(4), line(5), line(6)], more: true, reset: false });
    expect([feed.seen, seqs(feed)]).toEqual([6, [1, 2, 3, 4, 5, 6]]);
  });

  it("keeps the start of the page when a picture changes on a line still further back", () => {
    const first = takeFrame(NO_FEED, { kind: "open", state, lines: lines(15, 25), more: true, reset: true });
    const back = takeFrame(first, { kind: "open", state, lines: [line(2), line(26)], more: true, reset: false });
    expect(seqs(back)).toEqual(seqs({ lines: lines(15, 26) }));
    expect(seqs(takeFrame(back, { kind: "line", line: line(3) }))).toEqual(seqs(back));
    expect(seqs(takeOlder(back, { lines: lines(1, 14), more: false }))).toEqual(seqs({ lines: lines(1, 26) }));
  });

  it("puts a late line where it belongs", () => {
    const feed = takeFrame(takeFrame(NO_FEED, { kind: "open", state, lines: [line(1), line(4)], more: false, reset: false }), { kind: "line", line: line(3) });
    expect(seqs(feed)).toEqual([1, 3, 4]);
  });

  it("takes a line again in its place when its picture has landed", () => {
    const picture = { id: "f1", name: "a.png", type: "image/png", bytes: 9 };
    const before = takeFrame(NO_FEED, { kind: "open", state, lines: lines(1, 3), more: false, reset: false });
    const feed = takeFrame(before, { kind: "line", line: { ...line(2), files: [picture] } });
    expect(seqs(feed)).toEqual([1, 2, 3]);
    expect(feed.lines[1]!.files).toEqual([picture]);
  });

  it("starts over when the door says the gap was too long", () => {
    const before = takeFrame(NO_FEED, { kind: "open", state, lines: lines(1, 3), more: false, reset: false });
    const feed = takeFrame(before, { kind: "open", state, lines: lines(80, 82), more: true, reset: true });
    expect(seqs(feed)).toEqual([80, 81, 82]);
    expect(feed.more).toBe(true);
  });

  it("puts earlier lines before the ones it has", () => {
    const feed = takeOlder(takeFrame(NO_FEED, { kind: "open", state, lines: lines(51, 53), more: true, reset: false }), { lines: lines(48, 51), more: false });
    expect(seqs(feed)).toEqual([48, 49, 50, 51, 52, 53]);
    expect(feed.more).toBe(false);
  });

  it("marks a deleted file and leaves the others", () => {
    const withFiles = { ...line(1), files: [{ id: "a", name: "a.png", type: "image/png", bytes: 1 }, { id: "b", name: "b.png", type: "image/png", bytes: 1 }] };
    const feed = takeFrame(takeFrame(NO_FEED, { kind: "open", state, lines: [withFiles], more: false, reset: false }), { kind: "deleted", files: ["a"] });
    expect(feed.lines[0]!.files!.map((file) => Boolean(file.deleted))).toEqual([true, false]);
    expect(takeOwn(feed, withFiles).lines[0]!.files![0]!.deleted).toBe(true);
  });
});

describe("what stands under each other", () => {
  it("keeps the time above a join when the same person speaks again", () => {
    const joined = { ...state, joins: [{ personId: "p1", name: "Mina", at: 1, afterId: "l1" }] };
    const rows = rowsOf({ state: joined, more: false, lines: [line(1), line(2)] }, [], new Map());
    expect(rows.map((row) => row.kind)).toEqual(["day", "line", "join", "line"]);
    expect(rows[1]).toMatchObject({ last: true });
    expect(rows[3]).toMatchObject({ named: true });
  });

  it("brings each join in with the page holding the line above it", () => {
    const joins = [null, "l1", "l2"].map((afterId, i) => ({ personId: `p${i}`, name: "Lee", at: 1, afterId }));
    const feed = { state: { ...state, joins }, more: true, lines: [line(2)] };
    const placed = (view: typeof feed) => rowsOf(view, [], new Map()).map((row) => row.key);
    expect(placed(feed)).toEqual(["day-2", "l2", "join-p2"]);
    expect(placed({ ...feed, more: false, lines: [line(1), line(2)] })).toEqual(["join-p0", "day-1", "l1", "join-p1", "l2", "join-p2"]);
  });

  it("names a speaker where they start, and the time where they stop", () => {
    const feed = { state, more: false, lines: [line(1, "eddie"), line(2, "eddie"), line(3), line(4, "eddie")] };
    const rows = rowsOf(feed, [], new Map());
    expect(rows.map((row) => row.kind === "line" ? [row.named, row.last, row.own] : row.kind)).toEqual(["day", [true, false, false], [false, true, false], [true, true, true], [true, true, false]]);
  });

  it("begins a day with its own line", () => {
    const day = 86_400_000;
    const rows = rowsOf({ state, more: false, lines: [line(1, "eddie", day * 3), line(2, "eddie", day * 5)] }, [], new Map());
    expect(rows.map((row) => row.kind)).toEqual(["day", "line", "day", "line"]);
  });

  it("keeps the row a sent line had while it was on its way", () => {
    const item = { sendId: "send-1", text: "hi", files: [], at: 1 };
    expect(rowsOf({ state, more: false, lines: [] }, [item], new Map()).at(-1)!.key).toBe("send-1");
    expect(rowsOf({ state, more: false, lines: [line(1)] }, [], new Map([["l1", "send-1"]])).at(-1)!.key).toBe("send-1");
  });
});
