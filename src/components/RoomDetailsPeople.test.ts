// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider, translate } from "@/lib/i18n";
import type { Group } from "@/state/store";

const group: Group = { id: "g1", threadId: "gt1", name: "Studio", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [] };
const mock = vi.hoisted(() => ({ profile: undefined as { name?: string } | undefined }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: { profile: mock.profile }, groups: [group], bots: [], instances: [] }, dispatch: vi.fn(), refreshInstances: () => Promise.resolve() }),
  useStoreDispatch: () => vi.fn(),
}));

import { buildPeopleRoster, PeoplePage } from "./WorkerRows";

let root: Root;
let host: HTMLDivElement;
const ownRow = async (profile?: { name?: string }) => {
  mock.profile = profile;
  const roster = buildPeopleRoster({
    name: group.name,
    directory: [],
    instances: [],
    t: (key, vars) => translate("en", key, vars),
    room: { bots: [], people: [], host: profile?.name ?? "", me: { id: "host", host: true }, working: [] },
  });
  await act(async () => root.render(createElement(I18nProvider, null, createElement(PeoplePage, { roster, target: { kind: "host", groupId: group.id }, maximized: false }))));
  return host.querySelector("li")!;
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("draws the person icon for an own row with no name, and still says Host", async () => {
  for (const profile of [undefined, { name: "" }]) {
    const row = await ownRow(profile);
    expect(row.querySelector("svg.lucide-user")).not.toBeNull();
    expect(row.textContent).toContain("Host");
  }
});

it("keeps initials for a named own row", async () => {
  const row = await ownRow({ name: "Mina Park" });
  expect(row.querySelector("svg.lucide-user")).toBeNull();
  expect(row.textContent).toContain("MP");
  expect(row.textContent).toContain("Mina Park");
});
