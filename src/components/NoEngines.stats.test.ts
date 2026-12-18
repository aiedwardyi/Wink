// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { instances: [] }, dispatch: () => undefined, refreshInstances: async () => undefined }),
}));

import * as usageStats from "@/lib/usage-stats";
import { I18nProvider } from "@/lib/i18n";
import { NoEngines } from "./NoEngines";

describe("empty-engine screen stats", () => {
  it("counts the no-engines screen when it mounts", async () => {
    const track = vi.spyOn(usageStats, "trackScreen").mockImplementation(() => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await act(async () => root.render(createElement(I18nProvider, null, createElement(NoEngines))));
      expect(track.mock.calls).toEqual([["no-engines"]]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      track.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
