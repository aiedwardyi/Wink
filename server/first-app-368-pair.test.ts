import { expect, it } from "vitest";

import { appMakerId, makeLine } from "../shared/app-maker.ts";
import { engines, firstApp, ideas } from "./testing/first-app.ts";

const app = firstApp();

it("two active app builds can finish in reverse order without trading pages", async () => {
  const prepare = async (engine: typeof engines[number]) => {
    const chat = await app.chat(engine);
    await chat.send(makeLine.en, { sendId: appMakerId() });
    const { cardId } = await chat.offer();
    await chat.send(ideas[0]!, { cardId });
    const build = await chat.build();
    return { chat, build };
  };
  const [a, b] = await Promise.all([prepare(engines[0]), prepare(engines[1])]);
  await Promise.all([a.build.write(16), b.build.write(18)]);
  await Promise.all([a.build.review(), b.build.review()]);
  await b.build.finish();
  expect((await a.chat.rows()).some(row => row.text?.includes("Try Add cup"))).toBe(false);
  await a.build.finish();
  for (const [mine, other] of [[a, b], [b, a]]) {
    const final = (await mine.chat.rows()).find(row => row.text?.includes("Try Add cup"));
    expect(final?.text).toContain(mine.chat.id);
    expect(final?.text).not.toContain(other.chat.id);
  }
}, 60_000);
