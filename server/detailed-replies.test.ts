import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import * as config from "./config.ts";
import * as flags from "../src/lib/feature-flags.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const constants = source.slice(source.indexOf("const ALWAYS_REPLY_INSTRUCTIONS ="), source.indexOf("const DEFAULT_RULES ="));
const callSites = [...source.matchAll(/\(detailedRepliesEnabled\(cfg\) \? DETAILED_REPLY_INSTRUCTIONS : ALWAYS_REPLY_INSTRUCTIONS\) \+/g)];

describe("detailed replies", () => {
  it("persists the setting and defaults to off on both sides", () => {
    expect(config.parseConfigPatch({ features: { detailedReplies: true } })).toEqual({ features: { detailedReplies: true } });
    expect(config.parseStoredConfig({ features: { detailedReplies: false } })).toEqual({ features: { detailedReplies: false } });
    expect(() => config.parseConfigPatch({ features: { detailedReplies: "yes" } })).toThrow();
    for (const enabled of [config.detailedRepliesEnabled, flags.detailedRepliesEnabled]) {
      expect(enabled({})).toBe(false);
      expect(enabled({ features: {} })).toBe(false);
      expect(enabled({ features: { detailedReplies: false } })).toBe(false);
      expect(enabled({ features: { detailedReplies: true } })).toBe(true);
    }
    expect(source).toContain("detailedReplies: detailedRepliesEnabled(cfg)");
  });

  it("puts the short answer first on both routes and expands it when requested", () => {
    expect(callSites).toHaveLength(2);
    for (const name of ["ALWAYS_REPLY_INSTRUCTIONS", "DETAILED_REPLY_INSTRUCTIONS"]) {
      const prompt = runInNewContext(constants + name);
      expect(prompt).toContain("short answer first");
      expect(prompt.includes("give details")).toBe(name === "DETAILED_REPLY_INSTRUCTIONS");
    }
  });

  it("saves the flag without dropping sibling feature settings", () => {
    config.saveConfig({ features: { showToolCalls: true, modelDial: true } });
    config.saveConfig({ features: { detailedReplies: true } });
    expect(config.loadConfig().features).toEqual({ showToolCalls: true, modelDial: true, detailedReplies: true });
    config.saveConfig({ features: { detailedReplies: false } });
    expect(config.detailedRepliesEnabled(config.loadConfig())).toBe(false);
    expect(config.showToolCallsEnabled(config.loadConfig())).toBe(true);
  });

  it("drops brevity from the room reply line only when on", () => {
    const line = source.match(/`Reply as yourself, \$\{[^`]*`/)?.[0];
    expect(line).toBeDefined();
    for (const on of [false, true]) {
      const text = runInNewContext(line!, {
        cfg: { features: { detailedReplies: on } }, detailedRepliesEnabled: config.detailedRepliesEnabled,
      });
      expect(text).toMatch(on ? /^Reply as yourself, conversationally\. To bring/ : /^Reply as yourself, briefly and conversationally\. To bring/);
    }
  });
});
