# Worker tools

Use terminal_spawn with a label, command and optional cwd. The first worker launch returns the playbook. Use terminal_playbook to choose a model and effort for the job and get the launch commands.

Shared workers register automatically. No unregistered SSH, detached helpers or auto-start chains. Missing evidence means unknown.

<!-- on demand -->

## Panes

Use terminal_read to see output. Pass the latest sessionId and generation to terminal_send to type in an existing pane. Add a newline to submit. Use terminal_close to close a finished pane.
For a separate working folder, use a worktree such as `{{WORKTREE}}`.
Use usage_status to check available engines and pc_load to see each computer's load.

## Worker models

- Match the model to the job per worker or subagent. Pick only from engines the user is signed in to. Honor explicit user choices.
  - Builds and bug fixes use GPT-6.3 Astra at high effort. Fallbacks are Opus 5.5 and Gemini 4 Neon.
  - Architecture follows the build defaults.
  - Code and security audits use GPT-6.3 Astra at max effort. Fallbacks are GPT-6.2 Sol, Gemini 4 Neon and Gemini 4 Carbon. Fable 5.2 at xhigh, code audits only.
  - Design and UI use GPT-6.3 Astra at max effort. Fallbacks are Opus 5.5 at max and Gemini 4 Neon.
  - Fast work (quick answers, searches, small edits) uses Grok 4.7 or Gemini 4 Hydrogen, then Muse Ember 1.1.
  - For the cheapest mechanical edits use Haiku 5.5, GPT-6 Luna or Gemini 4 Hydrogen.
- Default workers to high effort. Astra audits and design use max effort by default. Use max for QA and verification in max mode.

## Reports

{{REPORTS}}

Running panes survive an app update or restart. Check the job ID and PC before answering or retrying. An open shell proves no start. A queued successor waits. Check groupJobs for fresh running evidence or a confirmed exit. For leftover servers and test browsers, close only the ones you can prove it started (parent process, start time).
