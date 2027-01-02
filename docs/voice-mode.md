# Voice in Wink

Decision doc, 2026-08-14. How bots speak, and how you hold a conversation with
one.

## Shape

```
Renderer (src/)                        Harness (server/)
├── lib/tts/index.ts   the speaker     ├── tts/speech-text.ts  markdown → speakable
│     queue · prefetch · interrupt     └── tts/elevenlabs.ts   verify · voices · synthesize
└── components/CallView.tsx
      Apple STT endpointing            POST /api/tts/prepare → utterances
                                       POST /api/tts/speak   → mp3 bytes
```

One voice provider: **ElevenLabs, bring your own key**. No local model, no
second provider, no fallback ladder — if there is no key, voice is off and the
buttons say so.

## Why the key stays on the harness

The renderer never talks to ElevenLabs. `GET /api/config` reports
configured-or-not booleans and nothing else, which is the same rule every other
credential follows, and it is worth more than a saved round trip. So the app
asks the harness for audio and the harness holds the key.

Two states worth distinguishing, because they need different instructions:
`configured` (a key is saved) and `ready` (a key *and* a chosen voice). Speaking
without either throws `NoVoiceConfigured`, which the route turns into a 409 —
"you haven't set this up" is not a provider failure and should not look like one.

## The spoken register

The half that decides whether this is pleasant. Agents write for a screen:
fenced code, file paths, tables, link soup. Read aloud verbatim, a diff is four
minutes of punctuation and `server/drivers/acp/core.ts` is "server slash drivers
slash a c p slash core dot t s".

`speech-text.ts` says the prose, names the artifacts, drops the syntax. It also
splits into utterances, because that is the unit of work — one request, one clip,
and the client fetches the next while the current one plays. One request per
utterance rather than the streaming-input WebSocket: same perceived latency, far
fewer moving parts, and no socket to leak when a turn is interrupted.

## Call mode

**Half-duplex, on purpose.** The dictation helper is `SFSpeechRecognizer` on raw
`AVAudioEngine` input with no acoustic echo cancellation. A microphone left open
through playback transcribes the bot's own voice back into the conversation and
the two of them talk forever. So the mic is live only when the bot is not
speaking, and interrupting is a tap, the Space bar, or Escape. Full-duplex
barge-in needs AEC on the capture path — a real follow-up, not a footnote.

**Turn detection stays native and local.** A buffer-backed
`SFSpeechRecognizer` does not emit `isFinal` just because the speaker becomes
quiet; it finalizes only after its audio stream ends. Call mode therefore starts
the native helper with a silence timeout. Once a non-empty transcript stops
changing for 850ms, the helper stops capture and calls `endAudio()`, which
produces the final transcript sent to the renderer. Composer dictation omits the
timeout and keeps its press-to-stop behavior. No cloud STT or bundled VAD model
is involved.

**Narration is what makes it bearable.** An agent turn is 5–60 seconds of tool
calls, and silence that long reads as a dropped call. Every activity chip the
harness narrates is read aloud as it happens. The phrase is computed once,
server-side, into `tool.spoken` at fold time — so the chip you see and the phrase
you hear cannot drift apart.

**Approvals are spoken.** A `request.opened` card is read out and answered with
"yes"/"no". Anything that is not clearly a decision is refused and re-asked:
consent must never be inferred from a sentence that merely contained the word
"sure". Non-permission questions are read too, and the next complete spoken
turn is returned as the answer, so an agent asking for input does not strand the
call behind an invisible card.

**Latency, honestly.** Endpointing is 300–700ms and time-to-first-byte is
~100–250ms, against an agent turn of 5–60s. The agent dominates by 50–100x, so
voice choice is a quality decision, not a latency one. The way to make a call
feel conversational is to put the bot you call on a fast model and let it
delegate real work to specialists over `ask_bot` — no new machinery required.

## Live call

The phone icon in a chat header opens a live call: open mic, a Gemini Live
voice, and the bot still doing the work. The voice is the mouth, the bot is the
brain. It runs in any browser, phone first; the desktop app keeps Call mode.

- **Key stays on the PC.** `POST /api/bots/:id/call/token` mints a 1-use token
  with the brief, voice, tools and VAD locked in (REST field
  `bidiGenerateContentSetup`). The page only sees the token. No key: the
  existing Gemini key card lands in the chat, and saving it starts the call.
- **Lines are rows.** What you say and what the voice says go through
  `/call/lines` as chat rows tagged `call`. `isVoiceLine` keeps them from
  settling, streaming, counting unread or being quoted as the bot's answer.
- **Work waits for a yes.** The voice proposes work (`propose_work`), the bar
  shows "Send: <order>?", and a tapped or spoken yes (en/ko, `consent.ts`) sends
  it through the normal send route as a `call.order` row. 45 s with no answer
  expires it.
- **Reports come back.** When a voice order or a message typed during the call
  settles, the reply goes to the voice as a `[Wink]` line (`realtimeInput.text`)
  and is spoken in 1-3 sentences. Other context rides the next text, never a lone
  `clientContent` (that leaves the turn open and the voice stops answering). Paths,
  ids and long numbers are spoken as a pointer to the chat. The voice never says
  done before the bot does; a slip is corrected and counted.
- **Language.** The voice answers English or Korean in kind; any other language
  gets the app language. One voice per call: every setup names it.
- **Stats.** `/call/end` appends one line to `diag/live-call.jsonl`, also for an
  OpenAI call and for a start that was given up: its `start` says how far it got.
- **One call at a time.** A call that opens on another device ends the one
  before it as if End was pressed there (`voice.taken`, `server/one-call.ts`).
- **A request joins the running turn.** The OpenAI voice sends it like a typed
  line. The first text the bot begins after reading it is read out at once
  (`server/voice-outcome.ts`), the end of the work is told after it. An engine that
  does not say when it read the line only gets the end told; Gemini queues it.
- Live code is a lazy chunk; chats without a call pay nothing.

## Rejected

| Option | Why not |
| --- | --- |
| OS voices (macOS/Windows) | Audibly synthetic; would cheapen the feature |
| Piper | Same complaint, one tier up |
| Kokoro-82M in the renderer | Genuinely good and free, but it is a second provider, a 2.2MB chunk, an ONNX runtime and a first-run model download. Simplicity won. |
| Cartesia | Cheaper and faster to first byte, but a second provider earns its keep only once one is not enough |
| ElevenLabs Agents | Its custom-LLM `cascade_timeout_seconds` maxes at 15s and agent turns exceed that; it also wants to own turn-taking and tool calls, which is what the harness owns |
| ~~OpenAI Realtime / Gemini Live (speech-to-speech)~~ | Superseded by Live call: the voice is only the mouth, the bot stays the brain |

## Known gaps

- **Call mode is macOS-only**, because dictation is. Live call covers browsers; not yet the desktop app.
- **Rooms don't speak yet**, though per-bot voices already exist (`bot.voice`).
- **No spend meter.** ElevenLabs bills per character. Auto-speak is off by
  default partly for that reason, but the app should eventually show usage.
- **No voice barge-in** — see half-duplex above.

## Failure boundaries

- Intentional microphone stops (playback, hang-up, or replacement) do not emit
  a natural `speech:end`; otherwise the renderer could reopen capture during
  the bot's audio.
- Call phases are updated synchronously alongside React state, so a helper exit
  in the same event-loop turn as a final transcript cannot observe a stale
  `listening` phase.
- Leaving the bot view owns and ends its call. A hidden overlay cannot leave a
  microphone session or a stale `currentCall` behind.
- Synthesis requests are abortable from the renderer and individual utterances
  are capped server-side to bound accidental hosted-voice spend.
