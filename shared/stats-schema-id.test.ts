import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { STATS_SCHEMA_ID, statsSchemaId, type StatsExport } from "./stats-schema-id.ts";
import * as stats from "./usage-stats.ts";

const grown = (patch: Readonly<Record<string, StatsExport>>) => statsSchemaId({ ...stats, ...patch });
const future = z.strictObject({ e: z.literal("future"), h: z.int() });

describe("stats schema id", () => {
  it("is a stable hash of what the lists and events are", () => {
    expect(STATS_SCHEMA_ID).toMatch(/^[a-f0-9]{16}$/);
    expect(statsSchemaId({ ...stats })).toBe(STATS_SCHEMA_ID);
  });

  it.each([
    ["a screen", { SCREENS: [...stats.SCREENS, "side-pane-code"] }],
    ["a feature", { FEATURES: { ...stats.FEATURES, "pane.open": [] } }],
    ["a feature kind", { FEATURES: { ...stats.FEATURES, "call.start": ["bot", "room", "phone"] } }],
    ["a setting value", { SETTINGS: { ...stats.SETTINGS, pickerView: [...stats.SETTINGS.pickerView, "grid"] } }],
    ["a model", { MODELS: [...stats.MODELS, "claude-opus-6"] }],
    ["an event", { statsEventSchema: z.discriminatedUnion("e", [...stats.statsEventSchema.options, future]), EVENT_NAMES: [...stats.EVENT_NAMES, "future"] }],
    ["an event field", { statsEventSchema: z.discriminatedUnion("e", [...stats.statsEventSchema.options.slice(1), stats.statsEventSchema.options[0].extend({ min: z.int().optional() })]) }],
    ["a new list", { SURFACES: ["chat"] }],
  ])("changes when %s is added", (_what, patch) => {
    expect(grown(patch)).not.toBe(STATS_SCHEMA_ID);
  });

  it("is the same id in the app and the relay, which pin the same zod", () => {
    const zod = (path: string) => JSON.parse(readFileSync(path, "utf8")).dependencies.zod;
    expect(zod("relay/package.json")).toBe(zod("package.json"));
  });
});
