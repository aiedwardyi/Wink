// Incremental token estimates assume four characters per token. Reply text is common to all paths.
export default {
  a: () => ({ priority: true, live: false }),
  b: ({ len, canJoin }) => ({ priority: true, live: canJoin, tokens: 12 + Math.ceil(len / 4) }),
  c: ({ canJoin }) => ({ priority: true, live: canJoin, reply: "tool", tokens: 32, callTokens: 20, fallbackTokens: 14 }),
  d: ({ ask, len, canJoin, count, chars }) => ({
    priority: false, live: canJoin && count < 2 && chars + len <= 8000, reply: "tail",
    tokens: 16, fallbackTokens: Math.ceil(len / 4) + (ask ? 11 : 15),
  }),
  e: ({ ask, len, canJoin, count, chars }) => ({
    priority: ask, live: ask && canJoin && count === 0 && chars + len <= 512, reply: "tool",
    tokens: 12 + Math.ceil(len / 4), callTokens: 10,
  }),
};
