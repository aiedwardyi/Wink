// Half the window the chat is given, and never past 250,000 tokens.
// Grok's selected window is 256,000 unless this process asks for 500,000.
// Muse's catalog window is about 1,007,997, so a 500,000 limit makes half of it 250,000.
const CAP = 250_000;
const GROK_WINDOW = 500_000;
const MUSE_LIMIT = 500_000;

function variable(name, value) {
  return { name, value: String(value), sensitive: false };
}

function grokShrinkEnvironment(home) {
  return [
    ...(home ? [variable("GROK_HOME", home)] : []),
    variable("GROK_DEBUG_CONTEXT_WINDOW", GROK_WINDOW),
    variable("GROK_AUTO_COMPACT_THRESHOLD_PERCENT", (CAP / GROK_WINDOW) * 100),
  ];
}

function geminiShrinkEnvironment() {
  return [variable("AGY_CLI_AUTO_COMPACT_OVERRIDE", CAP)];
}

function museShrinkArgs() {
  // 0.45 of 500,000 starts the shrink. 0.5 is 250,000, the latest it may reach.
  return [
    "--config", "context_compaction.provider_context_limit_tokens=" + MUSE_LIMIT,
    "--config", "context_compaction.soft_threshold=0.45",
    "--config", "context_compaction.hard_threshold=0.5",
  ];
}

module.exports = { grokShrinkEnvironment, geminiShrinkEnvironment, museShrinkArgs };
