import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PACKAGED_FILES } from "./proxy-paths.ts";
import { CREDENTIAL_PROMPT, loadCredentialPrompt } from "./wink-guide.ts";

describe("wink guide", () => {
  it("tries signed-in engines before asking for a key", () => {
    expect(CREDENTIAL_PROMPT).toContain("Before asking for an API key, try a signed-in engine as a worker pane or teammate bot; if the one the job needs is signed out, say so. Use request_credential only when a job needs a provider's own API. Never ask the user to paste credentials into chat.");
  });

  it("points to the packaged guide", () => {
    expect(CREDENTIAL_PROMPT).toContain(`How Wink itself works (engines, keys, accounts, workers, routines, sync, phone): ${PACKAGED_FILES.winkGuide}. Read it for Wink questions or before asking for setup.`);
  });

  it("keeps engine picks in the guide", () => {
    const guide = readFileSync(PACKAGED_FILES.winkGuide, "utf8");
    expect(guide).toContain("- Gemini Helium");
    expect(guide).toContain("- Gemini 4 Hydrogen is the fast Gemini for everyday agentic work, like quick multi-step tasks.");
    expect(guide).not.toContain("Argon");
    expect(guide).toContain("- Coding fallback as engines run low:");
  });

  it("notes Muse's Windows stdio MCP env forwarding and rules precedence", () => {
    const guide = readFileSync(PACKAGED_FILES.winkGuide, "utf8");
    expect(guide).toContain("muse mcp add --env-var USERPROFILE --env-var APPDATA --env-var LOCALAPPDATA");
    expect(guide).toContain("AGENTS.md");
    expect(guide).toContain("CLAUDE.md");
    expect(guide).toContain("GEMINI.md");
  });

  it("covers rooms, calls, side pane, to-do list and skills in a short read", () => {
    const lines = readFileSync(PACKAGED_FILES.winkGuide, "utf8").trimEnd().split(/\r?\n/);
    for (const heading of ["## Groups and team rooms", "## Calls", "## Side pane", "## Bot details and to-do list", "## Skills"]) {
      expect(lines).toContain(heading);
    }
    expect(lines.length).toBeLessThanOrEqual(150);
  });

  it("warns on and skips the pointer when the guide is missing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const file = join("missing", "wink-guide.md");
    const prompt = loadCredentialPrompt(file);
    expect(prompt).toContain("Use request_credential");
    expect(prompt).not.toContain("How Wink itself works");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(file));
    warn.mockRestore();
  });
});
