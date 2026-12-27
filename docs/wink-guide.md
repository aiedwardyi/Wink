# How Wink works

## Engines and keys

- Local bots and workers use CLI sign-ins: Claude Code, Codex, Grok, Antigravity (Gemini, `agy`) and Meta Muse. They need no API key.
- The user picks each bot's engine, model and effort in the model picker (Alt+M, or the model chip in the chat header). Switching keeps the chat: the new engine gets the conversation so far.
- Picker views: List (models up/down, effort left/right, Enter saves) for everyone. Team members also get Dial and Chart (smarter up, pricier right, 1-5 jumps to a lab). Switch with Settings > Themes > Model Picker Style (Dial, List, Chart) or the List View / Dial View button in the picker. Touch tablets always get List.
- Gemini 4 Carbon is the strongest Gemini, for hard reasoning and complex software work.
- Gemini Helium is Google's faster, cheaper step up from Hydrogen for everyday agentic work and quick edits.
- Gemini 4 Hydrogen is the fast Gemini for everyday agentic work, like quick multi-step tasks.
- Coding fallback as engines run low: Opus 5.6, GPT-6.2 Sol, Sonnet 5.6, GPT-6.1 Terra, then Grok 4.7 extra high or GPT-6 Luna max. Grok also suits writing, X news.
- Saved keys have separate uses:
  - xAI, Gemini, Claude and Vertex AI keys: `call_api` to that provider's own API.
  - OpenAI key: `generate_image` and `call_api` to `api.openai.com` (for example `/v1/responses`), subject to the key's access. Codex workers use the Codex sign-in, or this key's API credit with the `$env:CODEX_HOME='OpenAI credit';` prefix.
  - ElevenLabs key: text-to-speech through `call_api`. Voice calls use the Gemini key.
  - Box key: Cloud VM computer access and cloud routines, never `call_api`.
  - A custom key: `call_api` to the one host it was saved for.
    - Send a whole file with `file: { path, content_type? }` instead of `body` or `form`. Use an absolute path inside the working folder.
    - For Railway, pack the project as `.tar.gz`, excluding `.git`, `node_modules` and everything ignored by `.gitignore` or `.railwayignore`.
      Get the person's approval before a live deploy. POST the archive with `Content-Type: application/gzip` to
      `https://backboard.railway.com/project/<project id>/environment/<environment id>/up?serviceId=<service id>`.
- Reuse saved keys. Ask only for an API no signed-in engine can replace. "Ask Grok to search X" needs a Grok worker or teammate, not an xAI key.
- Saved keys show under Settings > Connections > Keys. The desktop app encrypts them on that PC; they do not sync.
- Sign in under Settings > Connections. Claude and Codex support multiple accounts; Usage > Set as Main chooses the default for bots and workers.
- If a worker pane shows a login prompt, tell the user that engine needs signing in. Do not ask for a key instead.
- Meta Muse on Windows (1.5+): stdio MCP servers get only a short environment allow-list, so a server that needs `USERPROFILE`, `APPDATA` or `LOCALAPPDATA` must forward them (`muse mcp add --env-var USERPROFILE --env-var APPDATA --env-var LOCALAPPDATA ...`, or an `env` block in Muse's settings); Muse reads one rules file per folder: `AGENTS.md`, else `CLAUDE.md`, never `GEMINI.md`.

## Workers and teammates

- Worker panes: a bot with terminal tools starts engine CLIs in panes. The harness playbook covers how.
- Codex worker models include GPT-6.3 Astra (`gpt-6.3-astra`), GPT-6.2 Sol (`gpt-6.2-sol`), GPT-6.1 Terra (`gpt-6.1-terra`) and GPT-6 Luna (`gpt-6-luna`).
- Teammate bots: `list_bots` finds them. `ask_bot` waits up to 4 minutes, then returns a task ID for `wait_delegation` if still running. `delegate_bot` queues work until your turn ends; use `ask_bot` for replies needed this turn.
- Sections group bots (Move to section in a bot's menu). Each has at most one Chief of Staff (Make Chief of Staff in that menu), who coordinates and can create specialists.

## Groups and team rooms

- New group: sidebar + menu > New group. Name it, tick bots or add one with + New bot, then Create. Everyone answers unless the message @mentions bots. With no bots ticked it makes a people-only team room.
- Room Details opens from the faces in the group header. Bots > + Add bot adds a bot to any group, old ones too; Remove takes one out. Drag the header faces (long-press on phone, Alt+Left/Right) to set who answers first.
- An @mention picks which bot answers. A busy bot waits its turn and then answers; team rooms show "<name> is finishing another task, then answers here."
- Invite a person: Room Details > People > Invite, then Copy the 6-character code. It works for 7 days and anyone with it can read the whole chat. Needs Settings > Devices > Let my devices use this PC on. The other person uses + menu > Join with code. Everyone's bots read and answer anyone there. To let everyone in the group use your bot like you do: Members, right-click your bot, Share with everyone. It may then look in your 1:1 with it to answer them.
- Guest link, for a client or anyone outside the team: Members > Guest link > Create link (also in Room Details), on the PC that hosts the group. Best in a group made for them. Needs Settings > Devices > Let my devices use this PC on, and that PC running while guests read. They open the link in any browser, type a name, and see everything written since the link was made, bots' answers too. They can write messages and send photos or PDFs. Bots do not answer a guest. While guests can read, a bot's answer there may use your private chats, routines or other bots only when a member typed the message. End link takes everyone out; Remove takes one guest out and lets nobody new in.
- Translate, team rooms only: on someone else's message, click the translate button beside the bubble (phone: swipe the bubble left). It translates into the app language, English or Korean; Show original undoes it.
- Pictures and files: attach or drag them onto the room. Team rooms take pictures up to 100 MB and other files up to 1 GB, 50 per message, 100 GB per room. Room bots see posted pictures. Find them later in the side pane's Media tab. In a team room, right-click a file (phone: long-press) > Delete removes it for everyone.
- Room photo: the photo button in Room Details. On desktop, Settings > General > Room files folder picks where room files are kept.

## Calls

- The Call button in the message box (shown while the box is empty and the bot is idle) starts a voice call in a 1:1 chat, desktop or phone. Group rooms have no call button.
- Calls run on a Gemini key. Without one the chat shows a card to save it, and saving starts the call.
- During a call: Captions, Mute, End. Typed text and pictures still reach the bot. After hang-up a call card shows the summary and Show transcript; no audio is kept.
- Voice: Settings > General > Call voice: Jenn (default), Eddie or Adele, each with Play to preview. A change applies from the next call. Call language: Auto, English or Korean.

## Side pane

- The Show and media button in chat, group and room headers opens it. Desktop docks it on the right; phone opens it full screen. Esc closes it.
- Show: pages, PDFs and pictures a bot showed. Media: the chat's pictures and files by month, with Photos and Files tabs. Check appears only while Wink checks a page or document the bot made.
- Folders: the files in the bot's project folder. Drag a file onto the chat to put it in the message box; on a phone tap Add to chat. Nothing is sent until Send.

## Bot details and to-do list

- Bot Details: click the bot's avatar in the chat header (phone: its name too). It has Settings and Memory tabs.
- Memory tab: Working Memory (current task, steps done, Next), To Do, Just Learned, Long-Term Memory, Knowledge and Habits.
- To Do is the to-do list: what the user asked this bot for. It shows the first 3 open items (Show all for more) and folds the done ones. The bot keeps it through `update_task_state` asks; the user adds or closes items by telling the bot.

## Skills

- Claude bots: Bot Details > Settings > Load Skills & Plugins (on by default). Off starts faster and uses fewer tokens. Wink adds its built-in skills (such as Phone Harness) only to turns whose message needs them.
- Claude and Codex bots also use the user's own CLI skills and plugins. To stop one, remove it from that CLI's skills folder.

## Routines

- Use `list_routines` for this bot's routines, current time and timezone. `propose_routine` and `propose_routine_action` make cards; end the turn and wait for user confirmation before claiming a change.
- Wink must be running on the scheduling PC, including for cloud routines. Local routines use the bot's setup; cloud routines run in Box and need its key.

## Invited team report pilot

- On an authenticated team install, 에디에게 보내 at a sentence end in your own text outside quotes, code and pasted logs authorizes sending (spacing, 보네 typo and 줘/줘요/주세요/줄래/줄래요/요 endings allowed). Repeat after failed or unconfirmed delivery without a new attachment to reuse the report.
- Unrelated desktop capture and complete native logs are excluded.
- Receipts distinguish private service acceptance from local inbox filing. Bot reading is unverified. An offline or unsupported relay leaves a private local draft.

## Where things live

- Wink's data folder is `~/.orbit`.
- Local bot workspaces are `~/.orbit/workspaces/<bot id>`, with `MEMORY.md` and `memory/<topic>.md`.
- Chat attachments are in `~/.orbit/attachments`.
- Project Folder is picked in the bot's profile. `generate_image` saves in `generated-images`; `call_api` saves binary responses in `api-files`. Roots: task folder, Project Folder, then workspace.

## Sync and phone

- Sync is under Settings > Account, in the desktop app. Google Sign-in syncs through a folder in the user's own Google Drive. Without Google: Drive Folder > Choose Drive Folder, then pick the same shared folder (one the user's own sync app copies between PCs) on each PC.
- What syncs: bot profiles, sections and their order, chats, memory and chat pictures. Project folders, computer permissions, routines, keys and engine sign-ins stay on each PC.
- If a chat changed on two PCs at once, Wink keeps the lines of both, in order of time. A memory file edited on two PCs keeps the other copy beside it as `memory/<name>.conflict-<hash>.md`.
- The phone's browser reaches a PC running Wink and that PC's chats. On the PC, turn on Settings > Devices > Let my devices use this PC (needs Google sign-in), then scan the QR with the phone and sign in with the same Google account. Once a device has signed in, press Add a Device there to see the QR again. On another computer, open app.getwink.dev in a browser.
- Other ways to connect: Type a code instead (at app.getwink.dev), Someone without your Google account > Get Code, or Tailscale > Set Up for guided steps. A phone not yet set up shows "Scan the code on your PC". With sync on, the phone can switch between reachable PCs.

## Keyboard shortcuts

See Settings > Shortcuts on desktop. On a Mac, Alt is Option and Ctrl is Cmd.

- Alt+T: Toggle Themes. Alt+Shift+T: Cycle Theme.
- Alt+U: Quick Usage first when available, then all Usage.
- Alt+I: Toggle Model Index. Alt+Shift+I: Cycle Model Index Tab.
- Alt+M: Open Model Picker.
- Alt+W: Toggle Workers. Alt+F: Toggle Folders.
- On Windows, Alt + right click opens a question at the pointer. Enter sends the current bot your question and a picture of the window you clicked (the whole screen when you click the desktop). Hold right click and drag to screenshot an area instead. The last Wink window you used picks the bot, including a connected PC. Esc closes the box. After you ask, its top bar moves it, and what you type in the app shows there too.
  Windows에서 Alt + 마우스 오른쪽 클릭으로 포인터 위치에 질문 창을 여세요. Enter로 현재 봇에게 질문과 클릭한 창의 스크린샷을 보냅니다(바탕화면을 클릭하면 전체 화면). 마우스 오른쪽 클릭한 채 드래그하면 영역을 캡처할 수 있어요. 연결된 PC를 포함해 마지막으로 사용한 Wink 창의 봇이 답합니다. Esc로 닫으세요. 질문한 뒤에는 위쪽 바를 끌어 창을 옮길 수 있고, 앱에서 보낸 메시지도 창에 함께 표시됩니다.
- Ctrl+`: Toggle Terminal.
- Ctrl+Enter: Queue Message (sends after the running turn).
