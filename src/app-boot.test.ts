import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "App.tsx"), "utf8");

describe("first-chat boot keeps off-screen panels out of the initial module graph", () => {
  it("lazy-loads settings, plugins, and other secondary surfaces", () => {
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/SettingsPanel"\)/);
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/SettingsModal"\)/);
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/PluginsPanel"\)/);
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/InspectorPanel"\)/);
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/CommandPalette"\)/);
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/CreateBotSheet"\)/);
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/Onboarding"\)/);
    expect(app).toMatch(/lazyView\(\(\) => import\("@\/components\/NoEngines"\)/);
    expect(app).not.toMatch(/= lazy\(/);
    expect(app).not.toMatch(/^import \{ SettingsPanel/m);
    expect(app).not.toMatch(/^import \{ CommandPalette/m);
  });

  it("still mounts chat chrome eagerly", () => {
    expect(app).toMatch(/^import \{ Sidebar \} from "@\/components\/Sidebar";/m);
    expect(app).toMatch(/^import \{ ChatView(, \w+)* \} from "@\/components\/ChatView";/m);
    expect(app).toContain("<LazyView");
  });

  it("does not start the engine describe on the first chat snapshot", () => {
    const store = readFileSync(join(here, "state/store.tsx"), "utf8");
    expect(store).toMatch(/firstChatPeripherals/);
    expect(store).toMatch(/scheduleDeferredInstancesLoad/);
    expect(store).toMatch(/partByKey\.get\("instances"\)/);
  });

  it("warms lazy screens in every window once the first chat is up", () => {
    const warmed = app.match(/useEffect\(\(\) => \{\s*if \(state\.hydrated\) return warmViews\(\[([^\]]*)\], \[([^\]]*),\s*\.\.\.\(window\.ogb\?\.terminal && !isPhone\(\) \? \[([^\]]*)\] : \[\]\)\]\);\s*\}, \[state\.hydrated\]\);/)?.slice(1).map((list) => list.split(", "));
    expect(warmed).toEqual([
      ["SettingsPanel.preload", "SettingsModal.preload"],
      ["CreateBotSheet.preload", "ShowPane.preload", "warmCallSlots", "warmCallViews", "RoomDetailsPanel.preload"],
      ["TerminalWorkspace.preload"],
    ]);
  });

  it("fetches app settings on desktop before boot API calls can hold every connection", () => {
    expect(app).toContain("useLayoutEffect(() => warmDesktopSettings(SettingsModal.preload), []);");
  });

  it("does not prefetch connected-apps on the first chat paint", () => {
    expect(app).toMatch(/preloadConnectedApps/);
    expect(app).toMatch(/requestIdleCallback/);
    expect(app).toMatch(/timeout:\s*800/);
    expect(app).toMatch(/PluginsPanel\.preload\(\)\s*\.then\(\(\) => import\("@\/components\/PluginsPanel"\)\)/);
  });

  it("isolates lazy overlays so one chunk cannot unmount the others", () => {
    expect(app).toMatch(/<CommandPalette onOpenChange=\{setPaletteOpen\} \/>/);
    expect(app).not.toMatch(/paletteReady/);
    expect(app).toMatch(/CreateBotSheet required=\{createBotRequired\} providerKind=\{providerKind\} closing=\{closing\} onClose=\{\(\) => setSheetFor\(null\)\} \/>\s*<\/LazyView>/);
    expect(app.match(/<LazyView overlay[ >]/g)?.length).toBeGreaterThanOrEqual(6);
  });

  it("gives every overlay that hides the chat a fallback, so a tap on it can still close it", () => {
    const lines = app.split("\n");
    const overlays = lines.flatMap((line, i) => /<LazyView overlay[ >]/.test(line) ? [{ view: lines[i + 1].trim().match(/^<(\w+)/)?.[1] ?? "", line }] : []);
    expect(overlays.map((o) => o.view)).toEqual(expect.arrayContaining(["SettingsPanel", "RoomDetailsPanel", "InspectorPanel", "SettingsModal", "PluginsPanel", "CreateBotSheet"]));
    const uncovered = overlays.filter((o) => !["CommandPalette", "Onboarding"].includes(o.view) && !/fallback=\{<OverlayCover\b.*\bonClose=/.test(o.line)).map((o) => o.view);
    expect(uncovered, "pass fallback={<OverlayCover onClose=... />} to a LazyView overlay that hides the chat; the chat ignores taps while its view loads").toEqual([]);
  });

  it("renders every lazyView inside a LazyView boundary", () => {
    const names = [...app.matchAll(/^const (\w+) = lazyView\(/gm)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(5);
    // The phone builds the element before ShowPane renders it inside its boundary.
    const details = app.match(/const details = useMemo\([^;]*?content: <SettingsPanel [^>]*\binPane\b[^>]*\/>/);
    expect(details).toBeTruthy();
    expect(app).toMatch(/const watchShown = usePresence\(.*\? \{ details,/);
    expect(app).not.toMatch(/\bdetails\??\.content\b/);
    const pane = app.indexOf("<ShowPane {...watchShown.value}");
    expect(pane).toBeGreaterThan(0);
    expect(readFileSync(join(here, "components/ShowPane.tsx"), "utf8")).toContain("{details.content}");
    const embedded = app.indexOf("<SettingsPanel ", details?.index);
    const unguarded = names.flatMap((name) => [...app.matchAll(new RegExp(`<${name}[\\s/>]`, "g"))]
      .filter((m) => {
        const before = app.slice(0, m.index === embedded ? pane : m.index);
        return (before.match(/<LazyView[\s>]/g)?.length ?? 0) <= (before.match(/<\/LazyView>/g)?.length ?? 0);
      })
      .map(() => name));
    expect(unguarded, "wrap these in <LazyView> (overlay for small parts) so a failed chunk shows Reload instead of unmounting the app").toEqual([]);
  });
});

describe("update reload", () => {
  it("waits while a secondary view or sidebar flow is open", () => {
    const open = app.match(/const secondaryViewOpen =([\s\S]*?);/)?.[1] ?? "";
    for (const flag of ["onboardingOpen", "terminalOpen", "paletteOpen", "sidebarOverlay", "state.appSettingsOpen", "state.pluginsOpen", "createBotSheetOpen"]) {
      expect(open).toContain(flag);
    }
    expect(app).toContain("useStaleBuildReload(state.connected, secondaryViewOpen)");
  });
});
