import "./ProfileFields.test-dom.ts";
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as usageStats from "@/lib/usage-stats";
import type { Action } from "@/state/store";

const dispatched: Action[] = [];
const apiCalls: string[] = [];
let bots: Array<{ id: string; hidden: boolean }> = [];

const entry = {
  slug: "alpha",
  name: "Alpha",
  summary: "A team",
  category: "work",
  manifest: "alpha.md",
  readme: "README.md",
  members: 1,
  skills: [],
  requires: { apps: [] },
};

const manifest = {
  format: "openmaus.team",
  version: 2,
  team: { name: "Alpha", members: [{ name: "Ada", title: "Lead" }] },
};

type CatalogBody = { repositoryUrl: string; teams: Array<typeof entry> };
type TeamBody = typeof manifest;
type ImportBody = { bots: Array<{ id: string }>; groups: Array<{ id: string; messages: [] }> };
type ScoutBody = { profile: { name: string; summary: string; stacks: string[] }; suggestion: { roomName: string; manifest: { team: { members: [] } }; reasons: Record<string, string> } };

async function apiImpl(path: string): Promise<CatalogBody | TeamBody | ImportBody | ScoutBody | { directory: [] }> {
  apiCalls.push(path);
  if (path === "/api/team-library/catalog") return { repositoryUrl: "", teams: [entry] };
  if (path === "/api/team-library/teams/alpha") return manifest;
  if (path.startsWith("/api/teams/scout/directory")) return { directory: [] };
  if (path.startsWith("/api/teams/scout")) {
    return { profile: { name: "work", summary: "", stacks: [] }, suggestion: { roomName: "work", manifest: { team: { members: [] } }, reasons: {} } };
  }
  if (path.startsWith("/api/teams/import")) {
    return { bots: [{ id: "new-bot" }], groups: [{ id: "room-1", messages: [] }] };
  }
  throw new Error(path);
}

// oxlint-disable-next-line anti-slop/no-module-mocking -- The panel talks to the app API; this harness records the import mode and selection.
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    api: (path: string) => apiImpl(path),
    useStore: () => ({
      state: { bots },
      dispatch: (action: Action) => {
        dispatched.push(action);
      },
    }),
  };
});

import { TeamLibraryPanel } from "./TeamLibraryPanel";

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
  if (!(found instanceof HTMLButtonElement)) throw new Error(`button "${text}" missing`);
  return found;
}

async function renderPanel() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(TeamLibraryPanel, {
        onClose: () => undefined,
        onImported: () => undefined,
        returnFocusRef: createRef<HTMLButtonElement>(),
      }),
    );
  });
  return { host, root };
}

afterEach(() => {
  document.body.replaceChildren();
  dispatched.length = 0;
  apiCalls.length = 0;
  bots = [];
});

describe("team import with bots already on the team", () => {
  it("makes Add the primary button, keeps Replace secondary, and selects the new group", async () => {
    bots = [
      { id: "visible", hidden: false },
      { id: "archived", hidden: true },
    ];
    const { root } = await renderPanel();
    try {
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Alpha");
      });
      await act(async () => {
        button("Load").click();
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Add team");
      });

      expect(document.body.textContent).toContain("Add team keeps your current bots.");
      expect(document.body.textContent).toContain("Replace team moves your 1 current bot to Archived bots.");
      expect(button("Add team").className).toContain("bg-accent");
      expect(button("Replace team").className).not.toContain("bg-accent");
      expect(document.body.textContent).not.toContain("Add alongside instead");

      await act(async () => {
        button("Add team").click();
      });
      await vi.waitFor(() => {
        expect(apiCalls.some((path) => path.includes("mode=add"))).toBe(true);
      });
      const selected = dispatched.find((action) => action.type === "select");
      expect(selected).toEqual({ type: "select", id: "room-1" });
      const groupAt = dispatched.findIndex((action) => action.type === "groupPatched");
      const selectAt = dispatched.findIndex((action) => action.type === "select");
      expect(groupAt).toBeGreaterThan(-1);
      expect(selectAt).toBeGreaterThan(groupAt);

      await act(async () => {
        button("Replace team").click();
      });
      await vi.waitFor(() => {
        expect(apiCalls.some((path) => path.includes("mode=replace"))).toBe(true);
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("a group from a project folder", () => {
  it("keeps the typed path after Browse and the edited name after another scan", async () => {
    let finish!: (path: string) => void;
    Object.defineProperty(window, "ogb", { configurable: true, value: { pickFolder: () => new Promise<string>((resolve) => { finish = resolve; }) } });
    const { root } = await renderPanel();
    const press = (label: string) => act(async () => button(label).click());
    const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    const write = (label: string, value: string) => act(async () => {
      const input = field(label);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      await press("From a folder");
      await press("Browse");
      await write("Project folder to scout", "/second");
      await act(async () => finish("/first"));
      expect.soft(field("Project folder to scout").value).toBe("/second");
      await press("Scout");
      await write("Project group name", "Team");
      await press("Scout");
      expect(field("Project group name").value).toBe("Team");
    } finally {
      await act(async () => root.unmount());
      Reflect.deleteProperty(window, "ogb");
    }
  });

  it("is made in the folder the field shows, once that one was scouted", async () => {
    const { root } = await renderPanel();
    const imports = () => apiCalls.filter((path) => path.startsWith("/api/teams/import"));
    const press = (label: string) => act(async () => button(label).click());
    const write = (folder: string) => act(async () => {
      const field = document.querySelector<HTMLInputElement>('input[aria-label="Project folder to scout"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, folder);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    try {
      await press("From a folder");
      await write("C:\\A\\work");
      await press("Scout");
      await write("C:\\B\\work");
      await press("Create project group");
      expect(imports()).toEqual([]);
      await press("Scout");
      await press("Create project group");
      expect(imports()).toEqual([`/api/teams/import?mode=project&cwd=${encodeURIComponent("C:\\B\\work")}&room=work`]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe("team import usage stats", () => {
  afterEach(() => vi.restoreAllMocks());

  it("counts an imported team as teams.import", async () => {
    const track = vi.spyOn(usageStats, "trackFeature").mockImplementation(() => {});
    const { root } = await renderPanel();
    try {
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Alpha");
      });
      await act(async () => {
        button("Load").click();
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Load team");
      });
      expect(track).not.toHaveBeenCalledWith("teams.import");
      await act(async () => {
        button("Load team").click();
      });
      await vi.waitFor(() => {
        expect(track).toHaveBeenCalledWith("teams.import");
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
