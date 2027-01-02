import { expect, it } from "vitest";
import { initialState, reducer, type Action, type AppState, type Bot, type Group, type InstanceInfo } from "./store";

const bot = (id: string): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "codex", model: "m" }, tasks: [{ id: "t", threadId: `${id}-thread`, title: "One", createdAt: 1 }],
  messages: [{ id: `${id}-m`, at: 1, role: "user", kind: "text", text: "hi" }],
} as unknown as Bot);
const engine = (ageMs: number, used = 10): InstanceInfo => ({
  instanceId: "codex", driverKind: "codexAgent", displayName: "Codex", snapshot: { state: "available", authenticated: true },
  models: { default: "m", options: [] },
  rateLimits: { observedAt: "2026-12-25T00:00:00.000Z", ageMs, windows: [{ kind: "session", usedPercent: used }] },
} as unknown as InstanceInfo);
const group = { id: "g", threadId: "g-thread", name: "Room", memberIds: ["a"], messages: [], unread: false } as unknown as Group;
const config = { profile: { name: "Mina", email: "" } } as unknown as NonNullable<AppState["config"]>;
const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const state: AppState = {
  ...initialState, hydrated: true, bots: [bot("a"), bot("b")], groups: [group], selectedId: "g", instances: [engine(5)], config,
  terminalPanes: { a: ["Codex"] }, terminalThreads: { "a-thread": ["s1"] } as unknown as AppState["terminalThreads"],
};
const { messages: _messages, ...frame } = bot("b");

it.each<[string, Action]>([
  ["the same engines, asked again later", { type: "instances", instances: [engine(900)] }],
  ["a usage report for an engine that is not here", { type: "rateLimits", instanceId: "gone", report: engine(5).rateLimits! }],
  ["the same settings", { type: "configStatus", config: copy(config) }],
  ["a press on the group already open", { type: "select", id: "g" }],
  ["the same terminal panes", { type: "setTerminalPanes", panes: copy(state.terminalPanes), threads: copy(state.terminalThreads) }],
  ["the same bot frame", { type: "botPatched", bot: copy(frame) }],
  ["worker statuses nobody waits for", { type: "workerStatus", threads: {} }],
])("keeps the state for %s", (_name, action) => {
  expect(reducer(state, action)).toBe(state);
});

it("counts an empty first answer as an answer", () => {
  expect(reducer(initialState, { type: "instances", instances: [] }).instances).not.toBe(initialState.instances);
});

it("keeps every other row for an answer with news in one", () => {
  const other = { ...engine(5), instanceId: "other" };
  const held = { ...state, instances: [engine(5), other] };
  const engines = reducer(held, { type: "instances", instances: [engine(5, 40), copy(other)] });
  expect(engines.instances[0]?.rateLimits).toMatchObject({ windows: [{ usedPercent: 40 }] });
  expect(engines.instances[1]).toBe(other);
  const bots = reducer(state, { type: "botPatched", bot: { ...frame, busy: true } });
  expect(bots.bots[1]?.busy).toBe(true);
  expect(bots.bots[0]).toBe(state.bots[0]);
  expect(reducer({ ...state, selectedId: "a", groups: [{ ...group, unread: true }] }, { type: "select", id: "g" })).toMatchObject({ selectedId: "g", groups: [{ unread: false }] });
});
