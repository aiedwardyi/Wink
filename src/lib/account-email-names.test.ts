import { describe, expect, it } from "vitest";
import { emailNames } from "./account-email-names";
import type { UsageBoardAccount, UsageBoardEngine } from "./usage-board";

const account = (id: string, patch: Partial<UsageBoardAccount> = {}): UsageBoardAccount => ({
  id, number: 1, nickname: null, name: "Claude 1", main: false, signIn: "ready", coverage: "unknown", windows: [], observedAt: null,
  history: { fine: [], coarse: [] }, bots: [], workers: null, ...patch,
});
const engine = (accounts: UsageBoardAccount[], patch: Partial<UsageBoardEngine> = {}): UsageBoardEngine =>
  ({ engine: "claude", base: "a", mainId: "a", accounts, events: [], ...patch });
const signedIn = (emails: Record<string, string | undefined>, authenticated = true) =>
  Object.entries(emails).map(([instanceId, email]) => ({ instanceId, snapshot: { authenticated, account: email } }));

describe("emailNames", () => {
  it("names a row without a nickname by its email's part before @", () => {
    expect(emailNames(engine([account("a")]), signedIn({ a: "wonikyi@example.test" })).get("a")).toBe("wonikyi");
  });

  it("gives each row sharing an email part its slot number", () => {
    const names = emailNames(engine([account("a", { number: 1 }), account("b", { number: 4 }), account("c", { number: 2 }), account("d", { number: 3 })]),
      signedIn({ a: "wonikyi@one.test", b: "Wonikyi@two.test", c: "x@y.test", d: "wonikyi@one.test" }));
    expect([names.get("a"), names.get("b"), names.get("c"), names.get("d")]).toEqual(["wonikyi 1", "Wonikyi 4", "x", "wonikyi 3"]);
  });

  it.each(["signed-out", "unknown"] as const)("keeps every other row's name when one is %s", (signIn) => {
    const rows = [account("a", { number: 1 }), account("b", { number: 2 }), account("c", { number: 3 })];
    const emails = { a: "dad@one.test", b: "dad@two.test", c: "dad@three.test" };
    expect([...emailNames(engine(rows), signedIn(emails))]).toEqual([["a", "dad 1"], ["b", "dad 2"], ["c", "dad 3"]]);
    rows[0]!.signIn = signIn;
    expect([...emailNames(engine(rows), signedIn(emails))]).toEqual([["b", "dad 2"], ["c", "dad 3"]]);
  });

  it.each(["signed-out", "signing-in", "unknown"] as const)("keeps the slot number when the other of two sharing a part is %s", (signIn) => {
    const rows = [account("a", { number: 1 }), account("b", { number: 2 })];
    const emails = { a: "dad@one.test", b: "dad@two.test" };
    expect([...emailNames(engine(rows), signedIn(emails))]).toEqual([["a", "dad 1"], ["b", "dad 2"]]);
    rows[0]!.signIn = signIn;
    const instances = [...signedIn({ a: emails.a }, false), ...signedIn({ b: emails.b })];
    expect([...emailNames(engine(rows), instances)], "b keeps its name; a's email is still known").toEqual([["b", "dad 2"]]);
  });

  it("steps around another row's nickname", () => {
    const rows = [account("a", { number: 1 }), account("b", { number: 2, nickname: "dad", name: "dad" }), account("c", { number: 3, nickname: "dad 1", name: "dad 1" })];
    expect(emailNames(engine(rows.slice(0, 2)), signedIn({ a: "dad@x.test" })).get("a")).toBe("dad 1");
    expect(emailNames(engine(rows), signedIn({ a: "dad@x.test" })).has("a"), "both taken: the board name").toBe(false);
  });

  it("gives a nicknamed row the name it gets once its nickname is cleared", () => {
    const names = emailNames(engine([account("a", { number: 1, nickname: "Studio", name: "Studio" }), account("b", { number: 2 })]), signedIn({ a: "same@x.test", b: "same@x.test" }));
    expect(names.get("b"), "a nickname does not rename other rows").toBe("same 2");
    expect(names.get("a")).toBe("same 1");
  });

  it("keeps the board name with no email known", () => {
    const rows = [account("a"), account("b", { signIn: "signed-out" }), account("c", { signIn: "unknown" }), account("d", { credit: true }), account("e"), account("f"), account("g")];
    const names = emailNames(engine(rows, { duplicates: ["e"] }),
      [...signedIn({ a: "Wonik Yi", b: "b@x.test", c: "c@x.test", d: "d@x.test", e: "e@x.test", f: undefined }), ...signedIn({ g: "g@x.test" }, false)]);
    expect([...names]).toEqual([]);
  });

  it("names only engines that take nicknames", () => {
    expect(emailNames(engine([account("a")], { engine: "gemini" }), signedIn({ a: "a@x.test" })).get("a")).toBe("a");
    expect(emailNames(engine([account("a")], { engine: "grok" }), signedIn({ a: "a@x.test" })).get("a")).toBe("a");
  });
});
