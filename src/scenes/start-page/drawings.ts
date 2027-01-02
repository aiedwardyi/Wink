// White drawings the glass carries: a bot's eye, a pointer, a star, a person, the code on the phone and the marks of the AIs.
import { hash } from "./maths";

/** On a PC without a graphics card a canvas that is only read stays in the processor's memory. */
export const pen = (canvas: HTMLCanvasElement, soft = false) => canvas.getContext("2d", { willReadFrequently: soft })!;

function sheet(w: number, h: number, paint: (g: CanvasRenderingContext2D) => void): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = pen(canvas);
  g.lineCap = g.lineJoin = "round";
  g.fillStyle = g.strokeStyle = "#fff";
  paint(g);
  return canvas;
}

/** Looks like a code and is none: a camera that is held at the film finds nothing to open. */
const code = () => sheet(492, 492, (g) => {
  const [cells, cell] = [41, 12];
  const corner = (x: number, y: number) => (x < 8 && (y < 8 || y > cells - 9)) || (x > cells - 9 && y < 8);
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      if (corner(x, y) || hash(y * cells + x) < 0.5) continue;
      g.beginPath();
      g.roundRect(x * cell + 0.6, y * cell + 0.6, cell - 1.2, cell - 1.2, 3.4);
      g.fill();
    }
  }
  for (const [x, y] of [[0, 0], [cells - 7, 0], [0, cells - 7]]) {
    g.beginPath();
    g.roundRect(x * cell, y * cell, 7 * cell, 7 * cell, 22);
    g.roundRect((x + 1) * cell, (y + 1) * cell, 5 * cell, 5 * cell, 14);
    g.fill("evenodd");
    g.beginPath();
    g.roundRect((x + 2) * cell, (y + 2) * cell, 3 * cell, 3 * cell, 9);
    g.fill();
  }
});

const chevron = () => sheet(128, 128, (g) => {
  g.lineWidth = 25;
  g.stroke(new Path2D("M34 22 88 64 34 106"));
});

const pointer = () => sheet(128, 192, (g) => {
  const arrow = new Path2D("M16 12V148L48 118 70 170 96 159 74 108 118 106Z");
  g.lineWidth = 8;
  g.stroke(arrow);
  g.fill(arrow);
});

const star = () => sheet(192, 192, (g) => {
  g.beginPath();
  for (let i = 0; i < 10; i++) {
    const [a, r] = [-Math.PI / 2 + (i * Math.PI) / 5, i % 2 ? 40 : 78];
    g.lineTo(96 + Math.cos(a) * r, 98 + Math.sin(a) * r);
  }
  g.closePath();
  g.lineWidth = 16;
  g.stroke();
  g.fill();
});

const person = () => sheet(192, 192, (g) => {
  g.beginPath();
  g.arc(96, 66, 33, 0, 7);
  g.fill();
  g.fill(new Path2D("M34 160C34 104 158 104 158 160Z"));
});

/** An AI's mark in white, taken from the app's own icon; the bot's eyes stay open. */
const mark = (svg: SVGSVGElement) => sheet(192, 192, (g) => {
  const { x, y, width, height } = svg.viewBox.baseVal;
  const scale = 150 / Math.max(width, height);
  g.translate(96 - (x + width / 2) * scale, 96 - (y + height / 2) * scale);
  g.scale(scale, scale);
  for (const path of svg.querySelectorAll("path")) g.fill(new Path2D(path.getAttribute("d") ?? ""), "evenodd");
  for (const rect of svg.querySelectorAll<SVGRectElement>("rect:not([fill])")) {
    const [left, top, w, h] = [rect.x, rect.y, rect.width, rect.height].map((side) => side.baseVal.value);
    g.fillRect(left, top, w, h + 0.02);
  }
});

/** `marks` are the icons on the dial, in their order. */
export const drawings = (marks: SVGSVGElement[]): [key: string, HTMLCanvasElement][] => [
  ["code", code()], ["chevron", chevron()], ["pointer", pointer()], ["star", star()], ["person", person()],
  ...marks.map((svg, i): [string, HTMLCanvasElement] => [`mark-${i}`, mark(svg)]),
];
