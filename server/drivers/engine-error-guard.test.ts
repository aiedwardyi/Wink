import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

function searches(source: string, file: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const aliases = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
      /\b(?:message|stderr)\b/.test(node.initializer.getText(tree)) && ts.isPropertyAccessExpression(node.initializer)) {
      aliases.add(node.name.text);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression, name } = node.expression;
      const method = name.text;
      const input = /^(test|exec)$/.test(method) ? node.arguments[0]
        : /^(includes|match|matchAll|search|indexOf|lastIndexOf|startsWith|endsWith)$/.test(method) ? expression : undefined;
      const target = input?.getText(tree);
      if (target && (aliases.has(target) || /\b(?:\w*error(?:s|Text|Message)?|err|message|stderr|failure|failureText|detail|reason|blob|diagnostic)\b/i.test(target)
        || (/\b(?:text|line|blob|raw)\b/.test(target) && /\bauth(?:entication|orization)?\b|sign.?in|log.?in|quota(?!Project)|overloaded|unavailable|rate.?limit|\b(?:401|403|429|503)\b/i.test(node.getText(tree))))) {
        const call = node.getText(tree);
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
        hits.push(`${file}:${line} ${call}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return hits;
}

it("spots both direct and indirect searches of engine errors", () => {
  expect(searches(`
    err.message.includes("quota");
    const reason = err.message;
    /not logged in/.test(reason);
    String(error.message).toLowerCase().indexOf("permission denied");
    const blob = JSON.stringify(failure.data);
    EXHAUSTED_PATTERN.test(blob);
    if (err.code === 401) report(err.message);
  `, "sample.ts")).toHaveLength(4);
});

it("keeps word searches out of engine errors", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
  // Count each existing parser once, even if the same call shows up again.
  const existing = [
    "antigravity-auth-cli.ts AUTH_URL.exec(JSON.stringify(message))",
    "antigravity-home.ts /\\bSigned in as",
    "codex.ts String(params.message",
    "codex.ts /(\\d+)\\/(\\d+)/.exec(String(message))",
    "codex.ts /failed to initialize state runtime/i.test(stderr)",
    "engine-errors.ts lines.agyNoPlan.test(stderr)",
    "engine-errors.ts lines.claudeOption.test(stderr)",
    "engine-errors.ts lines.grokOption.test(stderr)",
    "engine-errors.ts old.claudeOption.exec(stderr)",
    "engine-errors.ts lines.agyQuota.test(detail)",
    "engine-errors.ts lines.claudeOption.exec(stderr.trim())",
    "engine-errors.ts lines.museQuota.exec(error.message)",
    "engine-errors.ts old.museReset.exec(error.message)",
    "glimmer.ts /\\bECONN",
    "retry.ts RESUME_CURSOR_REJECTION_PATTERN.test(stderr)",
    'terminal-proxy.ts error.message.includes("question opened")',
    "terminal-proxy.ts /^[a-z][a-z -]*$/.test(error)",
    "msp/runtime.ts /(already resolved|is stale)/.test(err.message)",
    "msp/runtime.ts /approval decide settlement failed/.test(err.message)",
    "msp/runtime.ts INCOMPATIBLE_HISTORY.test(message)",
    "../memory-pass.ts message.lastIndexOf(squash(said))",
    "../memory-pass.ts WITHDRAWN.test(",
  ];
  const found = [...files, "../memory-pass.ts", "../computer-proxy.ts"].flatMap((file) =>
    searches(readFileSync(join(root, file), "utf8"), file.replaceAll("\\", "/"))
  ).filter((hit) => {
    const call = hit.replace(/:\d+ /, " ");
    const index = existing.findIndex((item) => call.startsWith(item));
    if (index === -1) return true;
    existing.splice(index, 1);
    return false;
  });
  expect(found, "Use engineFailure with a failed provider event. Keep codes and diagnostics in engine-errors.ts.").toEqual([]);
});
