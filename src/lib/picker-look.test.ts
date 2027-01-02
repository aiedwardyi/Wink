import { afterEach, describe, expect, it, vi } from "vitest";
import type { SkinId } from "./skins";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("model picker look preference", () => {
  it.each([
    ["precision", "dark"],
    ["mono-hud", "dark"],
    ["wink-day", "light"],
    ["notebook", "light"],
    ["atelier", "atelier"],
    ["astra", "light"],
    ["astra-dark", "astra-dark"],
  ] as const)("follows the %s skin as %s", async (skin, look) => {
    vi.stubGlobal("localStorage", { getItem: () => null });
    const { pickerLook } = await import("./picker-look");
    expect(pickerLook(skin)).toBe(look);
  });

  it.each(["ledger", "wink-day", "atelier"] as const)("shows Dark on the light %s skin in Wink Black", async (skin) => {
    vi.stubGlobal("localStorage", { getItem: () => null });
    const { pickerLookSkin } = await import("./picker-look");
    expect(pickerLookSkin(skin, "dark")).toBe("wink-black");
    expect(pickerLookSkin("precision", "dark")).toBeUndefined();
    expect(pickerLookSkin("mono-hud", "dark")).toBe("precision");
  });

  it("ignores a look saved before the picker followed the theme", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "dark" });
    const { pickerLook } = await import("./picker-look");
    expect(["wink-day", "atelier", "precision"].map((skin) => pickerLook(skin as "atelier"))).toEqual(["light", "atelier", "dark"]);
  });
});

describe("model picker look picked in the picker", () => {
  const storage = () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
    return values;
  };

  it("lists Theme first and starts on it", async () => {
    storage();
    const { PICKER_LOOK_CHOICES, pickedLook, shownPickerLook } = await import("./picker-look");
    expect(PICKER_LOOK_CHOICES).toEqual(["theme", "dark", "light", "astra-dark", "atelier", "sage"]);
    expect(pickedLook()).toBe("theme");
    const skins: SkinId[] = ["precision", "wink-day", "atelier"];
    expect(skins.map((skin) => shownPickerLook("theme", skin))).toEqual(["dark", "light", "atelier"]);
  });

  it("keeps a picked look over every theme until Theme is picked again", async () => {
    const values = storage();
    const { pickedLook, savePickerLook, shownPickerLook } = await import("./picker-look");
    savePickerLook("light");
    expect(pickedLook()).toBe("light");
    const skins: SkinId[] = ["precision", "atelier", "wink-day"];
    expect(skins.map((skin) => shownPickerLook(pickedLook(), skin))).toEqual(["light", "light", "light"]);
    expect(values.get("omb-model-picker-look")).toBe("light");
    vi.resetModules();
    expect((await import("./picker-look")).pickedLook()).toBe("light");
    (await import("./picker-look")).savePickerLook("theme");
    expect(values.has("omb-model-picker-look")).toBe(false);
    expect((await import("./picker-look")).pickedLook()).toBe("theme");
  });

  it("restores Astra Dark independently and honors explicit Dark and Light on its skin", async () => {
    const values = storage();
    values.set("omb-skin", "astra");
    const { savePickerLook } = await import("./picker-look");
    savePickerLook("astra-dark");
    vi.resetModules();
    const { pickedLook, pickerLookSkin, shownPickerLook } = await import("./picker-look");
    expect(pickedLook()).toBe("astra-dark");
    expect(values.get("omb-skin")).toBe("astra");
    expect(shownPickerLook(pickedLook(), "astra")).toBe("astra-dark");
    expect(pickerLookSkin("astra", "astra-dark")).toBe("astra-dark");
    expect(pickerLookSkin("astra-dark", "astra-dark")).toBeUndefined();
    for (const choice of ["dark", "light"] as const) expect(shownPickerLook(choice, "astra-dark")).toBe(choice);
    expect(pickerLookSkin("astra-dark", "dark")).toBe("wink-black");
    expect(pickerLookSkin("astra-dark", "light")).toBe("wink-day");
  });

  it("restores Sage without changing the app theme or the old look key", async () => {
    const values = storage();
    values.set("omb-skin", "precision-arcade");
    values.set("omb-picker-look", "dark");
    const { pickedLook, savePickerLook } = await import("./picker-look");
    expect(pickedLook()).toBe("theme");
    savePickerLook("sage");
    vi.resetModules();
    expect((await import("./picker-look")).pickedLook()).toBe("sage");
    expect(values.get("omb-skin")).toBe("precision-arcade");
    expect(values.get("omb-picker-look")).toBe("dark");
  });

  it("keeps the pick for the session when storage is blocked", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
      removeItem: () => { throw new Error("blocked"); },
    });
    const { pickedLook, savePickerLook } = await import("./picker-look");
    expect(() => savePickerLook("atelier")).not.toThrow();
    expect(pickedLook()).toBe("atelier");
    expect(() => savePickerLook("theme")).not.toThrow();
    expect(pickedLook()).toBe("theme");
  });
});
