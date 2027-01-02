import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { CODEX_ASTRA, PREVIOUS_CODEX_ASTRA } from "../shared/replaced-models.ts";
import { chat, read, until } from "./testing/limit-wait-chat.ts";
import { astraRefusal } from "./testing/plan-failures.ts";

const current = CODEX_ASTRA.id;
const previous = PREVIOUS_CODEX_ASTRA.id;
const limit = JSON.stringify({ message: "You've hit your usage limit. Try again later.", codexErrorInfo: "usageLimitExceeded" });

it.each(["limit", "sign-out", "limit with Claude", "both refused"])("tries 6.2 once after a refusal with no account list (%s)", async reason => {
  const signedOut = reason === "sign-out";
  const both = reason === "both refused";
  const late = signedOut || reason === "limit";
  const h = await chat("codex", {
    astra: true, picked: current, pinned: late, availableCodex: true, codexLimit: true, codexSignedOut: signedOut,
    codexModels: ["gpt-6.2-sol", current], modelError: signedOut ? "" : limit,
    codexSlotModels: ["gpt-6.2-sol", previous], codexSlotList: late ? "late" : "unreadable", codexSlotRefusal: astraRefusal,
    codexSlotError: both ? JSON.stringify({ message: astraRefusal, codexErrorInfo: "modelNotFound" }) : undefined,
    ...(!late && { engines: ["deskCodex", "deskClaude"], errors: [] }),
  });
  const backup = h.codexSlot!;
  const release = () => writeFileSync(join(backup.home, "list-now"), "");
  const requests = () => read(join(backup.home, "requests")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line).model);
  const answered = async (count: number) => until(async () => {
    const rows = await h.rows();
    expect(rows.filter(row => row.text === "done from fake codex" || row.text === "hello from fake claude")
      .map(row => row.text)).toEqual(Array(count).fill(both ? "hello from fake claude" : "done from fake codex"));
    expect((await h.current()).busy).toBeFalsy();
    expect(await h.wait()).not.toBe("dispatching");
    expect(rows.filter(row => row.tool?.ok === false && !row.tool.usageWait?.account)).toEqual([]);
    if (!both) expect(JSON.parse(read(join(h.dir, "accounts.json"))).defaults?.deskCodex).toBe(backup.id);
  });
  try {
    await answered(1);
    expect(requests()).toEqual([current, previous]);
  } finally {
    if (late) release();
  }
  if (late) await h.refresh();
  for (const count of [2, 3]) {
    const before = requests().length;
    await h.say("message " + count);
    await answered(count);
    expect(requests().slice(before)).toEqual(both ? [] : [previous]);
  }
}, 90_000);
