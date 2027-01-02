import "./ProfileFields.test-dom";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { tokenize } from "@/lib/map-highlight.worker";
import type { Message } from "@/state/store";
import { ChatFindBar } from "./ChatFindBar";
import { ChatPlanMeters } from "./ChatPlanMeters";
import { PersonLabel } from "./GroupPeople";
import { RoutineRunCard } from "./RoutineRunCard";
import { paint, PLAYWRIGHT } from "./paint.test-dom";

vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  useStore: () => ({ state: { instances: [{ instanceId: "claude", driverKind: "claudeAgent" }] }, dispatch: vi.fn() }),
}));

const now = Date.UTC(2026, 11, 31, 3);
const message = { id: "note", role: "bot", text: "", at: now } as const;
const noop = () => {};
const css = (path: string) => readFileSync("src/" + path + ".css", "utf8");

function meters(usedPercent: number) {
  return renderToStaticMarkup(createElement(ChatPlanMeters, { now, onOpenUsage: noop, windows: [
    { id: "five_hour", usedPercent, resetsAt: now + 177 * 60_000 },
    { id: "seven_day", usedPercent: 68, resetsAt: now + 3 * 86_400_000 },
  ] }));
}

it.runIf(PLAYWRIGHT)("keeps chat text legible at phone and split pane widths", async () => {
  applyLocale("ko");
  const split = meters(42);
  applyLocale("en");
  const find = renderToStaticMarkup(createElement(ChatFindBar, { threadId: "room", onClose: noop }));
  const failed: Message = { ...message, kind: "routine.run", routineRun: {
    runId: "r", routineId: "a", routineName: "Attendance", status: "failed", error: "usage_limit",
    usageLimit: { resetsAt: now + 10_800_000, driverKind: "claudeAgent" },
  } };
  const run = renderToStaticMarkup(createElement(RoutineRunCard, { message: failed }));
  const speaker = renderToStaticMarkup(createElement(PersonLabel, { author: { kind: "person", name: "Mina", id: "m" }, name: "Mina" }));
  let color: string | undefined;
  await tokenize("entry.ts", "light-plus", ["const label = 'Entrance';"], [true], (_, rows) => {
    color = rows[0]?.find(token => token.content.trim() === "label")?.color;
  });
  expect(color).toBeTruthy();
  const styles = ["components/UsageDesk", "components/CodePane", "scenes/scenes"].map(css).join("\n");
  const html = [
    '<style>' + styles + '</style>',
    find, '<section style="margin:0 20px">', run, '</section>',
    '<section id="limit" style="width:248px">' + meters(100) + '</section>',
    '<section id="split" lang="ko" style="width:536px">' + split + '</section>',
    '<div class="map-code"><div class="map-code-row" data-kind="remove"><u></u><b>-</b><code><span style="color:' + color + '">label</span></code></div></div>',
    // A bare pixel between the i and n in Mina over Lagoon Night at 1040 × 800.
    '<main data-skin="lagoon-night" data-scene="lagoon-night" style="background:#17626a">' + speaker + '</main>',
  ].join("");
  const tab = await paint(html, { skin: "notebook", viewport: { width: 360, height: 1600 }, reducedMotion: "reduce" });
  await tab.goto("http://wink.test/");
  const result = await tab.evaluate(async () => {
    await document.fonts.ready;
    const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
    const bounds = (selector: string) => get(selector).getBoundingClientRect();
    const overflow = (selector: string) => get(selector).scrollWidth - get(selector).clientWidth;
    const ctx = document.createElement("canvas").getContext("2d")!;
    const find = get("[data-chat-find] input") as HTMLInputElement;
    const style = getComputedStyle(find, "::placeholder");
    ctx.font = [style.fontWeight, style.fontSize, style.fontFamily].join(" ");
    const space = find.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const hint = ctx.measureText(find.placeholder).width - space;
    function contrast(selector: string) {
      const label = get(selector);
      const sample = (ink: boolean) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.globalCompositeOperation = "source-over";
        if (ink) {
          ctx.fillStyle = getComputedStyle(label, label.matches("input") ? "::placeholder" : null).color;
          ctx.fillRect(0, 0, 1, 1);
        }
        for (let el: HTMLElement | null = label; el; el = el.parentElement) {
          const s = getComputedStyle(el);
          ctx.globalCompositeOperation = "destination-over";
          ctx.fillStyle = s.backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
          ctx.globalCompositeOperation = "destination-in";
          ctx.fillStyle = "rgba(0,0,0," + s.opacity + ")";
          ctx.fillRect(0, 0, 1, 1);
        }
        ctx.globalCompositeOperation = "destination-over";
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, c => {
          const x = c / 255;
          return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
        });
        return .05 + .2126 * r! + .7152 * g! + .0722 * b!;
      };
      const a = sample(true), b = sample(false);
      return +(Math.max(a, b) / Math.min(a, b)).toFixed(2);
    }
    const reset = bounds("#limit [data-reached] .usage-reset-short");
    const week = bounds('#limit [data-window="seven_day"] [data-left]');
    return {
      collision: Math.min(reset.right, week.right) > Math.max(reset.left, week.left) && Math.min(reset.bottom, week.bottom) > Math.max(reset.top, week.top),
      stagger: Math.abs(bounds("#split [data-window] > span").y - bounds('#split [data-window="seven_day"] > span').y),
      failure: overflow("[data-routine-run] [aria-live]"), hint,
      contrast: {
        status: contrast("[data-routine-run] [aria-live]"), speaker: contrast("[data-room-speaker]"),
        diff: contrast(".map-code-row code span"), find: contrast("[data-chat-find] input"),
      },
    };
  });
  expect.soft(result.collision, "5h reset overlaps weekly percent at 360 / 1.25").toBe(false);
  expect.soft(result.stagger, "Korean usage rows at 1040 with Details").toBeLessThanOrEqual(1);
  expect.soft(result.failure, "failure reset overflow").toBeLessThanOrEqual(1);
  expect.soft(result.hint, "Find prompt overflow").toBeLessThanOrEqual(1);
  for (const [label, ratio] of Object.entries(result.contrast)) {
    expect.soft(ratio, label + " contrast").toBeGreaterThanOrEqual(4.5);
  }
});
