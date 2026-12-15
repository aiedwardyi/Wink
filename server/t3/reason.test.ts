import { expect, test } from "vitest";
// @ts-expect-error plain module
import { reason } from "./reason.mjs";

test("a logged failure names its cause", () => {
  expect(reason(new Error("T3 session closed"))).toBe("Error: T3 session closed");
  expect(reason(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) })))
    .toBe("TypeError: fetch failed (ECONNREFUSED)");
  expect(reason(new Error("T3 refused message.dispatch: OrchestratorProviderSelectionBusyError: wait for it")))
    .toContain("OrchestratorProviderSelectionBusyError");
  expect(reason(undefined)).toBe("Error");
});

test("a logged failure leaves out messages, keys, logins and addresses", () => {
  const texts = [
    'refused "my private message" now', "refused \"my private message", "failed\nmy private message",
    "login Bearer secret-value", "key sk-secret", "token ghp_secret", "from secret@example.com",
    "id 0123456789abcdef0123456789abcdef",
  ];
  for (const text of texts) expect(reason(new Error(text))).not.toMatch(/private|secret|0123456789/);
  expect(reason(new SyntaxError("Unexpected token 'm', my private message is not valid JSON"))).toBe("SyntaxError");
});
