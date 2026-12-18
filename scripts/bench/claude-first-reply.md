# Claude first-reply timing

Use a disposable copy of the `nightly-v3.1` kit. Apply `nightly-claude-first-reply.patch` in that copy with `git apply --no-index` and copy `claude-first-reply.mjs` beside `headless-runner.mjs`.

Set `firstReplyTiming` to `true` in the ns3 Claude runner config and use a Wink build with the Claude trace marks. Run both `WC` and `PC` with the same model, effort, prompt history and memory settings. Run the pair again in fresh isolated profiles with `reverseFirstReplyOrder` set to `true`. Use the normal grading and accounting outputs to compare tasks, recall, notes, input, cache writes and output.

`claude-first-reply.json` records each original prompt attempt, including failed and censored attempts. The `warmth` field identifies the warm, warmup, boundary and cold sends. The runner and Wink trace share the host's monotonic clock. `requestToTextBudgetMs` is 700 ms less the measured time from send to the CLI's native `api-request` marker. That marker uses UTC with millisecond granularity, so intervals that include it are approximate. The join allows 1 ms of clock rounding and reports an interval within that tolerance as zero if it would round below zero. Missing or ambiguous stages are `null`.
