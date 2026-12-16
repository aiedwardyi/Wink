import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const EDITOR = /^(monaco-editor-core|@shikijs\/monaco)(\/|$)/;
const packages = { name: "packages", setup: (on) => on.onResolve({ filter: /^[^./]/ }, ({ path, kind }) => kind === "entry-point" || path.startsWith("@/") ? undefined : { path, external: true }) };
let inputs;

// All that loads along with a file, before any lazy part of it is asked for.
function loadedWith(...entries) {
  const seen = new Set(entries);
  for (const at of seen) for (const { path, kind } of inputs[at]?.imports ?? []) if (kind === "import-statement") seen.add(path);
  return [...seen];
}

beforeAll(async () => {
  const { metafile } = await build({ absWorkingDir: root, entryPoints: ["src/main.tsx"], bundle: true, splitting: true, format: "esm", alias: { "@": "./src" }, plugins: [packages], loader: { ".css": "empty", ".mp4": "empty", ".svg": "empty", ".webp": "empty", ".jpg": "empty" }, outdir: "out", write: false, metafile: true, logLevel: "silent" });
  inputs = metafile.inputs;
});

describe("the code editor", () => {
  it("loads with nothing the app starts, warms or shows a file's text with", () => {
    const loaded = loadedWith("src/main.tsx", "src/App.tsx", "src/components/ShowPane.tsx", "src/components/CodePane.tsx", "src/components/CodeFile.tsx");
    expect(loaded).toContain("src/components/CodeTree.tsx");
    expect(loaded.filter((path) => EDITOR.test(path))).toEqual([]);
  });

  it("comes in whole from the open file's own lazy load, and from nowhere else", () => {
    expect(loadedWith("src/components/CodeEditor.tsx").filter((path) => EDITOR.test(path)).length).toBeGreaterThan(10);
    const askers = Object.entries(inputs).filter(([, input]) => input.imports.some(({ path }) => path === "src/components/CodeEditor.tsx" || EDITOR.test(path))).map(([path]) => path);
    expect(askers.sort()).toEqual(["src/components/CodeEditor.tsx", "src/components/CodeFile.tsx"]);
    expect(inputs["src/components/CodeFile.tsx"].imports.filter(({ path }) => path === "src/components/CodeEditor.tsx" || EDITOR.test(path)).map(({ kind }) => kind)).toEqual(["dynamic-import", "dynamic-import"]);
  });
});
