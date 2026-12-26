import { expect, it } from "vitest";

import { readTooLongLine, saysTooLong, tooLongLine } from "./too-long";

// who says it, and the line
const REFUSALS: [string, string][] = [
  ["Claude Code", "Prompt is too long"],
  ["Claude Code's stop reason", "prompt_too_long"],
  ["Claude on Bedrock", "input is too long for requested model"],
  ["Claude Code after its own shortening failed", "Prompt is too long · automatic compaction failed: no groups left"],
  ["Claude Code on a llama-server", "Prompt is too long · the provider said: request (17458 tokens) exceeds the available context size (16384 tokens), try increasing it"],
  ["Claude Code at its limit", "Context limit reached · /compact to continue"],
  ["Claude Code in a long conversation", "Conversation too long. Press esc twice to go up a few messages and try again."],
  ["Claude Code when nothing gives way", "Compaction failed · conversation could not be reduced below the context limit"],
  ["Claude Code when it fills up again at once", "Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row. A file being read or a tool output is likely too large for the context window. Try reading in smaller chunks, or use /clear to start fresh."],
  ["the Claude API", "API Error: 400 prompt is too long: 210,345 tokens > 200,000 maximum"],
  ["the Claude API about text and answer", "input length and `max_tokens` exceed context limit: 195000 + 32000 > 200000, decrease input length or `max_tokens` and try again"],
  ["the Claude API's stop reason", "model_context_window_exceeded"],
  ["Codex", "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."],
  ["Codex's error code", "contextWindowExceeded"],
  ["Codex on a llama-server", '{"error":{"code":400,"message":"request (56142 tokens) exceeds the available context size (16384 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":56142,"n_ctx":16384}}'],
  ["Codex before it asks its model", "Input exceeds the maximum length of 1048576 characters."],
  ["OpenAI", "Your input exceeds the context window of this model. Please adjust your input and try again."],
  ["OpenAI's error code", "context_length_exceeded"],
  ["Gemini", "The input token count exceeds the maximum number of tokens allowed (1048576)."],
  ["Gemini's CLI", "the input token count exceeds the maximum number of tokens allowed"],
  ["Gemini's CLI about one step", "generation failed; the most recent step (view_file) could not fit in the available context limit: 1048576"],
  ["Grok", "This model's maximum prompt length is 131072 but the request contains 140211 tokens."],
  ["Grok by its code", "429 too many requests: context_length_exceeded"],
  ["Grok by its input", "input length 260000 exceeds the maximum allowed length of 256000 tokens"],
  ["Muse", "The input (270000 tokens) exceeds the model's context window of 262144 tokens."],
  ["Muse by its limit", "Requested token count exceeds the model's maximum context length of 262144"],
  ["llama-server", "request (17458 tokens) exceeds the available context size (16384 tokens), try increasing it"],
  ["llama-server before it reads", "input (17458 tokens) is larger than the max context size (16384 tokens). skipping"],
  ["an older llama-server", "the request exceeds the available context size. try increasing the context size or enable context shift"],
  ["llama-server's error type", "exceed_context_size_error"],
  ["Ollama", "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length"],
  ["Ollama's cloud", "The prompt is too long: 140000, model maximum context length: 131072 (ref: 1f0c)"],
  ["LM Studio", "The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input"],
  ["LM Studio with numbers", "Trying to keep the first 12000 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough."],
  ["oMLX", "Prompt is too long: 40000 tokens > 32768 maximum context length"],
  ["a server that prints its answer as it is", "{'error': {'message': 'prompt is too long: 40000 tokens', 'file': 'request.json'}}"],
  ["EXO", "This model's maximum context length is 8192 tokens. However, you requested 10000 tokens (9000 in the messages, 1000 in the completion)."],
  ["Unsloth", "Message too long: 9000 tokens exceeds the 8192-token context window. Even with every earlier turn dropped, this prompt would still be too long"],
  ["Unsloth in front of another server", "The prompt and requested reply exceed the model's 8192-token context window. Shorten the prompt or request fewer output tokens."],
];

it.each(REFUSALS)("knows %s", (_who, line) => expect(saysTooLong(line)).toBe(true));

it.each([
  "rate_limit_error: Your organization has hit a rate limit",
  "429 Too Many Requests",
  "max_tokens: 200000 > 128000, which is the maximum allowed number of output tokens for claude-opus-5-6",
  "Claude's response exceeded the 32000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.",
  "request_too_large: Request exceeds the maximum allowed number of bytes",
  "request body must not exceed 32 MiB",
  "image exceeds 5242880 bytes",
  "input (9000 tokens) is too large to process. increase the physical batch size (current batch size: 512)",
  "Context size has been exceeded.",
  "Classifier transcript exceeded context window",
  "conversation is too long for auto mode's classifier",
  "The combined audio input is too large.",
  "Prompt too long (70000 chars / 70000 bytes; max ~64 KiB)",
  "additional instructions exceeded the main prompt context limit and was truncated",
  "spawn failed: command line too long for Windows (40123 chars > 32767)",
  "This Gemini prompt is too large for a read-only turn that cannot read files.",
  "claude exited 1 before result: Error: stream closed",
  "claude exited 3 before result: Prompt is too long",
  "serve exited 1: context_length_exceeded",
  "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null prompt is too long",
  "Grok hook failed (pre-send gate): it says prompt is too long",
  "Project folder not found: D:/notes/why the prompt is too long",
  "File refused: cannot read 'prompt is too long.txt'",
  "File refused: cannot read \"why the prompt is too long for us.md\"",
  "File refused: cannot read 'prompt is too long'",
  "File refused: cannot read \"prompt is too long - John's notes.txt\"",
  "File refused: cannot read 'why the prompt is too long today.markdown'",
  "File refused: cannot read D:\\notes\\why the prompt is too long today.txt",
  "ENOENT: no such file or directory, open C:\\notes\\prompt is too long\\list.md",
  "ENOENT: no such file or directory, open 'D:\\notes\\about prompt is too long'",
  "Error: EACCES: permission denied, open 'D:\\notes\\about prompt is too long'",
  "EPERM: operation not permitted, open 'D:\\notes\\about prompt is too long'",
  "EISDIR: illegal operation on a directory, read 'D:\\notes\\about prompt is too long'",
  "Could not open 'why the prompt is too long'",
  "No such file or directory (os error 2): why the prompt is too long",
  "[Errno 2] No such file or directory: 'why the prompt is too long'",
  "open D:\\notes\\about prompt is too long: The system cannot find the file specified.",
  "The attachment \"why the prompt is too long for us.md\" is gone",
])("leaves another limit alone: %s", (line) => expect(saysTooLong(line)).toBe(false));

it.each(["message", "turn", "chat"] as const)("reads its own line back: %s", (what) => {
  const line = tooLongLine(what, "Jennova 0.1");
  expect(readTooLongLine(line)).toEqual({ what, model: "Jennova 0.1" });
  expect(saysTooLong(line)).toBe(false);
});

it("takes no engine's line for its own", () => {
  for (const [, line] of REFUSALS) expect(readTooLongLine(line)).toBeUndefined();
});
