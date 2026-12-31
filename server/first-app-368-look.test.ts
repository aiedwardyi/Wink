import { expect, it } from "vitest";

import { appMakerId, makeLine } from "../shared/app-maker.ts";
import { engines, firstApp, ideas } from "./testing/first-app.ts";

const app = firstApp();

it.each(engines)("$name offers three ideas and takes the pick straight into design and review", async (engine) => {
  const chat = await app.chat(engine);
  await chat.send(makeLine.en, { sendId: appMakerId() });
  const offer = await chat.offer();
  expect(offer.text).toContain("winter-menu.pdf");
  expect(offer.text).toMatch(/three/i);
  await chat.send(ideas[0]!, { cardId: offer.cardId });
  const build = await chat.build();
  await build.write(16);
  await build.review();
  await build.finish();
  const rows = await chat.rows();
  expect(rows.filter(m => m.role === "user").map(m => m.text)).toEqual([makeLine.en, ideas[0]]);
  expect(rows.filter(m => m.kind === "options")).toHaveLength(1);
  expect(rows.some(m => m.text?.includes("Try Add cup"))).toBe(true);
  expect(JSON.stringify(rows)).not.toContain("winter-menu.pdf");
  expect(build.text).toContain(ideas[0]);
  expect(build.text).not.toContain("winter-menu.pdf");
  expect.soft(build.text).toMatch(/design|typograph|palette|art direction|visual|layout/i);
  expect.soft(build.text).toMatch(/review|inspect|check|critique|refine|polish/i);
});

it("keeps an ordinary HTML request out of the idea picker", async () => {
  const chat = await app.chat(engines[1]);
  await chat.send("Write a plain portion calculator for the cafe.");
  const build = await chat.build();
  await build.write(16);
  await build.review();
  await build.finish();
  expect(build.text).not.toMatch(/winter-menu|wink-desktop|ask_user card/);
  expect((await chat.rows()).filter(m => m.kind === "options")).toEqual([]);
});
