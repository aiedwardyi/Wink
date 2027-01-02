// What a joined PC reads from the host's state about who its bots work for.
export interface HostSharing {
  people: ReadonlyArray<{ id: string; works?: boolean }>;
  workers?: readonly string[];
}

/** Whether one of the host's bots works for this person, not only answers them. An older host sends one switch per person, or none. */
export const hostBotWorks = (state: HostSharing, bot: { shared?: boolean }, personId: string): boolean =>
  bot.shared ?? state.workers?.includes(personId) ?? state.people.find((person) => person.id === personId)?.works !== false;

/** Why a tool stays shut on a request that may only read, true for a bot nobody shared and for a shared one on Ask. */
export const readOnlyRefusal = (tool: string): string =>
  `${tool} is unavailable on this request: your owner has to share you with everyone here first, or, if you are shared, switch you from Ask to Auto.`;
