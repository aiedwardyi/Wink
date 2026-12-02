import { describe, expect, it, vi } from "vitest";

import { createGuard, guardCall, type ToolResult } from "./cua-guard.ts";
import { CUA_TOOLS } from "./cua-tools.ts";

const ok: ToolResult = { content: [{ type: "text", text: "ok" }] };

function harness(allowed: (app: string) => boolean) {
  const driven: string[] = [];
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
          driven.push(name);
          if (name === "launch_app") return { content: [{ type: "text", text: "launched" }], structuredContent: { pid: 4242, name: "Notepad" } };
          if (name === "get_window_state") return { content: [{ type: "text", text: `snapshot_id s0000002a for ${args.pid}` }] };
          return ok;
        },
      };
    },
    appForPid: async (pid) => ({ 100: "notepad", 200: "chrome" })[pid] ?? null,
  });
  return { call, driven, asked, started };
}

describe("Windows host control guard", () => {
  it("drives no app until the person allows it", async () => {
    const { call, driven, asked, started } = harness(() => false);
    for (const [name, args] of [
      ["get_window_state", { pid: 100, window_id: 1 }],
      ["click", { pid: 100, window_id: 1, x: 1, y: 1 }],
      ["type_text", { pid: 100, window_id: 1, text: "hi" }],
      ["launch_app", { name: "Notepad" }],
    ] as const) {
      const result = await call(name, { ...args });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("did not allow");
    }
    expect(asked).toEqual(["notepad", "notepad", "notepad", "notepad"]);
    expect(driven).toEqual([]);
    expect(started).not.toHaveBeenCalled();
  });

  it("asks per app, so an allowed app does not open another", async () => {
    const { call, driven, asked } = harness((app) => app === "notepad");
    expect((await call("type_text", { pid: 100, window_id: 1, text: "hi" })).isError).toBeUndefined();
    expect((await call("type_text", { pid: 200, window_id: 2, text: "hi" })).isError).toBe(true);
    expect(asked).toEqual(["notepad", "chrome"]);
    expect(driven).toEqual(["type_text"]);
  });

  it("refuses element tokens it cannot tie to an allowed app", async () => {
    const { call, driven } = harness((app) => app === "notepad");
    expect((await call("click", { element_token: "s0000002a:3" })).content[0]!.text).toContain("get_window_state");
    await call("get_window_state", { pid: 100, window_id: 1 });
    expect((await call("click", { element_token: "s0000002a:3" })).isError).toBeUndefined();
    expect((await call("click", { pid: 200, element_token: "s0000002a:3" })).content[0]!.text).toContain("another app");
    expect(driven).toEqual(["get_window_state", "click"]);
  });

  it("binds a launched app's pid to the app the person allowed", async () => {
    const { call, asked } = harness((app) => app === "notepad");
    await call("launch_app", { name: "Notepad" });
    expect((await call("type_text", { pid: 4242, window_id: 9, text: "hi" })).isError).toBeUndefined();
    expect(asked).toEqual(["notepad", "notepad"]);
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
      ["launch_app", { name: "msedge", urls: ["https://example.com"] }],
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
    expect(guardCall("list_apps", {})).toEqual({ app: null });
  });
});
