import { afterEach, describe, expect, it, vi } from "vitest";
import { loadModelPickerView, nextPickerStyle, saveModelPickerView } from "./model-picker-view";

afterEach(() => vi.unstubAllGlobals());

describe("model picker view", () => {
  it("opens Quick for missing, empty, invalid and saved Quick preferences", () => {
    for (const value of [null, "", "unknown", "quick"]) {
      vi.stubGlobal("localStorage", { getItem: () => value });
      expect(loadModelPickerView()).toBe("quick");
    }
  });

  it("keeps a saved dial, and a saved Machine opens the dial", () => {
    for (const value of ["dial", "machine"]) {
      vi.stubGlobal("localStorage", { getItem: () => value });
      expect(loadModelPickerView()).toBe("dial");
    }
  });

  it("loads the last view from storage without a store instance", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    saveModelPickerView("list");
    expect(loadModelPickerView()).toBe("list");
    saveModelPickerView("quick");
    expect(loadModelPickerView()).toBe("quick");
    saveModelPickerView("dial");
    expect(loadModelPickerView()).toBe("dial");
  });

  describe("with unavailable storage", () => {
    // The session fallback is module state, so each test loads its own copy.
    const blocked = async () => {
      vi.resetModules();
      vi.stubGlobal("localStorage", {
        getItem: () => { throw new Error("blocked"); },
        setItem: () => { throw new Error("blocked"); },
      });
      return import("./model-picker-view");
    };

    it("opens Quick in a fresh session", async () => {
      const view = await blocked();
      expect(view.loadModelPickerView()).toBe("quick");
    });

    it("keeps a save for the session", async () => {
      const view = await blocked();
      expect(() => view.saveModelPickerView("list")).not.toThrow();
      expect(view.loadModelPickerView()).toBe("list");
    });
  });
});

describe("model picker style rotation", () => {
  it("steps to the next style and wraps", () => {
    const styles = ["dial", "list", "chart"] as const;
    expect(styles.map((style) => nextPickerStyle(styles, style))).toEqual(["list", "chart", "dial"]);
  });

  it("starts from the first style when the shown one is not offered", () => {
    expect(nextPickerStyle(["list"], "dial")).toBe("list");
  });
});
