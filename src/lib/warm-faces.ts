// The first encounter with a system face can stall a press. Shape the samples without forcing page layout.
const FACES: [font: string, text: string, mono?: boolean][] = [
  ["11px", "ABCD", true],
  ["16px", "↵"],
  ["500 12.5px", "한국어"],
];

/** One face per idle slot. A detached canvas uses the current theme's fonts without inserting a probe in the chat. */
export const faceWarms = FACES.map(([font, text, mono]) => async () => {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return;
  const style = getComputedStyle(document.body);
  const family = mono ? style.getPropertyValue("--font-mono").trim() || "monospace" : style.fontFamily;
  context.font = `${font} ${family}`;
  context.measureText(text);
});
