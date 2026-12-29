import { expect, it } from "vitest";
import { initialState, reducer, terminalPanesForBot, type AppState, type Bot, type Group, type Message } from "./store";

const pane = (sessionId: string) => ({ sessionId, label: sessionId });
const launch = (sessionId: string): Message => ({ id: sessionId, at: 1, role: "bot", kind: "launch", text: `Launched ${sessionId}\nSession: ${sessionId}` });
const own = (state: AppState, panes: string[], launched: string[] = []) =>
  reducer(state, { type: "setBotTerminalPanes", botId: "ada", panes: panes.map(pane), launched });
const ids = (state: AppState, key = "ada") => state.terminalThreads?.[key]?.map(({ sessionId }) => sessionId);
// SAFETY: a group with only the fields the pane reads look at.
const group = { id: "g", threadId: "room", name: "Room", memberIds: ["ada"], messages: [launch("grouped")] } as unknown as Group;
const read = (state: AppState) => reducer(state, { type: "setTerminalPanes", panes: {}, threads: { ada: [pane("old")], room: [{ ...pane("grouped"), botId: "ada" }] } });

it("files a new pane under its bot only when its open chat started it, once every chat's panes are known", () => {
  const state = read(initialState);
  expect(ids(own(state, ["old", "grouped", "fresh", "elsewhere"], ["fresh"]))).toEqual(["old", "fresh"]);
  expect(ids(own(state, ["grouped"]))).toEqual([]);
  expect(ids(own(state, ["grouped"]), "room")).toEqual(["grouped"]);
  expect(own(state, ["old", "grouped"])).toBe(state);
});

it("files every pane but a group's before the first full read, and says so", () => {
  const state = own({ ...initialState, groups: [group] }, ["old", "grouped"]);
  expect(ids(state)).toEqual(["old"]);
  expect(state.terminalThreadsPartial).toBe(true);
  expect(own(state, ["old", "grouped"])).toBe(state);
  expect(read(state)).toMatchObject({ terminalThreadsPartial: false, terminalThreads: { room: [{ sessionId: "grouped" }] } });
});

it("keeps every pane an older PC names by the bot's chat", () => {
  // SAFETY: a bot with only the fields the pane reads look at.
  const ada = { id: "ada", threadId: "chat", name: "Ada", messages: [] } as unknown as Bot;
  const state = reducer({ ...initialState, bots: [ada] }, { type: "setTerminalPanes", panes: {}, threads: { chat: [pane("old"), pane("elsewhere")] } });
  const shown = (next: AppState) => terminalPanesForBot(next.terminalThreads, ada)?.map(({ sessionId }) => sessionId);
  expect(shown(own(state, ["old", "elsewhere"], ["old"]))).toEqual(["old", "elsewhere"]);
  expect(shown(own(state, ["old", "elsewhere", "fresh"], ["old", "fresh"]))).toEqual(["old", "elsewhere", "fresh"]);
  expect(shown(own(state, ["old"], ["old"]))).toEqual(["old"]);
});
