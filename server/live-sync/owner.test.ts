import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { GoogleAccount } from "../google-account.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import { keepSignedIn, ownerMark } from "./owner.ts";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) removeTestData(dir); });

const CLIENT = { id: "client", secret: "secret" };
const session = (sub: string) => ({ refreshToken: "refresh", sub, email: `${sub}@example.invalid` });

function pc() {
  const dir = mkdtempSync(join(testHome(), "signed-in-"));
  roots.push(dir);
  return { dir, kept: () => { try { return readFileSync(join(dir, "signed-in.json"), "utf8"); } catch { return null; } } };
}

it("keeps on disk who is signed in, through a switch, a refusal by Google and a sign-out", async () => {
  const { dir, kept } = pc();
  const account = new GoogleAccount(CLIENT, null, { fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }), log: () => {} });
  keepSignedIn(dir, account);
  expect(kept()).toBeNull();
  for (const sub of ["owner-1", "owner-2"]) {
    account.setSession(session(sub));
    expect(kept()).toBe(JSON.stringify({ owner: ownerMark(sub) }));
    expect(kept()).not.toContain(sub);
  }
  await expect(account.getAccessToken()).rejects.toThrow("needs-sign-in");
  expect(kept()).toBe('{"owner":null}');
  account.setSession(session("owner-1"));
  expect(kept()).toBe(JSON.stringify({ owner: ownerMark("owner-1") }));
  account.setSession(null);
  expect(kept()).toBe('{"owner":null}');
});

it("leaves the word of the last run alone until this one knows who is signed in", () => {
  const { dir, kept } = pc();
  keepSignedIn(dir, new GoogleAccount(CLIENT, session("owner-1"), { log: () => {} }));
  const before = kept();
  const account = new GoogleAccount(CLIENT, null, { awaitSession: true, log: () => {} });
  keepSignedIn(dir, account);
  expect(kept()).toBe(before);
  account.setSession(null);
  expect(kept()).toBe('{"owner":null}');
});
