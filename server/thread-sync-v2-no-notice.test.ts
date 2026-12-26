import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { closeTwoPcs, HIGH, isNotice, LOW, meet, named, says, texts, twoPc, types, type TwoPc } from "./testing/two-pcs.ts";
import type { Message } from "./store.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

afterEach(closeTwoPcs);

function written(pc: TwoPc): number {
  const db = new DatabaseSync(join(pc.dataDir, "messages.db"), { readOnly: true });
  try {
    // SAFETY: json is the stored Message.
    return db.prepare("SELECT json FROM messages WHERE kind = 'activity'").all().filter((row) => isNotice(JSON.parse(String(row.json)) as Message)).length;
  } finally {
    db.close();
  }
}

async function pair() {
  const home = twoPc("home", LOW);
  const laptop = twoPc("laptop", HIGH);
  for (const pc of [home, laptop]) await pc.call("still");
  await types(home, "Start");
  await says(home, "Start answer");
  await meet(home, laptop);
  return { home, laptop };
}

describe("two PCs that wrote in one chat at once write no notice", () => {
  it("when both changed the same line", { timeout: 60_000 }, async () => {
    const { home, laptop } = await pair();
    const { rows } = await home.snapshot();
    const id = rows.find((row) => row.text === "Start")!.id;
    await home.call("patch", { id, patch: { text: "Start at home" } });
    await laptop.call("patch", { id, patch: { text: "Start on the laptop" } });
    await meet(home, laptop);
    expect(texts(await home.snapshot())).toEqual(texts(await laptop.snapshot()));
    expect([written(home), written(laptop)]).toEqual([0, 0]);
  });

  it("when Wink stopped before it looked for a line out of sight", { timeout: 60_000 }, async () => {
    const source = new URL("./thread-sync-v2.ts", import.meta.url).href;
    const stopped = twoPc("home", LOW, { preload: `import { ThreadSyncV2 } from "${source}"; ThreadSyncV2.prototype.unseen = async () => process.exit(94);` });
    const laptop = twoPc("laptop", HIGH);
    for (const pc of [stopped, laptop]) await pc.call("still");
    let sent = 0;
    const packets = async () => {
      const batch = await laptop.call<LivePacketBatch>("packets", { after: sent });
      sent += batch.packets.length;
      return batch;
    };
    await types(laptop, "Start");
    const mine = await types(laptop, "Mine");
    await stopped.call("ingest", { batch: await packets() });
    await stopped.call("branch", { id: mine.id, text: "Mine revised" });
    // a bot's own line below the first version keeps the two apart
    await laptop.call("append", { role: "bot", text: "Note", patch: { kind: "note" } });
    await types(laptop, "Theirs");
    await types(laptop, "Theirs too");
    await expect(stopped.call("ingest", { batch: await packets() })).rejects.toThrow("code 94");
    const home = twoPc("home", LOW, { dataDir: stopped.dataDir, folder: stopped.folder });
    await home.call("flush");
    await home.call("poll");
    const after = await home.snapshot();
    expect(texts(after)).toContain("Theirs");
    expect(after.logs.filter((line) => line.includes("no longer shows"))).toEqual(["chat sync v2: thread no longer shows 1 typed here (found after a restart, by laptop)"]);
    expect(written(home)).toBe(0);
    await home.call("restart");
    await home.call("poll");
    expect(named(await home.snapshot())).toBe(1);
    await home.close();
    const again = twoPc("home", LOW, { dataDir: stopped.dataDir, folder: stopped.folder });
    await again.call("poll");
    expect(named(await again.snapshot())).toBe(0);
  });
});
