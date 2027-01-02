import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { paint, PLAYWRIGHT } from "../components/paint.test-dom";

const css = readFileSync("src/skins/tool-skins.css", "utf8");
const lines = ["What time should we meet?", "Three works for me.", "I can book the garden.", "Thanks!"];

function transcript(room: string, phone: boolean) {
  const team = room !== "group";
  const rows = lines.map((line, i) => `
    <div class="contents" ${team ? "data-room-row data-team-room-row" : `data-mid="${i}"`} ${i < 3 ? "data-settled" : ""}>
      ${i ? "<div data-room-speaker>Alex</div>" : "<div data-day-separator>Today</div>"}
      <div ${team ? `data-mid="${i}" data-team-room-line` : ""} data-orbit-message="${i === 2 ? "bot" : i ? "peer" : "user"}" class="relative flex w-full flex-col">
        <div data-orbit-message-body class="relative w-fit pb-8">
          <div data-orbit-message-content class="px-4 py-2.5 text-[15px] leading-relaxed"><div>${line}</div></div>
        </div>
        <button class="text-[11px]">12:00</button>
      </div>
    </div>`).join("");
  return `<style>${css}</style><main ${team ? `data-team-room="${room}"` : ""}>
    <div data-orbit-transcript ${phone || !team ? "data-compact-transcript" : ""}>
      <div role="log" class="flex flex-col gap-3 px-5">${rows}</div>
    </div>
    <div data-orbit-composer-host class="relative py-3"><div data-orbit-composer-frame></div></div>
  </main>`;
}

it.skipIf(!PLAYWRIGHT).each(["group", "host", "joined"])("numbers Modal messages beside their first line in %s rooms", async room => {
  for (const width of [1440, 390]) {
    const tab = await paint(transcript(room, width === 390), { skin: "modal", viewport: { width, height: 900 } });
    await tab.goto("http://wink.test/");
    await tab.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(document.getAnimations().map(animation => animation.finished));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const cdp = await tab.context().newCDPSession(tab);
    const { strings, documents: [{ layout, textBoxes }] } = await cdp.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
    const boxes: [string, number, number, number, number][] = textBoxes.layoutIndex.map((index: number, i: number) => [strings[layout.text[index]], ...textBoxes.bounds[i]]);
    const ruler = boxes.find(([text]) => text?.includes(",1"))!;
    const numbers = boxes.filter(([text, , y]) => /^\d+$/.test(text) && y < ruler[2]);
    const total = boxes.filter(([, x, y, w]) => y === ruler[2] && x + w >= ruler[1] - 1).map(([text]) => text).join("");
    const messages = await tab.$$eval("[data-orbit-message-content]", (rows: HTMLElement[]) => rows.map(row => row.getBoundingClientRect().toJSON()));
    const beside = numbers.map(([n, x, y, w, h], i) => {
      const bubble = messages[i];
      return x + w <= bubble.x && y + h > bubble.y && y < bubble.bottom ? n : "misplaced";
    });
    expect.soft({ width, beside, total: total.slice(0, 3) }).toEqual({ width, beside: ["1", "2", "3", "4"], total: "4,1" });
  }
});
