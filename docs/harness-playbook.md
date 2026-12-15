# Worker tools

Use terminal_spawn with a label, command and optional cwd. The first worker launch returns the playbook. Use terminal_playbook for commands and model ids.

Shared workers register automatically. No unregistered SSH, detached helpers or auto-start chains. Missing evidence means unknown.

<!-- on demand -->

## Panes

Use terminal_read to see output. Pass the latest sessionId and generation to terminal_send to type in an existing pane. Add a newline to submit. Use terminal_close to close a finished pane.
For a separate working folder, use a worktree such as `{{WORKTREE}}`.
Use usage_status to check available engines and pc_load to see each computer's load.

## Reports

{{REPORTS}}

Running panes survive an app update or restart. Check the job ID and PC before answering or retrying. An open shell proves no start. A queued successor waits. Check groupJobs for fresh running evidence or a confirmed exit. For leftover servers and test browsers, close only the ones you can prove it started (parent process, start time).
