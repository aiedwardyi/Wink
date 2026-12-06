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

  it("numbers later rows with the same email part, nicknames included", () => {
    const names = emailNames(engine([account("a"), account("b"), account("c", { nickname: "wonikyi 2", name: "wonikyi 2" }), account("d")]),
      signedIn({ a: "wonikyi@one.test", b: "Wonikyi@two.test", c: "x@y.test", d: "wonikyi@one.test" }));
    expect([names.get("a"), names.get("b"), names.get("d")]).toEqual(["wonikyi", "Wonikyi 3", "wonikyi 4"]);
  });

  it("gives a nicknamed row the name it gets once its nickname is cleared", () => {
    const names = emailNames(engine([account("a", { nickname: "Studio", name: "Studio" }), account("b")]), signedIn({ a: "same@x.test", b: "same@x.test" }));
    expect(names.get("b")).toBe("same");
    expect(names.get("a"), "first in board order once cleared").toBe("same");
  });

  it("keeps the board name with no email known", () => {
    const rows = [account("a"), account("b", { signIn: "signed-out" }), account("c", { signIn: "unknown" }), account("d", { credit: true }), account("e"), account("f"), account("g")];
    const names = emailNames(engine(rows, { duplicates: ["e"] }),
      [...signedIn({ a: "Wonik Yi", b: "b@x.test", c: "c@x.test", d: "d@x.test", e: "e@x.test", f: undefined }), ...signedIn({ g: "g@x.test" }, false)]);
    expect([...names]).toEqual([]);
  });

  it("names only engines that take nicknames", () => {
    expect(emailNames(engine([account("a")], { engine: "gemini" }), signedIn({ a: "a@x.test" })).size).toBe(0);
    expect(emailNames(engine([account("a")], { engine: "grok" }), signedIn({ a: "a@x.test" })).get("a")).toBe("a");
  });
});
