// @vitest-environment happy-dom
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

function place(where) {
  document.body.innerHTML = "<main><textarea></textarea></main>";
  const box = document.querySelector("main");
  Object.defineProperties(box, { offsetLeft: { value: 20 }, offsetWidth: { value: 320 }, offsetHeight: { value: 50 } });
  const sent = [];
  const ipc = Object.assign(new EventEmitter(), { send: (...message) => sent.push(message) });
  const contextBridge = { exposeInMainWorld(_name, point) { point.ready(() => {}); } };
  runInNewContext(readFileSync(join(import.meta.dirname, "point-preload.cjs"), "utf8"), {
    require: () => ({ contextBridge, ipcRenderer: ipc }), document,
  });
  ipc.emit("point:place", {}, { above: false, right: false, ...where });
  sent.shift();
  return { box, ipc, sent };
}

it.each([["inside the box", 100, "80px"], ["left of it", 4, "0px"], ["right of it", 900, "320px"]])(
  "opens from a pointer %s", (_place, x, origin) => {
    const { box, sent } = place({ x });
    expect(box.style.getPropertyValue("--point-x")).toBe(origin);
    expect(document.documentElement.hasAttribute("data-placed")).toBe(true);
    expect(sent).toEqual([["point:size", { width: 320, height: 50 }]]);
  },
);

it("says it has left when the closing itself has ended, and takes no input until then", async () => {
  const { box, ipc, sent } = place({ x: 100 });
  let end;
  box.getAnimations = () => [{ animationName: "point-in" }, { animationName: "point-out", finished: new Promise(done => { end = done; }) }];
  ipc.emit("point:leave");
  expect([box.inert, box.hasAttribute("data-closing")]).toEqual([true, true]);
  await Promise.resolve();
  expect(sent).toHaveLength(1);
  end();
  await expect.poll(() => sent.slice(1)).toEqual([["point:left"]]);
});

it("leaves at once with reduced motion", () => {
  const { box, ipc, sent } = place({ x: 100 });
  box.getAnimations = () => [];
  ipc.emit("point:leave");
  expect(sent.slice(1)).toEqual([["point:left"]]);
});

it("keeps the box where it was placed in a window with room to grow, also after a drag", () => {
  const { ipc } = place({ x: 100, shift: 407, height: 428 });
  const { style } = document.documentElement;
  expect([style.getPropertyValue("--point-shift"), style.getPropertyValue("--point-window")]).toEqual(["407px", "428px"]);
  ipc.emit("point:shift", {}, 343);
  expect(style.getPropertyValue("--point-shift")).toBe("343px");
});
