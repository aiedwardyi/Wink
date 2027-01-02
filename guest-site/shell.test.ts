// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VISITOR_LINK_RE, VISITOR_PAGE } from "../shared/visitors";

const page = readFileSync(join(import.meta.dirname, "index.html"), "utf8");
const LABEL = "abcdefghijklmnop";
const PC = `https://${LABEL}.app.getwink.dev`;
const RELAY = "https://relay.app.getwink.dev/v1/links/harbor-cafe/k7";
const LINK = "/harbor-cafe-k7mq2x9p";
const THERE = `${PC}${VISITOR_PAGE}#harbor-cafe.k7mq2x9p`;
const away = "The PC behind this link is not answering. It may be asleep or off. This page comes back by itself.";

let answers: (() => Response)[];
let pcAnswers: boolean;
let asked: string[];
let gone: string[];

const answer = (status: number, body: unknown = {}) => () => Response.json(body, { status });
const online = answer(200, { label: LABEL, online: true });
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const words = () => document.querySelector(".door-words")!.textContent;

async function visit(path: string) {
  (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(`https://getwink.dev${path}`);
  await import("./main");
  await pass();
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  document.body.innerHTML = page.slice(page.indexOf("<main"), page.indexOf("</main>") + 7);
  answers = [online];
  pcAnswers = true;
  asked = [];
  gone = [];
  vi.spyOn(location, "replace").mockImplementation((url) => void gone.push(String(url)));
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    if (url.startsWith("https://relay.")) return (answers.length > 1 ? answers.shift()! : answers[0]!)();
    if (!pcAnswers) throw new TypeError("no answer");
    return new Response();
  });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("a short link's page", () => {
  it("tells the relay the name and two characters, and only the PC the rest", async () => {
    await visit(LINK);
    expect(asked).toEqual([RELAY, `${PC}${VISITOR_PAGE}`]);
    expect(gone).toEqual([THERE]);
    expect(VISITOR_LINK_RE.test("harbor-cafe.k7mq2x9p")).toBe(false);
    expect(JSON.stringify({ ...localStorage })).not.toContain("mq2x9p");
    await pass(60_000);
    expect(gone).toHaveLength(1);
  });

  it.each(["/harbor-cafe-k7mq2x9p#", "/harbor-cafe-k7mq2x9p#messages", "/harbor-cafe-k7mq2x9p?x=1", "/harbor-cafe-k7mq2x9p/", "/Harbor-Cafe-K7MQ2X9P", "/harbor-cafe-k7mq2x9p.", "/harbor-cafe-k7mq2x9p%20", "/harbor-cafe-k7mq2x9p로", "/harbor-cafe-k7mq2x9p?x=1#messages"])("goes to the same PC from %s", async (path) => {
    await visit(path);
    expect(gone).toEqual([THERE]);
  });

  it("says that the PC may be asleep or off, and goes there by itself when it is back", async () => {
    answers = [answer(200, { label: LABEL, online: false }), online];
    await visit(LINK);
    expect([words(), gone]).toEqual([away, []]);
    await pass(5_000);
    expect(gone).toEqual([THERE]);
  });

  it("stays while only the relay says the PC is there", async () => {
    pcAnswers = false;
    await visit(LINK);
    expect([words(), gone]).toEqual([away, []]);
    pcAnswers = true;
    await pass(5_000);
    expect(gone).toEqual([THERE]);
  });

  it.each([[404, "This link has ended. Ask for a new one."], [410, "Wink turned this link off. Ask the person who sent it to you."]])("goes nowhere after a %i", async (status, text) => {
    answers = [answer(status)];
    await visit(LINK);
    expect([words(), gone]).toEqual([text, []]);
    expect(document.querySelector(".wink-card")).not.toBeNull();
  });

  it.each([["an error", answer(503)], ["another page", () => new Response("<html>")], ["nothing", () => { throw new TypeError("no answer"); }]])("blames Wink, not the PC, when the relay gives %s, and goes on by itself", async (_what, broken) => {
    answers = [broken, online];
    await visit(LINK);
    expect([words(), gone]).toEqual(["Wink cannot be reached right now. This page tries again by itself.", []]);
    await pass(5_000);
    expect(gone).toEqual([THERE]);
  });

  it("lets a guest who was here in while the relay is full", async () => {
    answers = [answer(429)];
    await visit(LINK);
    expect([words(), gone]).toEqual(["Too many at once right now. This goes on by itself in a moment.", []]);
    localStorage.setItem("wink-guest-way:harbor-cafe.k7", LABEL);
    await pass(5_000);
    expect(gone).toEqual([THERE]);
  });

  it.each(["/harbor-cafe", "/harbor-cafe-k7mq2x", "/harbor-cafe#k7mq2x9p", "/garden-thursday/k7mq2x9p", "/harbor-cafe-k7mq2x9p/notes", "/privacy-k7mq2x9p", "/guest/k7mq2x9p", "/-k7mq2x9p"])("asks nobody about %s", async (path) => {
    await visit(path);
    expect([asked, gone]).toEqual([[], []]);
    expect(words()).toContain("This invitation link looks incomplete");
  });
});

it("allows no script or question but ours and no frame, and names no group in its card", () => {
  const policy = /Content-Security-Policy" content="([^"]*)"/.exec(page)![1];
  expect(policy).toBe("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src https://*.app.getwink.dev; base-uri 'none'; form-action 'none'; object-src 'none'");
  const card = (text: string) => [...text.matchAll(/<meta (?:property="og|name="twitter)[^>]*>/g)].map(([tag]) => tag);
  expect(card(page)).toEqual(card(readFileSync(join(import.meta.dirname, "../guest.html"), "utf8")));
});
