import { notifyRestartedPanes, restartNoteText } from "./pane-runs.mjs";
import { postHelperRecovery } from "./terminal-mailbox.mjs";
import { STARTING_MS } from "./terminal-remote.mjs";
import { resumeSessionReason } from "./worker-session.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function workerResumeStatus(session) {
  if (!session || session.retired || session.exitCode !== null || session.workerFinished) return "resume failed";
  if (session.workerSession?.confirmed === "resume") return "resumed";
  const screen = session.screen.text();
  if (/^\s*(?:(?:Error: )?No conversation found with session ID: [a-f0-9-]+|(?:Error: )?No saved session found with ID [a-f0-9-]+\. Run `codex resume`[^\r\n]*|(?:[■•] )?Failed to resume session from [^\r\n]+: [^\r\n]+)\s*$/im.test(screen)) return "resume failed";
  if (session.worker && session.botPane && session.engine === "claude" && session.claudeStartupScreen === screen) return "pending";
  if (/(?:select a (?:session|conversation)|resume a (?:session|conversation)|choose (?:a |an )?(?:session|conversation|account)|sign in to|log in to|how do you want to log in|do you trust|trust this folder|allow once|allow for this session)/i.test(screen)) return "unexpected menu";
  return "pending";
}

function recoveryNote(panes, results) {
  const resumed = panes.filter((pane) => results.get(pane.id) === "resumed");
  const failed = panes.filter((pane) => !resumed.includes(pane));
  const text = resumed.length ? `RESUMED: ${resumed.map((pane) => `${pane.label || pane.id.slice(0, 8)} (${pane.session.engine})`).join(", ")}.` : "";
  if (!failed.length) return text;
  const note = restartNoteText(failed.map((pane) => results.has(pane.id) ? { ...pane, label: `${pane.label || pane.id.slice(0, 8)} (${results.get(pane.id)})` } : pane));
  return [text, note].filter(Boolean).join("\n");
}

export async function recoverWorkers({ runs, host, mailbox, notePane, warn = () => {}, wait = sleep, staggerMs = 2000, polls = 90, settleMs = 1000, retryMs, tries, kept }) {
  const results = new Map();
  const pending = [];
  let attempted = false;
  let loadingMs = 0;
  const monitor = async (pane) => {
    let status = "pending";
    for (let poll = 0; poll <= polls; poll++) {
      status = host.workerResumeStatus(pane.sessionId);
      if (status === "resumed") {
        await wait(settleMs);
        return host.workerResumeStatus(pane.sessionId);
      }
      // The old chat redrawn before the start hook lands can read like a menu, so a menu only counts once the hook never confirms.
      if (status === "resume failed") return status;
      if (poll < polls) await wait(500);
    }
    return status === "unexpected menu" ? status : "resume failed";
  };
  const restarted = runs.restarted();
  for (const panes of restarted.values()) {
    for (const run of panes) {
      // A second pass after a missed note can still see the original beside its live replacement.
      if (run.helperRun && run.recovery?.replacement && host.workerResumeStatus(run.recovery.replacement) === "resumed") {
        results.set(run.id, "resumed");
        continue;
      }
      const reason = resumeSessionReason(run);
      if (reason) { if (reason !== "unsupported engine") results.set(run.id, reason); continue; }
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempted) {
          await wait(staggerMs);
          loadingMs -= staggerMs;
        }
        attempted = true;
        try {
          const pane = await host.openForBot(run.botId, { label: run.label ?? undefined, cwd: run.cwd, command: run.session.template.executable,
            ...(run.helperRun ? { helperRun: run.helperRun } : {}) }, run);
          if (!pane.sessionId) { results.set(run.id, "resume held by usage policy"); break; }
          loadingMs = STARTING_MS;
          pending.push(monitor(pane).then(async (status) => {
            if (status !== "resumed") await host.closeForBot(run.botId, pane.sessionId);
            results.set(run.id, status === "resumed" || status === "unexpected menu" ? status : "resume failed");
          }));
          break;
        } catch (error) {
          const unavailable = /account.*(?:unavailable|signed out|changed)/i.test(error?.message ?? "");
          const memory = error?.message?.startsWith("Not enough free memory") ?? false;
          results.set(run.id, unavailable ? "account signed out or unavailable" : memory ? "resume failed: not enough free memory" : "resume failed");
          // The gate still counts the workers resumed just before; waiting for them to load spends no try.
          if (memory && loadingMs > 0) attempt--;
          else if (unavailable || run.recovery || attempt === 2) break;
        }
      }
    }
  }
  await Promise.all(pending);
  for (const panes of restarted.values()) {
    for (const run of panes) {
      if (!run.helperRun || results.get(run.id) === "resumed") continue;
      try { await postHelperRecovery(await mailbox(), run, "failed"); }
      catch (error) { warn(error.message); }
    }
  }
  await notifyRestartedPanes({ runs, mailbox, notePane, warn, retryMs, tries, kept, noteText: (panes) => recoveryNote(panes, results) });
}
