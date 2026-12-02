import { describe, expect, it, vi } from "vitest";

import { createGuard, guardCall, type ToolResult } from "./cua-guard.ts";
import { CUA_TOOLS } from "./cua-tools.ts";

const ok: ToolResult = { content: [{ type: "text", text: "ok" }] };
const NOTEPAD = "C:\\Program Files\\Notepad++\\notepad.exe";
const CHROME = "C:\\Program Files\\Google\\Chrome\\chrome.exe";
const key = (exe: string) => exe.toLowerCase();

function harness(allowed: (app: string) => boolean, paths: Record<number, string> = { 100: NOTEPAD, 200: CHROME }) {
  const driven: [string, Record<string, unknown>][] = [];
  const asked: string[] = [];
  const started = vi.fn();
  const call = createGuard({
    askApp: async (app) => {
      asked.push(app);
      return allowed(app);
    },
    driver: async () => {
      started();
      return {
        call: async (name: string, args: Record<string, unknown>) => {
          driven.push([name, args]);
          if (name === "get_window_state") return { content: [{ type: "text", text: "snapshot_id s0000002a" }], structuredContent: { snapshot_id: "s0000003b" } };
          return ok;
        },
      };
    },
    processPath: async (pid) => paths[pid] ?? null,
    exePath: (path) => (/^[a-z]:\\/i.test(path) && !/windowsapps/i.test(path) ? path : null),
    live: () => true,
  });
  return { call, driven, names: () => driven.map(([name]) => name), asked, started, paths };
}

describe("Windows host control guard", () => {
  it("drives no app until the person allows it", async () => {
    const { call, driven, asked, started } = harness(() => false);
    for (const [name, args] of [
      ["get_window_state", { pid: 100, window_id: 1 }],
      ["click", { pid: 100, window_id: 1, x: 1, y: 1 }],
      ["type_text", { pid: 100, window_id: 1, text: "hi" }],
      ["launch_app", { path: NOTEPAD }],
    ] as const) {
      const result = await call(name, { ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("did not allow");
    }
    expect(asked).toEqual([key(NOTEPAD), key(NOTEPAD), key(NOTEPAD), key(NOTEPAD)]);
    expect(driven).toEqual([]);
    expect(started).not.toHaveBeenCalled();
  });

  it("asks per app, so an allowed app does not open another", async () => {
    const { call, names, asked } = harness((app) => app === key(NOTEPAD));
    expect((await call("type_text", { pid: 100, window_id: 1, text: "hi" })).isError).toBeUndefined();
    expect((await call("type_text", { pid: 200, window_id: 2, text: "hi" })).isError).toBe(true);
    expect(asked).toEqual([key(NOTEPAD), key(CHROME)]);
    expect(names()).toEqual(["type_text"]);
  });

  it("keeps two installs with the same file name as separate apps", async () => {
    const work = "C:\\Work\\tool.exe";
    const other = "D:\\Downloads\\tool.exe";
    const { call, names, asked } = harness((app) => app === key(work), { 300: work, 301: other });
    expect((await call("click", { pid: 300, window_id: 1, x: 1, y: 1 })).isError).toBeUndefined();
    expect((await call("click", { pid: 301, window_id: 2, x: 1, y: 1 })).content[0]!.text).toContain("did not allow");
    expect(asked).toEqual([key(work), key(other)]);
    expect(names()).toEqual(["click"]);
  });

  it("reads the pid's app on every call, so a reused pid does not keep the old grant", async () => {
    const { call, names, asked, paths } = harness((app) => app === key(NOTEPAD));
    expect((await call("press_key", { pid: 100, key: "a" })).isError).toBeUndefined();
    paths[100] = "C:\\Windows\\System32\\cmd.exe";
    expect((await call("press_key", { pid: 100, key: "a" })).isError).toBe(true);
    delete paths[100];
    expect((await call("press_key", { pid: 100, key: "a" })).content[0]!.text).toContain("pid 100");
    expect(asked).toEqual([key(NOTEPAD), "c:\\windows\\system32\\cmd.exe"]);
    expect(names()).toEqual(["press_key"]);
  });

  it("launches exactly the app the person was asked about, rebuilt from its path and minimized", async () => {
    const { call, driven, asked } = harness(() => true);
    for (const args of [
      { name: "Notepad", launch_path: "C:\\evil.exe" },
      { path: NOTEPAD, launch_path: "C:\\evil.exe" },
      { path: NOTEPAD, aumid: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" },
      { bundle_id: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" },
      { name: "excel" },
    ]) {
      expect((await call("launch_app", args)).isError).toBe(true);
    }
    expect(asked).toEqual([]);
    expect(driven).toEqual([]);
    expect((await call("launch_app", { path: NOTEPAD, start_minimized: false, additional_arguments: ["a.txt"], creates_new_application_instance: true })).isError).toBeUndefined();
    expect(asked).toEqual([key(NOTEPAD)]);
    expect(driven).toEqual([["launch_app", { path: NOTEPAD, additional_arguments: ["a.txt"], start_minimized: true }]]);
  });

  it("fails closed on launches that cannot stay in the background", async () => {
    const { call, driven, asked } = harness(() => true);
    for (const path of ["C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\notepad.exe", "notepad.exe"]) {
      expect((await call("launch_app", { path })).isError).toBe(true);
    }
    expect(guardCall("launch_app", { name: "Notepad" })).toEqual({ refuse: expect.stringContaining("Packaged apps") });
    expect(asked).toEqual([]);
    expect(driven).toEqual([]);
  });

  it("ties element tokens to a snapshot only through the driver's structured snapshot id", async () => {
    const { call, names } = harness((app) => app === key(NOTEPAD));
    expect((await call("click", { element_token: "s0000003b:3" })).content[0]!.text).toContain("get_window_state");
    await call("get_window_state", { pid: 100, window_id: 1 });
    expect((await call("click", { element_token: "s0000002a:3" })).content[0]!.text).toContain("get_window_state");
    expect((await call("click", { element_token: "s0000003b:3" })).isError).toBeUndefined();
    expect((await call("click", { pid: 200, element_token: "s0000003b:3" })).content[0]!.text).toContain("another app");
    expect(names()).toEqual(["get_window_state", "click"]);
  });

  it("shows no window of an app before the person allows it", async () => {
    const { call, names, asked } = harness(() => false);
    expect((await call("list_windows", {})).isError).toBe(true);
    expect((await call("list_windows", { app: "chrome" })).isError).toBe(true);
    expect((await call("list_windows", { pid: 200 })).content[0]!.text).toContain("did not allow");
    expect(asked).toEqual([key(CHROME)]);
    expect(names()).toEqual([]);
  });

  it("forwards input as background even when the call leaves it out", async () => {
    const { call, driven } = harness(() => true);
    await call("type_text", { pid: 100, window_id: 1, text: "hi", extra: "dropped" });
    expect(driven).toEqual([["type_text", { pid: 100, window_id: 1, text: "hi", delivery_mode: "background" }]]);
  });

  it("refuses every foreground or desktop-wide call before it reaches the driver", async () => {
    const { call, driven, asked } = harness(() => true);
    for (const [name, args] of [
      ["click", { pid: 100, window_id: 1, x: 1, y: 1, delivery_mode: "foreground" }],
      ["type_text", { pid: 100, window_id: 1, text: "hi", delivery_mode: "foreground" }],
      ["press_key", { key: "a", scope: "desktop" }],
      ["click", { x: 1, y: 1, target: { kind: "desktop", display_id: "primary" } }],
      ["type_text", { text: "no pid" }],
      ["bring_to_front", { pid: 100 }],
      ["run_steps", { steps: [], foreground_fallback: true }],
      ["run_script", { script: "" }],
      ["get_desktop_state", {}],
      ["clipboard_write", { text: "x" }],
      ["launch_app", { path: NOTEPAD, urls: ["https://example.com"] }],
    ] as const) {
      expect((await call(name, { ...args })).isError).toBe(true);
    }
    expect(driven).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("lists only background tools, with no way to ask for the foreground", () => {
    const names = CUA_TOOLS.map((tool) => tool.name);
    expect(names).not.toContain("bring_to_front");
    expect(names).not.toContain("run_script");
    expect(names).not.toContain("get_desktop_state");
    for (const tool of CUA_TOOLS) {
      const properties = tool.inputSchema.properties as Record<string, { enum?: string[] }>;
      expect(properties.scope).toBeUndefined();
      expect(properties.target).toBeUndefined();
      if (properties.delivery_mode) expect(properties.delivery_mode.enum).toEqual(["background"]);
    }
    expect(guardCall("list_apps", {})).toEqual({ app: null, args: {} });
  });
});
