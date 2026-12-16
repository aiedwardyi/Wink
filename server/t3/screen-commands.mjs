// The engine checks every command against its own thread. Wink only decides which chat the page reaches, and keeps out
// what it runs itself: access, accounts, settings, terminals and other chats.
const reads = new Set([
  // The page asks this when it comes back into view. Refused, it takes its working connection for a broken one.
  "server.probe",
  "server.getConfig", "subscribeServerConfig", "subscribeServerLifecycle", "server.getProviderRuntimeModeLimits",
  "orchestration.subscribeShell", "orchestration.getOlderSettledThreads", "orchestration.getArchivedShellSnapshot",
]);
const threadReads = new Set([
  "orchestration.subscribeThread", "orchestration.getThreadProjection", "orchestration.getThreadFamily",
  "orchestration.getTurnItem", "orchestration.subscribePromptSuggestion", "orchestration.subscribeCommandOutput",
  "orchestration.searchThread", "orchestration.searchThreadStream", "assets.persistChatAttachments",
]);
const commands = new Set([
  "thread.visit", "thread.stop", "thread.model-selection.set", "provider.switch", "thread.user-input.dismiss",
  "message.dispatch", "run.interrupt", "subagent.stop", "runtime-request.respond", "prepared-run.retry", "queue.resume",
  "queued-run.start", "queued-run.cancel", "queued-run.edit", "queued-run.reorder", "queued-message.promote-to-steer",
]);

export function permits({ tag, payload }, threadId, screen) {
  if (reads.has(tag)) return true;
  if (tag === "server.refreshProviders") {
    return !!payload?.cwd && payload.cwd === screen?.current().cwd && !!payload.instanceId &&
      payload.instanceId === screen.instance?.() && payload.workspaceSnapshotsOnDemand === true &&
      !payload.reloadSecrets && !payload.refreshModels && !payload.limitsOnly && !payload.modelCatalogOnly;
  }
  return payload?.threadId === threadId &&
    (threadReads.has(tag) || (tag === "orchestration.dispatchCommand" && commands.has(payload.type)));
}

// The page would offer these, but they open a chat Wink does not have or a service the page cannot reach.
const missing = ["sideChats", "voiceTranscription", "cloudVoiceTranscription"];

export function offered(environment) {
  for (const key of missing) delete environment?.capabilities?.[key];
  return environment;
}
