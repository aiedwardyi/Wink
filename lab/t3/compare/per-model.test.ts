import assert from "node:assert/strict";
import test from "node:test";
import { permits } from "./native-commands.ts";

test("an effort and reasoning key belong to a specific model on a shared instance", () => {
  const options = [
    { id: "fast", label: "Fast", effortLevels: ["low"] as const, effortOptionId: "reasoningEffort" },
    { id: "strong", label: "Strong", effortLevels: ["high"] as const, effortOptionId: "effort" },
    { id: "plain", label: "Plain" },
  ];
  const profiles = [{ instanceId: "codex", driverKind: "codex", displayName: "Codex",
    models: { default: "fast", options }, capabilities: { effortLevels: ["low", "high"] as const },
    snapshot: { state: "available" as const } }];
  const allowed = (model: string, values: Record<string, string>) => permits(JSON.stringify({
    _tag: "Request", id: "1", tag: "orchestration.dispatchCommand",
    payload: { type: "thread.model-selection.set", threadId: "thread", commandId: "selection",
      modelSelection: { instanceId: "codex", model, options: values } },
  }), "thread", () => {}, profiles);
  assert.ok(allowed("fast", { reasoningEffort: "low" }));
  assert.ok(!allowed("fast", { reasoningEffort: "high" }));
  assert.ok(!allowed("fast", { effort: "low" }));
  assert.ok(allowed("strong", { effort: "high" }));
  assert.ok(!allowed("plain", { effort: "high" }));
  assert.ok(allowed("plain", {}));
});
