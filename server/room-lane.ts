export const laneKey = (botId: string) => `${botId}\0room`;

/** Both chats share the bot's notes and folder. The private chat keeps saving as always and gets only this line more. */
export const GROUP_BUSY_LINE = "Your group chat is working right now too. Read a note or file again right before you change it, and change only those lines.";

/** The same warning for a bot that starts beside others already working in its folder. */
export const groupFolderLine = (names: readonly string[]) =>
  `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} working in this folder right now too. Read a note or file again right before you change it, and change only those lines.`;

export function createRoomLanes() {
  const lanes = new Map<string, { threadId: string; joined: boolean; running: boolean; ending: boolean; settled: boolean }>();
  return {
    /** The room thread this bot's lane is working on, if any. */
    thread: (botId: string) => lanes.get(botId)?.threadId,
    *threads() {
      for (const lane of lanes.values()) yield lane.threadId;
    },
    free: (botId: string) => !lanes.has(botId),
    joined: (botId: string) => lanes.get(botId)?.joined === true,
    claim(botId: string, threadId: string, joined = false): boolean {
      if (lanes.has(botId)) return false;
      lanes.set(botId, { threadId, joined, running: true, ending: false, settled: false });
      return true;
    },
    releaser(botId: string, threadId: string) {
      const claimed = lanes.get(botId);
      return (ending = false) => {
        if (claimed && lanes.get(botId) === claimed) this.release(botId, threadId, ending);
      };
    },
    /** ending: a stopped turn whose terminal event is still to come. */
    release(botId: string, threadId: string, ending = false) {
      const lane = lanes.get(botId);
      if (lane?.threadId !== threadId) return;
      if ((lane.ending || ending) && !lane.settled) Object.assign(lane, { running: false, ending: true });
      else lanes.delete(botId);
    },
    /** The thread's terminal event has been handled. */
    settle(threadId: string) {
      for (const [botId, lane] of lanes) {
        if (lane.threadId !== threadId) continue;
        if (lane.running) lane.settled = true;
        else lanes.delete(botId);
      }
    },
  };
}
