import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PACKAGED_FILES } from "./proxy-paths.ts";
import { CREDENTIAL_PROMPT, loadCredentialPrompt } from "./wink-guide.ts";

describe("wink guide", () => {
  it("names the credential tool", () => {
    expect(CREDENTIAL_PROMPT).toContain("Use request_credential");
  });

  it("points to the packaged guide", () => {
    expect(CREDENTIAL_PROMPT).toContain(PACKAGED_FILES.winkGuide);
  });

  it("describes how to launch workers without model recommendations", () => {
    const guide = readFileSync(PACKAGED_FILES.winkGuide, "utf8");
    expect(guide).toContain("terminal_spawn");
    expect(guide).not.toContain("Coding fallback as engines run low");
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
