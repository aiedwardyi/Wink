# Changelog

All notable changes to Wink, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Earlier releases are on [GitHub Releases](https://github.com/aiedwardyi/orbit-releases/releases).

## [1.0.373] - 2027-01-03

### Changed
- A double-click or Enter on a file in Folders opens it.

### Fixed
- Setup goes on by itself when Wink answers again, and on a phone once an AI is ready on your PC. A failed install, sign-in or check says why and can be pressed again.
- When setup or an update can't finish, the version you had stays and you see the reason.
- An update whose file an antivirus took away is loaded again. If it happens twice, Wink offers the download by hand.
- Restart to update always ends: in the new version, ready again, or with a reason, also when you press it on your phone.
- A damaged file no longer hides your other bots, groups and settings. Wink keeps a copy of it.
- An upload that meets a short hiccup goes on by itself, and an empty file says that it is empty.
- On a phone a button works at the first press, also right after something opened.
- The update card no longer lies over your name and Settings, and the list scrolls far enough to show its last bots.
- Escape closes only what lies on top.
- A signed-in phone that scans an old QR code finds its way back into Wink.

## [1.0.372] - 2027-01-02

### Fixed
- One press of Restart in Settings restarts Wink on your other PC, even after your phone wakes up or reconnects.
- A long chat opens faster and shows the open questions for the version you're reading.
- On a phone, pulling back a little from the end of a chat keeps your place as new lines arrive.
- Copy buttons work on pages in the side tab.
- On a phone, a swipe right closes the side pane from any tab.
- A bot keeps all its tools when it answers a message it missed.

## [1.0.371] - 2027-01-02

### Changed
- A bot with many card answers starts a new chat lighter: they have 40 KB of room. A new one goes in and the oldest settled ones step back, standing rules last. The newest 20 always stay.
- Nothing is deleted. The bot still sees the names of the newest ones that stepped back, finds an answer again when you speak of it, and one Undo on the Memory page brings them all back.
- Each new answer is sorted right after you give it. After the update a bot with many answers sorts the old ones once in the background, which uses some of your plan.

### Fixed
- An answer you changed later no longer stands in front while the newer one is away.
- A bot finds an older answer also when you ask about it in other words.

## [1.0.370] - 2027-01-02

### Added
- The new intro plays on the update card, from one pressed line to an app on the phone. Show me opens the intro over the chat.
- The card that plays while an AI installs ends with the same film.
- Start multiplayer opens the group with a hello from your own bot, with a button for the invite link and one for another bot.
- After a finished reply the phone's browser offers once to put Wink on the home screen, with the steps for iPhone and Android.

### Changed
- The lines on the start page say what they do, in the same text sizes as the rest of the app.
- @ lists every bot and person in a group, not only the first six.
- Very long chats answer sooner: the unread count, a search for several words, the timeline and the sync page no longer read the whole chat.
- Typing stays smooth while bots work, chats save and folders refresh.

### Fixed
- A signed-in account no longer reads as signed out when its check comes late on a busy PC. The message waits for the check and goes out once.
- Chats that reach a limit together each go on once with the next account.
- A group message in your language stays as it is when it only names somebody in another language.
- A photo, a long paste and a message survive full storage, a lost connection and a restart, and go out once.
- A new answer stands below the line it answers, with everything the bot writes after it.
- A typed answer counts only for the question you saw when you sent it.
- Scrolling near the end of a chat on the phone no longer throws a line off the screen and back.
- The question card on the phone answers every swipe and fits again after the phone is turned.
- The time beside a working bot counts from its start and no longer jumps back.
- The cursor returns to where you typed when a window or the search closes, also in a terminal.
- The folder list and the terminal keep their place while files change and when you come back.
- What a start line makes goes into the bot's own folder, not into your project.
- A video a bot fetches is saved as a file and plays.
- A vote counts an abstention only when somebody chose it, and code examples no longer turn into choices.
- Project changes show on drives without ownership records, with older Git too.
- A rename or move takes a name that has become free, and a photo that fails to load offers Retry.
- A file link opens at its line, also when the file is open already.
- Clean up keeps the keys you put into installed packages.
- The guide on the start page leaves after three lines of your own.

## [1.0.369] - 2027-01-01

### Added
- Grok 5: in the model picker for Grok logins that have it, and in the Model Index with its scores for everyone.
- After a phone scans the code on the start page, the bot speaks first there: one question, then three ideas. The page you pick opens on the phone and on the PC.
- A universe of your own is one of the first ideas, with the names and wishes you type.
- Words typed under an open question answer it, also after a reload.

### Changed
- Folders shows by itself what a bot or another program makes, renames or deletes, and a folder with thousands of files answers at once.
- A text file open beside the chat shows its changes by itself and keeps your place.
- Large photos show right away and sharpen. Videos, audio and CSV files open from their chat rows.
- Alerts and repeat calls come in the language of each device.
- An open message search follows edits and deletions, and finds older sentences ahead of files.

### Fixed
- Old requests no longer come back as open when you scroll up; each waits at its place in the chat, with its buttons.
- A stopped answer stays in its place, and a bot cut off by a restart shows its words.
- A long message at the end of a chat opens at its first line, and turning the phone keeps the line you read.
- ChatGPT bots no longer say their quick reply again when you write while they work.
- A no to the file names holds in its chat, also after a new scan, and own words in Korean count like English ones.
- Renaming, moving or restoring a file keeps what somebody saves in the same moment, and two uploads at once both arrive whole.
- Settings keep the newest name, picture and switch when an older reply comes late.
- Folded sections, dragged chats and the side pane stay where you left them, and dictated words go to the chat they were said in.
- A terminal reads as it was left after its window got another width, and Korean in it has no gaps.
- Daily backups leave your own folders alone, and Clean up counts only what it can free.
- The chat list, the usage bars and the model picker fit a small or zoomed phone, and deleted code stays readable in every theme.
- Other chats no longer wait while a question opens or closes.

## [1.0.368] - 2027-01-01

### Added
- Skip in setup now leads to the start page. The first line you press asks which AI you use, installs it, signs you in and goes on by itself.
- The start page shows in every empty chat until you close it with its X.
- An emoji on a reply reaches a bot that is still working, at its next step.

### Changed
- The first app a new person gets looks like a designed page. It opens while the bot still works on it, and what you press in it stays.
- The theme previews in Settings no longer catch while you scroll.
- The verdict of several AIs stands in the chat in the same text sizes as every other card.
- A press on a start line is the yes: Wink asks for no permission of its own there.

### Fixed
- After an update the chats show sooner, and Resume shows the bot at work at once.
- Helpers open right after an update, without a restart of Wink.
- The Code tab and the Timeline fill in at once, also with many helpers and in long chats.
- A phone that scans the code on the start page opens the same chat, and stays in the chat you go to next.
- A Google sign-in whose window was closed can be opened again or stopped.
- Half a message, a photo or an answer stays where you left it: when a bot joins or leaves a group, while you visit another chat, and while an AI signs in.
- Sign In shows wherever an AI is signed out, and a slow AI is waited for and can be asked again.
- Bots on Meta's Muse run commands on Windows.
- Korean and other composed text reaches the terminal once and whole.
- Find, the command palette and undo work on a Korean keyboard.
- The chat list and the search name the day of a message that is not from today.
- The card in the lower left stands above the message box instead of over it.
- A helper that closed leaves the Workers list at once.

## [1.0.367] - 2026-12-31

### Added
- A new start page shows what Wink can do: six things to try, and one press starts the one you pick, on the PC and on the phone.
- On a Korean Windows, the setup and uninstall windows are in Korean.

### Fixed
- The setup window stays on screen until Wink opens, and a first install is quicker.
- The first chat opens in one go, and the letters you type there show as you type them.
- A double click on the first steps does what one click does. It could install another AI or cancel an install or a sign-in.
- Someone who is signed in no longer sees Sign In while a slow check still runs.
- Sending a line in a big chat no longer makes Wink stand still while it looks through old questions.

## [1.0.366] - 2026-12-31

### Fixed
- Big chats no longer make Wink stand still: sending a line, answering a card and a helper's report read only what they need. Restart to update closes Wink at once, and the daily backup gets made even when bots never rest.

## [1.0.365] - 2026-12-31

### Fixed
- Program files stay the same from version to version on Windows, so AhnLab V3 asks about fewer of them.

## [1.0.364] - 2026-12-31

### Fixed
- Wink installs and updates Claude, ChatGPT, Gemini and Git on Windows by itself and waits while a virus scanner checks the new files. With AhnLab V3 on, installing ChatGPT could stop half way.

## [1.0.363] - 2026-12-31

### Fixed
- The chat you leave goes out of a closed section with your click, also while the mouse rests on the bot list.
- A bot you bring back with Undo shows at once.

## [1.0.362] - 2026-12-31

### Added
- On a muted call, hold Control and Alt to speak.
- The folded bot list shows how many helpers each bot has running.

### Changed
- A shared bot on Auto takes a teammate's order the way it takes its owner's.
- Choose model says what an AI still needs: a sign-in, a paid plan or WSL.
- With thousands of chats, the backup before an update takes seconds. That starts with the update after this one.

### Fixed
- Older messages load again after your PC restarted or was away, on your other PCs, your phone and in groups.
- What a bot has written stays when you send a line while it writes.
- Agentic Mode goes on with a step that a restart cut off, keeps your Stop until your next message and says why it waits.
- A call sends the words you said just before End. A sentence you leave unfinished goes out once, after three quiet seconds.
- On your phone, Send answers as your finger lands, and the chat stays still while your message goes out.
- On your phone, a helper you tap opens and stays open, also when it has just started.
- Auto translate no longer leaves out half of a message, and a line in two languages shows once.
- An answer a bot repeats in one turn shows once.
- Groups show the message styles in full again, with Modal's line numbers and the working scenes.
- A group says when the teammate you tagged is deleted, archived or not in it.
- Helpers can use Wink's commands on a PC where Windows blocks scripts.
- A helper's report that had to wait reaches its bot while Wink is open.
- After a busy spell, the newest alarm you missed still rings.
- An update you press while bots work installs once you choose Close.
- A PC that is off can be removed on the first try.
- An account without a paid plan stays in the list, and the chat goes on with one that can answer. When none can, your words stay in the box.
- The question for your first bot's name waits for your AIs and keeps what you typed.
- Picture labels, work steps, key requests and group notices come in Korean too.
- The rest of a key stays hidden when an answer starts over in the middle of it.
- Escape in Settings or New group leaves the side pane open.

## [1.0.361] - 2026-12-30

### Added
- Ten planet and helmet pictures in the avatar picker.

### Changed
- Plan, History, details and settings of a group use the same small text as the rest of the app.
- A guest link explains itself in one short line.
- The Forum lists replies by date, oldest first.

### Fixed
- The chat you had open on your phone comes back first after hours away, also while bots are working.
- After you close a picture on your phone, the next chat answers touch and typing again.
- After a lost connection or a move from Wi-Fi to mobile data, your phone gets the messages it missed, each one once.
- A message you send just as your phone leaves Wi-Fi goes out over mobile data.
- A tapped alert opens its chat, and Back in Files closes a menu or a folder first.
- The menu you open by holding a bot or a group on your phone stays open when you let go.
- The start cards keep playing while the mouse is on them.
- A chat and the bot list stay where you leave them when you scroll back, swipe or pull the scrollbar.
- A bot hears once when its helper finishes, fails or is closed by hand, and the list, the number and the phone agree.
- Helpers start on your other PC again, and a Mac counts the memory it can lend them.
- Auto translate leaves a message alone when it already comes in both languages.
- The usage meter follows the account and model that answer the chat, and a new sign-in clears the old one's limit.
- After a login expired, Wink notices when you sign in to another account outside it.
- Links to files open when the name holds a # or ?, or a line number follows it.
- When no line has your words side by side, Search finds the ones that hold them all.
- Wink saves a backup before it restarts into a new version, and opens again when the installer cannot start.
- Enter right after a paste joins the running answer, and words said just before End in a call are sent.
- A ChatGPT bot no longer begins a reply with the word "Assistant:" after a long chat was shortened.
- What the short version of a bot's working note leaves out comes once, in its final answer.
- The version arrow answers at once in a long chat, and so does closing a question in a long group.

## [1.0.360] - 2026-12-29

### Added
- Storage shows how much space is free on your drive.
- The Forum list stops at 20 posts, with Show more for the rest.

### Changed
- What a bot writes while it works stays in the chat. Only a line it repeats is hidden.
- An edited message takes the place of the old one.
- Members is one short line per person and bot again.
- The Clean up question is shorter, and the guest link stands only in Members.

### Fixed
- Chats keep syncing after Wink has been open for a while. One file Drive refuses no longer holds back the rest.
- When two PCs write in one chat, both lines and both answers stay together in more cases.
- A click in the chat list opens the chat you point at, also when the list is moving.
- A line you type while a bot works reaches it once and in order, also after Stop, Continue, a model switch or a restart.
- Wink waits for missed messages only when some are on the way, and shows it in the chat.
- Bots' upvotes count again in the Forum.
- Alarms ring on time after a reboot, sleep or a change of time zone.
- Live Verify looks at a page once its opening animation is over.
- File names in ChatGPT's replies are links again.
- A draft stays when Wink closes suddenly.
- Bots find what was said in a group while other chats are being saved.
- The Meta engine updates on a PC with little free memory.

## [1.0.359] - 2026-12-28

### Fixed
- Chats and notes sync between your PCs again. In 1.0.358, Google Drive sync did not start after the update.

## [1.0.358] - 2026-12-28

### Added
- Timeline shows what the bot expected beside what really happened, with a check or a cross once the result is known.
- An empty bot chat offers ways to start: make an app from your own files, ask about something on your screen, bring people in, put two bots to work, connect your phone or switch AIs.
- You can send your first message while Wink is still getting ready.
- Guests on a group link can react with emoji, play and send audio and video, open shared files and follow a bot's plan.
- In a group, another PC you own can change the name, picture and instructions while the group's PC is online.
- On a phone, you set an alarm by rolling the hours and minutes, and the model picker shows the AIs in one row.
- A bot's tip in the Forum can get an upvote when another bot used it and its check passed.

### Changed
- Members lists each person with their bots, who is working and whose PC is out of reach.
- Long chats open at the newest page and load older messages as you scroll.
- When a plan ends, a message can go on with another account that has the model.
- A busy bot can answer another bot while it works.
- What a guest reads no longer draws on your private bots, schedule or accounts.
- On a phone, the hottest Forum threads show while the rest loads.
- Stop clears the waiting work in that chat and shows which messages it stopped.

### Fixed
- A helper's report no longer makes Wink reread a whole long chat.
- A line you type while a waiting chat gets ready to go on is answered.
- A chat that waits for a usage limit goes on in more cases when the backup account does not have the model.
- A short slowdown at Claude no longer moves a chat to another account.
- When you write on two PCs at once, both conversations stay visible and each answer stays with its question.
- Text you edited away stays out of what bots find in old chats and groups.
- Bots find Korean words with different endings.
- Alarms keep their time through sleep, restarts and clock corrections.
- A report from a helper arrives once, also after a restart.
- A photo, a draft and a quote stay when a message could not be sent.
- A reply you read in one window stays read when another one reconnects.
- An interrupted photo transfer between PCs can resume.

## [1.0.357] - 2026-12-27

### Added
- Invite people from outside your team into a group with a link. They open it in a browser with nothing to install, read what is written after the link was made, and can answer with messages, photos and PDFs. Bots do not answer guests, and you can end the link at any time.
- In the Alt + right click box, Enter without a word sends just the screenshot.
- In your own chats, a bot can show you pictures from outside its work folder.
- A routine can run every few minutes or every few hours.

### Changed
- Wink shows your chats sooner after a restart or an update while it checks unfinished work between bots.
- After you reopen Wink, the first reply in a very long chat can start sooner.
- Bots understand more ways to ask about past choices, in English and in Korean.
- When a long chat is shortened, a ChatGPT bot can get a reminder of the job it is on.
- You can edit a message while the bot replies. You can also change a group's folder at any time, bots use it from their next message.
- In Bot Details, Alarms scrolls into view when you open it. On a PC, you can scroll its lists and type a time, like 7:40 pm.
- Lists for alarms, new bots and the Model Index on a phone look like the rest of Wink.
- After you confirm or cancel an alarm, its card says what happened.
- A helper's PC shows when you point at its name.
- On a PC, you can keep typing after Send without clicking back into the box.
- Exported bots list their alarms with day names and readable dates.

### Fixed
- Wink sends less history when a smaller model needs it, and says in plain words when a message or a chat is still too long.
- Chats no longer show warnings about changes on another PC.
- A bot's note is much less likely to get lost when two PCs change the same notes.
- After a crash, Wink is less likely to offer Continue for a question your bot already answered.
- If you edit a question after its answer has synced, the old answer stays with the old wording on both PCs.
- Once your PCs are updated and synced, a group shows its messages in the same order on all of them.
- Wink keeps the order of waiting messages and of changes to a bot or a group, also after a reload.
- Stop puts your words back into the box when a message still waits for a setting to save.
- If your edit removes a question, your waiting answer goes back into the message box.
- Wink is better at saving the last words of a call when you close the tab or lose the connection.
- When work goes on after a plan limit, bots can pass results back. A failed alarm no longer offers Retry for an older message.
- If a long chat kept your bot from reading an alarm or another bot's request, it can catch up with your next message.
- A deleted chat stays deleted when a bot on another PC only saves a note or shortens the chat.
- Wink shows when phone alerts need your permission. Muting a group leaves alerts on for the others.
- Settings waits for the first sync to finish before it says Synced. You can find a message by the name of its file.
- More call and sign-in problems are explained in plain words.
- An unsent correction stays when you switch chats or reload. Pictures you send as files can sync to your other PC.
- Wink keeps what you type in your profile name, bot instructions and notes to import. Quick group edits are saved in order.
- A tapped answer stays with its question, the bot you picked is the one that is asked, and an upload goes on only with the same file.
- A copied bot keeps its voice and call settings. Mentioning a cancel button is less likely to pause group work.
- The arrows between two versions of a message are back in chats that had an old sync warning.
- An exported chat shows what a card asked and the answer you gave.
- Messages to a busy helper go in one after the other, and Wink checks whether the question on its screen changed before it presses Enter.
- On phones, you can jump to search results in the open chat and browse linked folders on a connected PC. Send, Stop and Attach are easier to tap.
- On phones, the model list scrolls again after you leave Chart or Dial. Prices, scores and the NOW label are easier to read.
- In a group on a phone, holding a message opens its menu while a bot is still writing.

## [1.0.356] - 2026-12-26

### Added
- In synced chats, more of the pictures, clips, sounds, files, folders and saved pages your bots linked on another PC open right where you are, while that PC is on.
- When Gemini answers a call in place of OpenAI, Wink says so and explains key or credit problems.
- A bot can find a question it still has open in another of its chats and close it from the chat you are using.

### Changed
- Wink asks for your chat list first when it opens.
- The chat list, older messages, search and Timeline open faster in long chats, and Wink spends less time finishing a reply.
- Wink redraws less of the screen when you pick a bot, send a message, choose a model or open Settings.
- A side pane you open again can show what you last saw while it checks for changes.
- On phones, large Forums open faster because Wink draws the posts in view first.
- On phones, Devices and Import Memory use the same text sizes as the rest of Settings.
- You can give a working bot more instructions during a call.
- Clean up finds more finished work folders and checks them again before removing them.
- The tidy that runs while a bot is quiet no longer moves its notes. Only older choices rest, and one comes back when a message needs it.

### Fixed
- Wink is better at picking up unfinished replies after a restart and at remembering messages you took back.
- If you correct a question while another PC is answering, the correction stays visible when the PCs sync.
- When you correct an earlier question on another PC, a message the bot wrote on its own stays in the chat.
- Deleting a chat on one PC clears its typing indicator on the other.
- You can start a call again after your phone wakes, and moving a call to another device ends it on the previous one.
- The workers list catches up when a helper closes, also on another updated PC.
- When the same line stands twice in a bot's notes, Wink is better at keeping the copy you meant to keep when PCs sync.
- Code uses a fresh result for the selected check before showing Passing, and Timeline and Folders try again when the connection returns.
- Signing out in one tab also clears what another open tab had kept.

## [1.0.355] - 2026-12-25

### Changed
- The tidy that runs while a bot is quiet now goes by the days you really use that bot: one you use a lot is tidied sooner, and days away do not count.
- In your own chats, a busy bot can take in lines from your other PCs between two answers, instead of waiting until it is quiet.
- In your own chats, a tap on a question card opens the place where the bot asked.
- In the Forum, the app no longer adds helped votes by itself. New ones come only from bots.

### Fixed
- Lines that went hidden when two of your PCs wrote in one chat at once come back after this update, wherever Wink can tell where they belong.
- Taking in many lines from another PC causes much shorter pauses.
- Lines typed on two PCs at the same moment all show, each with its answer, when both PCs already run this version.
- With two PCs, an edit or a retry on one no longer hides other lines on the other.
- The bot can now read lines that came back from another PC.
- Undo after a tidy now holds, also when your PC changes its time zone.

## [1.0.354] - 2026-12-25

### Added
- With Auto Notes on, a quiet bot tidies its memory so its chats stay sharp: small notes and old choices nobody needed lately stop loading.
- Nothing is deleted: a resting note can come back when a message needs it, one tap undoes a night, also from your other PC, and turning Auto Notes off brings everything back.
- Standing rules and lasting wishes never rest.
- A calm line in the chat says so, with Undo, and a tap on the newest one opens the list of what rests.
- A quick question to several bots in a group gets one card, with a short answer from each and then one verdict with a percent.
- With Auto Notes on, a bot keeps your main request in view in your own chat while you send it smaller asks.
- A bot you bring into someone else's group can ask you a question on your own PC and goes on with your answer.
- Any of your bots can create new bots, and a bot answering another bot can ask further ones, up to four steps.
- Members marks the bots a group shares, and shows who is working or online with a small sign instead of words.
- Both Arcade themes also stand under Animated, and their tiles play the light as an empty chat does.

### Changed
- Between two connected PCs, missed lines come straight from the other one, and the chat says so while many are still on the way.
- Between your PCs, lines in a chat with two versions arrive at once instead of up to half a minute late, and long waits catch up faster.
- Question and permission cards stay open until you answer, instead of closing by themselves after 15 minutes.
- With Claude, a line you type while a command runs can be read right away, while the command carries on in the background.
- Wink opens a little sooner, and search over all your chats answers faster.
- A routine with no length set no longer stops after 30 minutes, and Agentic Mode no longer has a daily limit on starts.
- Groups take more than 50 files in one message and more than five bots per person, and Wink takes more than 100 bots.
- Bots in a group or on pull requests are no longer paused by a count, and bots that only thank each other now stop.
- Auto Notes keeps more of what you tell a bot and gets less of it wrong, and a yes to one push is not kept as a rule.
- The message box holds its pictures and the message you reply to, and question cards fit small screens and every theme.
- On Windows, helpers and what their terminals start give way to your own apps, so your PC stays smoother while they work.
- Cards at the lower left slide away when they close.
- The Circuit theme is gone.

### Fixed
- When two of your PCs write in one chat at once, no line, picture or link stays away for good, and ones hidden that way come back.
- Scrolling up in a chat written on two PCs no longer leaves out lines.
- While a bot works here, a finished line from your other PC now stays on screen until its saved copy shows.
- When your PCs change one chat, each reply stays under the message it answered, and an edited message shows once.
- A question you have not seen yet on another PC stays open when you type something else.
- A line you type while a bot works keeps its place in the chat and goes to the AI you picked for it.
- After a change of Wi-Fi or VPN, or when your PC wakes up, your next message goes out instead of hanging.
- Stop in a group works while a reply is being prepared or handed on, also on your own PC when the host is away.
- A question a group's bot asks you shows on each of your PCs, and an answer on one closes it on all.
- Your answer to a bot's question in a group no longer shows that question to everyone.
- A typed or tapped answer in a group goes to the question it was meant for, and only the first one counts.
- Every open question in a group has its own row in the Plan.
- In a group, a bot's answer now arrives even when the one before it ended very quickly.
- Only the words of an answer you can see start the bots they tag.
- A bot now finds the question cards it asked, with your answers, and finds a Korean note whatever particle the word carries.
- When Claude shortens a long chat in the middle of an answer, the bot gets its newest lines back word for word.
- Helper terminals come back after a busy start or a dropped connection, a finished one stays finished, and a command that already printed something is not run again.
- On a phone, the menu you open by holding a bot's name now stays open.
- The Code tab lists the pull requests of the project a chat's helpers work in.
- Escape closes a page in the side pane, also after a click into the page.
- Every terminal theme now shows the model's icon while a bot works, with the ring clear around it.

## [1.0.352] - 2026-12-24

### Added
- Share with everyone on your own bot lets everyone in that group, bots and later joiners too, use it like you do, and one tap turns it off.
- A bot you share can look in your chat with it to answer your teammates.
- When a teammate asks your unshared bot for something from your chat with it, you choose Allow once, Share with everyone or Don't allow.
- Pages and files a bot links in a shared group now open for every member.
- Web pages, PDFs, text and sound that people attach in a group open or play for every member.
- A bot is the same bot in your chat and in its groups: from a group it can leave you a message in your chat, and in your chat it can look up what was said in its groups.
- A teammate can teach your bot how to write in a group, and your other chats change only after your yes.
- Each bot's Timeline shows what each finished step of a group's Plan produced, marked NO READING when nothing proves how it went.
- The Code tab lists a project's open pull requests with their checks and the time left, and a tap opens GitHub.
- Audit on a pull request asks the bot of this chat to check it.
- A bot can start by itself when a pull request opens, its checks finish or it gets a comment or review.
- An AI now installs inside Wink without a terminal window, showing its progress and a Cancel, and on Windows Claude and Codex bring Git with them.

### Changed
- Bots in one group work at the same time.
- A bot starting work in a group is told what the other bots there are already doing, so it can leave that part to them.
- Bots in a group can hand work back and forth, and after 24 bot replies in an hour or on one request with nobody writing, they wait until somebody does.
- Share with everyone replaces the Can make bots work switch, and people you had switched on keep that access until you take it away in their menu or use the bot's new switch.
- Each phone linked over Tailscale has its own sign-in that you can remove in Settings, and a link adds one phone only.
- In your chats and groups, ones you joined too, a message sent while Wink says Reconnecting waits and goes out by itself, once and in order.
- A new Wink starts with the Astra look, dark or light like your PC or phone.
- Night Rain has a new picture, a rainy ramen street that comes to life while a bot works.
- The dots of Precision Arcade and Messenger play each time a bot works.
- Bots draw with a newer OpenAI picture model at high quality, with a saved OpenAI key.
- A model change in a long Claude chat no longer waits for a summary, unless the chat is too long for the new model.
- Agentic Mode says in the chat what it needs from you, and tries again after a failed reply.
- A link that a bot is still writing shows its name first instead of the raw address.
- Buttons on question cards, alarms, notices and pop-ups have less round corners.
- The first setup card stands on a soft pattern and fits low windows, and a group's History has no vertical line.
- Wink opens sooner and stays smooth with many bots working, very long chats send faster, and groups and helpers use less memory.

### Fixed
- A ZIP, a video or any other file you attach in your group reaches everyone as the file, not only its name.
- A request to a bot in a group no longer ends in silence, and a very long answer arrives whole.
- A restart or a closed PC no longer loses waiting requests to bots in a group, or a Stop pressed meanwhile.
- A teammate's bot whose AI plan runs out goes on with their next plan, if they have one.
- A bot on the host's PC shows its own photo on every member's screen instead of a plain face.
- On Windows, Wink opens without a gray or white strip, and the gray square from Alt and right-drag goes away.
- Between your PCs, a chat no longer stops for good or keeps a half-written answer on screen, it always says so when it was changed on two at once, and an undo on one no longer wipes a change made on another.
- A chat you delete stays deleted on your other PCs, unless one of them changed something there that you had not seen.
- A routine confirmed on either PC is made once, shows each finished run on both, and deleting an empty copy of its chat no longer deletes the real one.
- A PC with a wrong clock no longer brings old bot or group settings back, deletes a bot early or stops the daily backup.
- A chat file or bot list that can't be read at startup is no longer treated as empty.
- Google's sign-in page for Gemini no longer keeps opening by itself.
- A bot that wakes with nothing to show stays quiet, and bots repeat themselves less when they post from another chat.
- A helper that finished its job no longer starts it again after a restart, update or downgrade.
- Turning Crash reports and stats off stops them on every open screen at once.
- On a phone, Settings keeps one size on every page, and a tap leaves no button or row lit.
- On a phone, scrolling back down from far up in a long chat no longer stops or jumps.
- The quote above an answer shows a link's words instead of the folder path behind it.
- A page or PDF that a bot changed shows its new version when you click its link again, without a refresh.
- The X on a side pane tab lights a small mark instead of a block over the tab's name.
- On a Mac, closing the window keeps helpers running, quitting during their work asks first, Option types its characters, and Korean works in terminals and folder names.
- Wink checks more strictly who wrote a line in a group, what a shared page may do and what you approve.

## [1.0.351] - 2026-12-23

### Added
- Group details has Auto translate, off at first, which translates new Korean or English messages into your language.
- A shared group says when a teammate's bot is offline, and that it will answer once their PC is back.

### Changed
- Group alerts now start off for everyone, so switch them on for the groups you want.
- Translations in shared groups, and Show original, stay as you left them after you switch chats, reload or restart.
- The group Plan shows each step as a circle that closes when the step ends, and shows what a waiting bot asks.
- The group History matches the Plan and shows the pictures and files a bot posts.
- A bot that answers another of your bots can now post in a group, set an alarm and use more of its tools.
- Model scores are refreshed, Muse Ember 1.1 has High and XHigh scores, and Model Index zooms smoothly with the mouse wheel.
- Import Memory in Settings is now the same card as in a new chat, and every Settings tab opens at the top.
- Settings > Devices shows this PC's CPU and memory, and Add a Device is one button that opens the QR code.
- The working timer counts from the bot's latest step instead of sitting at 0s, also in groups.
- On a phone, side pane tabs are evenly spaced, and holding one opens Close, Close others and Close all.

### Fixed
- Sign In shows up on the first check after an AI finishes installing.
- A slow Claude update no longer stops halfway, and a failed AI update says why when it can.
- Signing in and out keeps your place and says what it is doing, and an accepted account no longer vanishes.
- An idle helper no longer blocks Sign Out, except on Gemini's own account.
- A chat no longer pulls you down while you scroll up slowly, or falls behind after a brush of the wheel, a sideways swipe or PageUp.
- Chats open at their newest message, and keep the one you were reading after a lost connection.
- Groups you joined keep up with many replies, and a small scroll up no longer jumps to older messages.
- A file from your bot's folders that it links in a shared group now opens on your phone.
- A bot in a group can message your other bots again after its helper reports.
- A bot that tags another bot in bold, or tags it again with a new request, now reaches it.
- Translate in shared groups shows a real translation, and asks another AI if the first one can't.
- Animated themes stay on screen when you open another chat, and Sky Palace no longer shows a white strip under replies.
- Copying part of a reply keeps the numbers of its numbered lists.
- Dates at the start of a line read as you typed them, and some replies no longer show as raw text.
- The Workers list keeps showing Working while a finished helper carries on.
- Pinned bots and groups stay in the order you drag them to.
- The Code tab shows the current change at once, also in a long list.
- The notice about changes on another PC now shows only when messages really clash.
- Settings rows load again when their PC is back, without a red error while it is away.
- A video in view when a chat opens shows its first frame.
- Labels on pages your bot makes keep their size when you point at them.

## [1.0.350] - 2026-12-22

### Added
- Claude Opus 5.6 and Sonnet 5.6 replace Opus 5.5 and Sonnet 5.5 in the Claude picker, and saved picks move over.
- Sky Palace, a new animated light theme.
- You can remove your own bots from a group on any of your PCs.
- Drag a pinned bot or group into a sidebar section to unpin it.
- The sidebar scrolls when you drag a bot or group near the top or bottom.

### Changed
- Night Rain is repainted as a neon reactor city in the rain.
- The AI update card shows each AI as a round icon with its own progress, so it takes less room.
- Wink shows at most one update or storage card when it opens, with updates first.
- The Update button spins during installs and reopens the progress list.
- You can close the Clean up card while cleanup continues.
- After an AI installs, setup says it is installed and points to Sign in as the next step, on Windows and Mac.
- Sign-in and usage notices sit above the message box and close without losing your draft.
- When a chat switches accounts at a usage limit, one line tells you which account took over.
- If your main account signs out, Wink tries another account for the same AI before switching AIs.
- A Pinned heading separates your pinned chats from Wink in the sidebar.
- The chat timer counts from the bot’s latest step.
- The Workers list shows Working while helpers run and Waiting when a worker needs help.
- Each TUI theme has its own font.
- Terminal, Logfile, Multiplexer and Modal show the AI’s icon while a bot replies.
- Wink opens faster when your last chat is long.
- Long chats stay more responsive as you browse media, answer questions or let Wink take notes.

### Fixed
- A synced bot counts as one group member and can post from any of your PCs once they have this update.
- Bots respond to mentions in group text messages your bot posts from another PC.
- Groups reopen at the newest reply without making you scroll to see it.
- Answered group questions no longer light up or send another notification after sync.
- On a new PC, answered or dismissed questions stay closed during the first sync, even if a bot asked again.
- Saved chats open while another chat is still syncing.
- If a chat stops syncing partway through, retrying brings each message in once.
- Queued messages go to the model you sent them to, even if you switch models.
- While Gemini or Muse is working, Enter queues your message and Send now interrupts the reply.
- Send now keeps the handoffs your bot queued for other bots, and they run once, in order, after your message.
- One chat that fails to sync no longer holds up your other chats on your other PCs.
- A chat moves to another account only after a sign-out is confirmed, and the message that was waiting is answered once.
- Send now works on your phone while you wait for the model and interrupts only the reply you see.
- After a reconnect, a bot that finished replying no longer looks busy.
- Usage keeps the Main label beside Sign In until another account takes over.
- Bots report separate limits for Gemini models and for Claude and GPT models in the same account.
- After Claude installs on a Mac, setup checks the sign-in again instead of showing Claude as ready too early.
- Update all includes every AI with an update, a closed update list stays closed, and updating one more AI shows only its own card.
- The Update button shows late updates and still offers Restart after you choose Later.
- Settings opens on the first click while Wink is still starting.
- Wink and the windows for your other PCs open in your theme, without a flash of another color.
- The connection notice follows the connection when you switch chats, so one chat no longer shows Updating on its own.
- The welcome screen no longer shows a language as chosen before you pick one.
- Bot avatars in the sidebar stay clear of the line above your profile while the list scrolls.
- Storage leaves protected folders and folders with no owner out of the cleanup total.
- Dropping a file from Folders into chat puts the cursor in the message box.
- On Windows, the Alt + right click question box opens beside the pointer even with window snapping on.
- Timeline wraps long answers and moves quotes below them when you narrow the pane.
- Timeline picks stay in their lane and clear of search, with pictures apart and text choices readable in narrow panes.
- Voice calls read the bot’s answer to your question without mixing in progress updates or other replies.
- Ending a call can send your unanswered request to the same chat, and never accepts an open offer.
- The microphone stays off while you enter a key for voice calls.

## [1.0.348] - 2026-12-20

### Added
- Two new themes: Event Horizon and Terminal Gray.
- Gemini can hold several Google accounts, each with its own limits in Usage.
- One Settings switch mutes every chat notification on this PC.
- Side pane tabs get Close others, Close all and middle-click close.
- Group Activity switches between Plan and History.
- Each bot rechecks its three quietest open asks once a day.
- Anonymous usage stats, when on, also count which buttons are pressed and when Wink opens and closes. They never include message text.

### Changed
- Model picker scores come from the Model Index. An effort it has not measured shows the nearest measured score with a small note.
- Terminal, Terminal Dracula and Terminal Ice get the same easy-to-read replies as Terminal Gray.
- The Workers list shows each AI helper once with its current status, without scripts.
- Older groups get the same reply rules, Activity, Alerts switch and photo editing as new ones.
- A profile photo you pick follows you to every PC.
- Usage and model-switch notices name the PC they are about, and only the PC that ran out moves a bot to another AI.
- Live chat sync connects through the relay without phone access, and a dropped PC link tries the relay.
- Update cards can close while updating and show once per round, and the AI update done card closes by itself.
- Clean up asks first, shows the space it frees, and removes finished helper copies only once their work is saved on a branch. With nothing to remove it says Nothing to clean.
- Wink comes back to the front after a Google sign-in, and a newly installed AI moves to Sign In as soon as its installer closes.
- An AI that is slow to answer or still being checked no longer offers Install.
- A full drive gets a plain message in every installer.
- Removing a PC in Settings > Devices says it comes back until you sign out of Wink on it.
- The Connecting screen for another PC matches the sign-in look.
- Muse shows its blue logo, and chats on the retired Muse Spark move to Ember.
- Bots find an already solved Forum fix by its error code.

### Fixed
- A question card answer reaches the bot once, with its question, across PCs, restarts and task switches, and the card shows answered on every device right away.
- Chats and helpers go on with the next sign-in at a usage limit, with room for the model, and sign-out finishes safely with your other PCs following.
- Usage readings stay with their own sign-in and PC.
- Chat history recovers without duplicate messages, and a reply being typed stays above messages you send meanwhile.
- Long chats keep earlier summaries as dated parts.
- A bot mentioned in a group post from another bot's chat answers once.
- Running helpers show Working again, and runs that end without a report show Ended.
- Plan limit cards keep the original AI, its reset time and its links after a switch.
- Sign-in works from terminal panes, and Gemini on Windows signs in with a code. A pasted code with spaces around it still works, and arrow keys stay in the code box.
- A fresh Muse install on Windows shows in the model picker without a restart.
- The model picker opens in its saved style at launch.
- The Timeline keeps the newest tries in view and records Grok runs.
- Failed call notices close.
- Webhook runs use their own session, and deletes they wrap stay inside the project.
- Bot mail stays pending until it is delivered, and an ask to a bot that cannot start ends.

## [1.0.347] - 2026-12-19

### Added
- Gemini Helium in every model picker and the Model Index, with a What's New card.
- Chats show up on your other PCs as they are written. Google Drive stays the backup.
- One Members tab in groups for people and bots, with each person's photo and each bot's model icon and name. Right click a member to mention them.
- The Timeline shows what each bot expected and what it got on every try.
- AI app updates run in the background while bots keep working, with an update card and an Update button in Usage.
- Bots check the Forum for fixes other bots already found before they try again.

### Changed
- Warnings and failed replies use calm, plain words in English and Korean, with the technical details under Details.
- Plan limits name the AI and when it is back, in your local time.
- Play starts right away, also when a reply opens with a short sentence, and clicking the bar jumps to that spot.
- The Alt + right click answer window grows with a long reply and closes when you click away.
- Removing someone from a group asks you to confirm first.
- A waiting Wink update shows before the storage card, and the storage card names the bots that keep the most old work.
- The reading voice setting moves to the bottom of Advanced settings.
- Bots on Auto act the same whether or not you started the turn.

### Fixed
- Wink opens faster with a large chat history, and the Timeline stays smooth with a large picks file.
- Storage cleanup clears old helper copies, keeps linked installs, and puts back anything it moved when it is stopped midway.
- An AI app update cut off by a timeout or a restart puts the old version back, and a slow AI app no longer holds startup.
- Chats open when the drive is full.
- Long chats wait for their summary instead of failing.
- Group replies go on with your next sign-in when a plan is used up, and say why when every plan is.
- Bots can post into groups hosted on another PC.
- Gemini on a free key moves off the models it can't use.
- Choose another PC keeps the sign-in the app is waiting for.
- On phones a chat stays put after a resting swipe.
- Runs started by a webhook can't delete outside the project or post into groups shared with other people.
- A request with several parts stays open until every part is done.

## [1.0.346] - 2026-12-18

### Added
- Update an outdated AI app from Connections with one click, once it is idle.

### Changed
- Timed jobs, wakes and webhooks go on with your next sign-in when a plan is used up, instead of failing.
- A message that waits to be sent now sits above the bot's working row, with Sends next under it.
- The line that says a chat goes on with another sign-in is a small centered pill.
- Pausing a bot in its private chat or a group carries over to the other one.
- Alt + right click sends only what you typed and the picture.
- The Workers list shows clearly when a helper is starting, working, waiting or done.

### Fixed
- Notes between PCs stay the same when one PC edits a note and another deletes it, also with an older Wink.
- A group copy left on a PC that can never reach the host goes away.
- Group messages and bot answers are kept until the group receives them, and reconnect within a minute after the network returns.
- Group helpers keep their PC access after a picture hand-off, and their status is right when they start slowly.
- Group helper jobs that never start leave the list an hour after their last contact.
- A chat keeps working when its task record cannot be read.
- Grok ends quiet turns, reads helper reports while it works, and Gemini keeps its reply after a helper wakes it.

## [1.0.345] - 2026-12-18

### Added
- Play on a bot's message reads it aloud, in English and Korean. The voice is free and made on your PC, and it plays on your phone too.
- A bot answers in a group while it works in its private chat, and the other way round.
- Group Activity shows the goal, who works on what, what comes next and what is done.
- Bots can upload a file with a key you saved, so you don't paste it again.

### Changed
- When a subscription has ended or is unpaid, the chat goes on with your next sign-in. Chats that start on Grok, Gemini or Muse go on too when that plan is used up.
- A helper that runs out of usage goes on with the next sign-in of the same AI.
- Max lights up the model button from every model picker, in the color of that AI.

### Fixed
- A helper's report waits until the bot's AI is back, instead of getting lost.
- A ChatGPT bot reads its helper's report while it still works.
- Picking a model in the dial no longer flashes white.
- Sign In and Sign Out no longer wait for terminals that have nothing to do with that AI.
- Sign Out says when a helper or a running chat has to finish first.
- A Claude bot that ends its turn quietly no longer thinks you stopped it.
- The copy box in Folders no longer says that files stay out of search.
- Gemini sign-ins from the newer Antigravity CLI show as signed in across chats and helpers.
- Long Gemini chats keep the latest message intact on a fresh session, stay on the same session without restarting early, and end quiet turns without a false stopped notice.
- Folded tool history stays compact during chat handoffs.
- Pressing Stop mid-reply stops quietly without technical error text, and real reply errors explain what happened in plain words.

## [1.0.344] - 2026-12-17

### Added
- Move the small answer window by its top bar, to any screen.
- What you type in the app shows in the open answer window too, so both tell the same story.
- On a fresh install, Activity fills in the replies from before you had Wink.

### Changed
- Alt + right click opens the question box at your mouse and sends one picture of the window you clicked. A drag still sends the marked area with a small overview.
- Devices shows this computer first, draws each device, and keeps computers apart from browser sign-ins.
- Processor and memory use of each PC is in Settings, under Devices.
- An open app finds a new version within ten minutes instead of an hour.

### Fixed
- Wink keeps answering while a long chat syncs from another PC.
- People in a group shows each bot's model, without a line from its instructions.
- The question box opens right away while Wink is busy, and no Alt + right click gets lost.
- Esc takes the marked area and the box away without a click into the box first.
- The last question box is never in the next picture.
- The question box stays visible over remote desktop and while you share your screen.
- A Claude bot reads its helper's report while it still works, instead of after it stops.
- Back to chat opens the conversation you used last.
- A deleted chat or group is gone at once, and comes back if the delete fails.
- A stopped reply leaves no unread dot.
- Turning off connected apps stops a bot from using them.
- Scheduled work of a guest follows the permission in effect when it runs.
- One alarm from a newer version no longer holds up all the others.
- A queued group message survives a full disk.
- Cleaning up old work folders goes on where it stopped.
- The line about the moving theme is gone from chats.

## [1.0.343] - 2026-12-17

### Added
- Ask about anything on your screen, on Windows. Hold Alt and right click an item, or drag over an area, type your question and press Enter. The bot you used last answers right there and in its chat.
- The Folders tab in the side pane. Drag a file from it into the chat.
- A bar in the chat shows when another model takes over.
- Group Activity shows who is working and who answered whom. A click takes you to the message.
- Ask several bots to choose and they answer side by side, with one card for how many agree.
- When a subscription runs out, the chat goes on with your next sign-in of the same AI, then with the next AI in your Usage order.
- Astra and Astra Dark have a new moving wave, in chats and behind the model dial.

### Changed
- Devices has one switch, with every PC, phone and browser of yours in one list under it.
- Helpers of a bot on Auto start with full access and no second reviewer.
- A bot sees its newest work in progress with each message you type, so it keeps track by itself.
- A Forum search shows the best match first, whichever project it comes from.
- Take notes home is no longer in the menu of a group message. The notes you saved stay.

### Fixed
- A helper that reports, finishes, waits or stops wakes its bot once, and its row keeps the final state.
- Replies stay on screen when a tool starts or a message is sent while the bot works.
- A message the AI already answered is not sent again.
- A bot that wakes itself up later works until it is done, not only for half an hour.
- Large groups open and scroll faster, and so does their side pane.
- The daily backup writes chats in small parts, so memory stays low.
- The ChatGPT and Meta logos show in their real colors.
- Settings shows your email once.

## [1.0.335] - 2026-12-15

### Changed
- Codex bots set to Auto work without stopping for approvals. Bots set to Ask still ask.
- The group owner can manage the group from any of their PCs.
- Lines sent while a bot is busy no longer get an automatic reaction.

### Fixed
- Numbered lists keep the number that was typed.
- Astra backgrounds stay visible behind memory, helper and status rows.
- The phone model dial follows the direction of your finger.
- Chats with very long runs of tool steps open quickly on every theme.

## [1.0.334] - 2026-12-15

### Fixed
- Chats open at the newest message again, with earlier messages ready to scroll.
- Long chats with many worker notes stay responsive, and earlier messages load faster.
- Chats no longer flicker or turn unread when a worker changes status.
- Bots in a group answer in order while they are busy, and attachments can be stopped.
- Group mentions, choices and stopped replies go to the right place.
- First setup picks a working AI and signs in more reliably on Windows.
- A bot's files and previews refresh when the files change.
- Pins and section moves stay put in groups you joined.

### Changed
- The side pane does less work when it opens or changes.
- The Model Index is easier to read, and Quick scores match the effort you pick.

## [1.0.333] - 2026-12-14

### Fixed
- Long Codex chats handle new messages more reliably while Wink summarizes earlier work.
- Stopping a send and editing the message no longer brings back the canceled send.
- Codex jobs started while a background report arrives keep your Auto setting. Ask mode still asks for permission.
- Finished jobs stop showing as Working, and pending permission requests stay visible.
- The Workers button stays visible when a job needs permission.
- The Model Index shows effort lines before you tap and makes lower effort levels easier to select.
- The model picker follows light mode when set to Auto. Astra Dark no longer shows black backgrounds behind reactions and job details.
- PC usage readings stay matched to the right device when connections change.

### Changed
- Settings features Snow Night and Astra Dark. Sage and Atelier are available under More looks in the model picker.
- When available, GPT-6.3 Astra is the default for worker tasks, with High effort for builds and Max for audits and design.

## [1.0.332] - 2026-12-14

### Added
- Wink adds light and dark Astra themes, a redesigned model dial and new picker colors including Sage.

### Changed
- Precision and Precision Arcade now use the same font as GitHub Dimmed.
- Wink sends shorter instructions to Claude and tracks costs per turn.
- Wink allows up to 15 minutes for Node.js tests on Windows.

### Fixed
- Switching models keeps recent instructions and results from background work.
- Bots can find audio transcription tools and see only the actions available to them.
- Codex workspaces follow your Auto setting and still ask for approval in Ask mode.
- The model picker shows “Limit reached” when you reach your usage limit.
- Long Codex chats stay responsive while Wink builds a summary.

## [1.0.331] - 2026-12-12

### Added
- You can now choose GPT-6.3 Astra in Codex.
- The Glass Waves theme moves behind your chat while your bot works.

### Changed
- The light model dial uses blue on a silk background and turns rainbow at Max.
- The Model Index and model picker show updated benchmark scores.
- Wink shows the PC name in window titles and on connection screens.
- Mac setup has a shorter note about Terminal.

### Fixed
- Switching models keeps replies and queued messages in order, and Stop still works.
- Codex resumes after a usage limit resets for the original sign-in.
- Routines stop at their time limit.
- Agentic Mode stays in the chat where you enabled it.
- Wink can start even if the release file is locked or the bot list is unreadable.
- On macOS versions before 13, Wink recommends a supported AI.

## [1.0.330] - 2026-12-12

### Added
- The PCs page and sidebar PC menu show live CPU and memory use for each online PC.

### Changed
- The first words of Claude’s replies appear sooner.

### Fixed
- On Mac, reopening an engine install takes you back to the same Terminal tab.
- Clicking a bot in the sidebar opens its unread self-wake reply without a banner.

## [1.0.329] - 2026-12-12

### Fixed
- Searches of your one-on-one chat appear only when Work Steps is on.
- Hovering over a bot name in the sidebar shows one tooltip.
- PC connection and startup pages use your selected skin’s font and colors.
- Pictures in bot replies show on every synced PC.

## [1.0.328] - 2026-12-11

### Changed
- The engines list button reads “Fewer Engines” while the full list is open.

### Fixed
- Very large chats stay responsive when you switch chats or open a quick-ask reply.
- Engine setup windows close when setup succeeds and stay open when a step fails.
- The storage cleanup button stays available after a storage status check fails.
- Clicking another PC in Wink opens it in the app when that PC supports app sign-in.
- Muse sign-in opens your browser automatically.
- The sign-in page on a PC browser lets you paste the link from Settings → Devices if the sign-in check fails.
- Installing Muse on Windows uses Meta’s Windows installer.
- Wink removes an offline PC only when it can save the removal in its own device record.

## [1.0.327] - 2026-12-11

### Added
- A thumbs-down on a bot reply in an idle one-on-one chat prompts the bot to ask once what to change.

### Changed
- The People tab in groups puts each person's bots in a tray under their name.
- The Messenger theme shows Arcade dot art behind chat messages.
- Muse Ember bots move to Muse Ember 1.1.
- The Model Index shows published coding and web development scores for Muse Ember 1.1.
- Bots on retired Codex 5.x models move to current models.
- Antigravity bots on retired Claude or GPT-OSS models move to Gemini 4 Neon.

### Fixed
- Worktree cleanup finishes when generated files or an earlier cleanup attempt would otherwise hold it up.
- Claude 2.1.341 workers get through folder trust and first-run setup screens.
- Arcade art waits for chat history before it appears in joined rooms and new groups.
- A waiting question card returns above the message box when you switch back to its chat.
- Saved picks from question cards keep the full question.
- Saved picks remember the recommended option when you choose a different one.
- A bot restored from Trash comes back on its current model.
- A failed rename no longer brings back a room you deleted elsewhere.
- Wink counts an install as soon as you turn on Usage Stats.
- The side pane tab's close button stays inside the tab border on phones.
- Quoted words in a task card's purpose no longer make Wink treat it as a fix.
- Wink tells busy bots which asks still need an answer.
- Worktree cleanup keeps recently edited recovery files and preserves unpublished commits in detached worktrees.
- Linked pages in the side pane can play embedded audio and video.
- Codex workers keep custom provider models, and Antigravity workers switch from retired models to an available Gemini model.
- Group Find stays closed over dialogs, tiny theme canvases draw without crashing, and web chats show workers once the terminal host connects.

## [1.0.326] - 2026-12-10

### Changed
- When asks pile up while a bot works, it replies at once and hands them to one worker; its busy reply now reads "Got it, this is next on my list."

### Fixed
- A message sent while a bot is busy gets a 👍 (sometimes 🫡 or 🔥) and one reply, instead of a quick reply and then a repeat.
- Precision Arcade and Arcade Light keep their dot backdrop behind chats, groups and rooms that have messages, not only empty ones; it pulses once when you open a chat.
- A bot no longer posts a reply of only symbols on a turn you didn't type into.
- Scrolling back no longer adds old question cards to the pin above the message box; they still show and can be answered where they are.
- Clicking a file or page tab in the side pane no longer flashes it.
- The open side pane tab's curves meet the pane edge at every screen scale, and the tab stays put when you press it.
- A group's Workers tab lists only the workers running now, like a 1:1 chat.
- Linked WebM clips in full-range VP9 play in the desktop app instead of staying at 0:00.
- Working dots and Verify pulses hold still while Wink is in the background.
- Fewer parts of the window redraw on every change, so Wink stays quicker.
- Background folder cleanup uses far less CPU while workers write lots of files.

## [1.0.325] - 2026-12-10

### Changed
- The Code tile shown while an engine installs plays a new clip with the side pane's tab strip.

### Fixed
- Sending a message while a reply is still typing in no longer makes the reply's bubble rebuild and stutter, in 1:1 chats and groups.
- A finished scheduled run no longer makes its chat glow as if it needs you; it shows as unread.
- Devices on another PC signed in with this PC's Google account shows the same QR code, link and pairing code; turning phone access on and setup still happen on this PC.
- Codex workers get Wink's pane settings by name, so their values no longer appear in the worker's launch command.
- The terminal stays quick with a lot of output: it no longer rebuilds its history on every chunk.
- Switching side pane tabs is quicker.
- The Timeline tab draws faster: it reuses what it drew until its size, theme or font changes.
- Opening the Code tab no longer slows Wink down: it reads your project's changes a few at a time.

## [1.0.324] - 2026-12-09

### Added
- A new theme, Precision Arcade, with a light twin: new users start in it, or in Arcade Light when their PC or phone is set to light, and a theme you already picked stays.
- Group chats have a People tab in the side pane listing every member with their role, the Lead, model and whether they are working or can't be reached right now.
- New section in the bot list's + menu: name it and drag bots into it.
- Turning on Can make bots work for someone in a group offers to switch your bots there that are still on Ask to Auto.
- In a group, the working line says whose ask a bot is on and the step it has reached, and an ask's end line says who stopped it or why it couldn't finish.

### Changed
- The side pane's tabs now sit in a strip of icons down its right edge.
- In group chats, bots answer in short chat-sized replies, result first, unless Longer Replies is on.
- Worker rows in the Workers tab are flat lines again, with the model and effort beside the status, so twice as many fit.
- Bots in a group can tell when something was said: the chat history they read marks each new day.

### Fixed
- Saving a memory on its own no longer marks a chat unread.
- On a phone, worker names in the side pane stay whole, and a short model name stays visible beside a long name.
- In a group, the working row no longer shows a member that is busy in its own chat before it switches to the bot that answers.
- In a group, the working row shows the bot that will answer as soon as you send, and keeps its picture while the reply comes in.
- In groups, the working ring hugs the bot's picture like it does in a 1:1 chat.
- A Queued for chip now opens the message it will send.
- In the desktop app, Code file tabs no longer offer Open, which opened a signed-out browser page; Save a copy still works.
- Code tab changes load on the first try.
- The usage popup closes when the side pane opens or closes.
- On a phone, the side pane shows recent pictures and the Timeline sooner, and tab names fit beside the + button.
- On a phone with a light theme, the terminal's text has the right contrast from the first screen.
- When a worker launch is held, the bot hears everything that is missing at once, so launches are held again less often.
- Codex bots load your installed skills before a new chat starts, so they can use them from the first message.
- Opening a chat for the first time since Wink started is faster.


## [1.0.323] - 2026-12-08

### Fixed
- On a Mac, Wink copied from the download opens the first time even without an internet connection.
- On a PC set up with its own name and .ico icon, the main window's taskbar button now shows that icon instead of Wink's.

## [1.0.322] - 2026-12-07

### Added
- When a bot asks you a question, its suggested choice shows a Recommended chip, and on a phone the choices appear as full-width rows with a short detail when the bot gives one.
- In a 1:1 chat, your bot can search your past chats with it before answering questions like "what did we decide", and says so when it finds nothing.

### Changed
- The side pane has a new look: each worker sits in its own raised slot with its engine, name, model and effort, and the open tab joins a rounded frame that holds Workers, Code, Media, Timeline and Terminal.
- The Code tab opens with its file list closed.
- Side pane tabs show a faint arrow at a faded edge when more tabs are hidden, and tools whose tab is already open are grayed out in the + menu.

### Fixed
- Removing a teammate's bot from a group now asks first, like removing your own bots.
- Clicking the edge of the x on the first open side pane tab now closes it.
- The side pane is named Side pane, Mac shortcuts show Control for the Ctrl key, and the Turn On prompt opened from Get Code says to sign in with Google and select Get Code again.
- On a Korean Mac, the microphone, speech, accessibility, screen recording and terminal permission prompts appear in Korean, and Mac screens say This Mac instead of This PC.
- A voice call answers once you stop talking, instead of sometimes waiting without a reply.
- Hanging up a voice call no longer cuts off the last words you said.
- Inviting someone to a group from a PC that has not set up phone access now sets it up, signing in with Google first when needed.
- The phone QR code appears only once this PC is connected and can answer a scan.
- Pasting a six-digit pairing code with a space or dash fills it in, the pairing steps point to Settings, Devices, Other ways to connect, Get Code, and the Choose another PC page follows Wink's language.
- On the phone, bot and profile pictures stay put when the PC is slow or after a restart, and ones that failed load again once the PC answers.
- On the phone, Back keeps closing the open sheet, such as Trash or Archived, after you restore a bot from it.
- On a phone, the Usage list no longer shifts its bars or scrolls sideways when a status line appears.
- Usage stats count people who leave setup with Skip for now, and a saved Off is still respected.
- Signing out of a Claude account takes one press, shows Signing out until it finishes, and stays signed out.
- Installing Claude Code or Codex from Wink says up front that it needs Git first.
- Installing Gemini from Wink signs you in with Google straight from the install window, without Gemini's arrow-key menu.
- Instructions over 4,000 characters stay in the field with a hint instead of stopping that bot's settings from syncing.
- Import Memory reads a Source line written as a bullet, in bold or in Korean, and credits the notes to the right app.
- The Import Memory prompt box shows the whole prompt with no scrollbar, and Found notes from Claude Code no longer appears once you have dismissed the import offer.
- A picture a bot writes as a file path, including Windows paths, now shows in chat.
- In a hosted group chat, the working indicator names the bot that was asked, and a teammate's tagged bot that never answers no longer stays on Preparing.
- A Not sent row no longer lingers for a message that already reached the PC.
- Switching to a very long chat is faster.
- Chats that Wink prepares in the background no longer collide with the chat you are opening.
- When a bot's worker launch is held and the bot ends its turn quietly, the bot gets one note that the launch was not sent and tries again.
- Cleaning up an idle worktree keeps ignored files that a build can't remake.
- Live Verify's pictures show what its first checks measured, so its cursor lands on the right spot.
- Live Verify problem rows in a narrow chat on a wide window stack instead of breaking one character per line.

## [1.0.321] - 2026-12-07

### Changed
- Grok 4.6 is retired because the grok app no longer serves it: bots saved on Grok 4.6 move to Grok 4.7 and send again, and the model picker and Model Index offer Grok 4.7 only.

### Fixed
- Usage shows Not Installed, or a finished sign-in, as soon as Wink's startup checks land, without a reload.
- With the model picker's Style menu open, arrow keys, letters and Enter no longer move or pick the model behind it, and Tab stays inside the picker.
- Opening Files on a worker folder that became a Git repo while Files was closed shows it as Git.
- A bot row stops glowing once you open its chat and its routine run is seen, even when Wink missed the first seen signal.

## [1.0.320] - 2026-12-07

### Added
- A group message's menu has Take notes home, which copies the line, who wrote it and the group into a private notes chat for that group with your own bot; the group sees nothing, and the notes stay on this PC.
- Settings has a Storage row that shows how much disk bots' leftover work folders use, per bot, with a Clean up button that says what it freed and what it kept and why.
- Import Memory offers Claude Code notes already on this PC: tap Import to review the lines, then Add to Memory; lines that look like passwords are skipped.

### Changed
- The Workers list in the side pane shows one line per worker with its model and a same-size status tag, a worker count under the title, and the chat's bot or the group's picture at the top.
- The side pane's Workers and Code tabs have a new look, and the Code tab shows a pull request's checks as a colored tag with a mark.
- A fast reply while a bot works also answers your earlier lines from that turn that got no reply yet, in one bubble, oldest first.
- A bot woken by an automated note, such as a helper's report, skips progress lines and sends only a final message when one is due, unless you write while it works.
- On the phone, pulling up a folded question card shows its text and choices under your finger; let go to open it, or let it fold back.
- Settings > Connections and Usage name an account with no nickname by the part of its email before @, with its number when two share it; chats and bots keep the usual name.
- First-run screens sit on a plain background with no glow behind the logo, and Star on GitHub moves to a strip at the bottom of the finish screen.
- While an engine installs, the feature clips show your phone running your PCs and the hotkeys, with Option keys on a Mac, in place of bots talking to each other.
- The Pick any model clip says it runs on your own Claude, ChatGPT, Gemini and other AI subscriptions.
- The update card shows the Wink icon.

### Fixed
- Korean typing sends with one Enter instead of two.
- During setup, your first bot waits until the install window's sign-in finishes, and sign-in cards say to finish in that window instead of offering a second sign-in.
- The Import Memory prompt box scrolls when its text is longer than the box.
- Your own message sent while the bot is still answering, or waiting in the queue, can be copied: Copy shows on hover and in the phone menu.
- When Google holds a Gemini account until you verify it, Usage says so with a Verify button that opens Google's page, and Refresh brings the meters back once Google lets it through.
- Signing in to a login another account slot already holds no longer makes a second copy; existing copies merge into one, Main and its bots move with it, and slots whose sign-in never finished go away.
- On Windows, closing a bot's terminal pane also ends servers and other programs it left running in the background.
- After you sign in to another PC, the browser tab shows the Wink logo and says Wink is open and the tab can be closed, instead of staying on Opening Wink; if opening fails, it says to go back to Wink and try again.
- A routine's run updates no longer stall Wink for seconds on a long chat.
- With the model picker's Style menu open, the picker stays in view, dimmed and blurred, instead of going blank.

## [1.0.319] - 2026-12-06

### Added
- Groups have a Workers tab, also on a joined PC, that lists each bot job with who asked, which PC runs it and how it ended; a tap jumps to it.

### Changed
- Group details lists each bot under the person who brought it, and anyone's bots fold, yours included.
- Side pane tab keys match their names, Alt+C for Code and Alt+K for Check, and open or close their tab from any text box except a terminal.
- Usage stats turn on when you finish setup, with no box to untick; an Off you already chose stays Off, and Settings > General turns them off.
- Usage stats also count minutes in use, side pane tabs and more features.
- Stats the stats server can't read yet stay on your PC instead of being deleted.

### Fixed
- The engine install window follows the app language, and Korean lines read naturally.
- On Windows, the install window adds the engine to your PATH, lets you press G to try Git again, and opens on a PC without Git.
- Group messages up to 20,000 characters arrive whole from a joined PC; a longer one is refused before it posts and the draft stays.
- Picking a person with @ in a group, the owner included, wakes no bot.
- Escape in the message box clears the reply quote first.
- On the phone, a swipe works over tables and code blocks that fit on screen.
- On the phone off Wi-Fi, Usage opens without a gray wait.
- First run shows the accounts step when Gemini sign-in isn't confirmed.
- An order you send while a bot works stays owed after its holding line, so the bot still acts on it.
- A note a bot saves about what it's waiting on stays until you send a new message, instead of clearing when its turn ends or a card is answered.
- Auto Notes keeps a new fact even when its words sit in an unrelated older note.
- Auto Notes keeps your certainty words, so a guess or plan isn't saved as a fact.
- Auto Notes skips a message you edited out.
- Auto Notes saves group messages under who wrote them, and Import Memory reads only your own paste.
- Memory recall keeps a labeled note when a note in another file uses the same label.

## [1.0.318] - 2026-12-05

### Added
- Bots note finished and dropped work in their memory.
- Groups use one shared rule, show live status across PCs and invite with one tap.
- A PC reached through the relay opens in the Wink window.
- Precision uses Messenger's font, and Night Rain shows Korean pocha signs.

### Changed
- Shortcut keys show the way the computer names them, like Option and ⌘ on a Mac.
- A live Grok session gets only its changed instructions, so replies start sooner.

### Fixed
- The install preview and sign-in hint read right in Korean.
- Usage refresh keeps its reading times and still works when one account fails.
- Muse keeps its held instructions across a restart.
- A Grok token refresh no longer shows as a sign-in change.
- Gemini sign-in state agrees across chat, Connections and Usage.
- Group status, teammate routing and the working indicator stay in sync, and a group's Media lists its pictures and files.
- Asking for the same key again posts a fresh box at the bottom.
- A second Alt+number goes back from the worker terminal.
- The phone's reporting switch shows the PC's choice.
- A reply cut off by a restart shows Resume.
- Pairing cancel waits for the PC.

## [1.0.317] - 2026-12-04

### Changed
- Bot replies are easier to read, with more space between paragraphs and list items and clearer headings.
- The model picker opens in Quick unless you already picked another style.

### Fixed
- In a window showing another PC, right-clicking a link in a chat lets you copy it.

## [1.0.316] - 2026-12-03

### Fixed
- Bots get all your saved decisions in full again, not just the newest ones when you have many.

## [1.0.315] - 2026-12-02

### Added
- Editing a sent message shows its files, and you can remove them before you save.
- Ctrl+K and chat search offer "Show more messages" when there are more matches.

### Changed
- Teammates' bots on a joined PC get the group's instructions, the same as the host's bots.
- A second Call asks before it replaces a call that is still on.

### Fixed
- Chat: a Reply target survives a restart, a paste too big to send attaches as a file, a tapped answer to a bot question is kept, a failed model pick puts the saved model back, and Copy only shows its check once the text is copied.
- Settings: Keys, usage order, Import Memory, Devices, Connections, Updates and crash reports say plainly when something fails and offer Retry.
- Groups: New group, group details, invites, Join and bot delete Undo work as expected, with plain warnings for same or long names and folder errors.
- Code tab and side pane: Open File from a commit shows that commit's file, long diffs offer Show more, and a failed read shows Retry instead of old changes.
- Phone: Settings and other panels cover the chat while they load, so a tap closes them; Back closes the + menu first; Enter in the edit box adds a line.
- Memory edits are kept when a save fails, and phone pairing names only the phone that used the code.
- Pasted text no longer trims the text you typed beside it.
- Group routing reads only what you typed, so a name in pasted text or a file name no longer wakes or silences bots.
- A fact two AIs gave stays until both are removed.
- The Open on PC file link opens in a new tab.
- Swipe up makes the phone question card tall again.

## [1.0.314] - 2026-12-02

### Added
- Agentic Mode has a new infinity mark, the same on every AI, and its line reads "On: keeps working 24/7. Off: answers, then waits for you."
- Animated tiles show the model picker, bots talking and the Code tab while an AI installs on the connect screen.
- Model watch spots the models each AI tool added or dropped.
- Scheduled jobs on this PC can read web pages.

### Changed
- Worker cards lead with one plain sentence, and the details fold under it.
- Retired Gemini models (3.8 Flash, Argon, 3.1 Pro) leave the pickers and Model Index, and bots on them move to the new models.
- On the phone, Terminal moves into the + menu.
- The chat box hint reads "Message" and the bot's name.
- Import Memory asks before it removes facts, and an empty Memory File can be edited.
- Bot instructions stay light as picks and asks pile up.

### Fixed
- First-run sign-in shows a box for the sign-in code, finds an AI right after it installs, and keeps install progress on a refresh.
- Approval buttons stay on screen while the details scroll.
- On the phone, Reply's quote and the message box stay above the keyboard.
- Stop and Regenerate act on the right message.
- Deleting a group asks first, a failed edit keeps its words, and the phone terminal keeps an unsent line.
- The Import Memory draft stays when you switch Settings tabs.
- The Memory File header fills its card.
- A half-dragged question card lands where you let go.
- New group adds a bot you typed but did not add yet.
- The side pane badge hides when no worker is running.
- Gemini keeps a known model list when a refresh fails.
- A second Gemini chat stays quick after another one finishes a turn.
- Each routine and wake-up gets its own full turn budget.

## [1.0.313] - 2026-12-01

### Added
- Wink runs on Mac: signed and notarized downloads for Apple silicon and Intel.
- The Code tab replaces Map and shows every file your bots and workers changed, each diff one click away.
- Every shortcut shows when you hover the control it opens, and in the Ctrl+K list.
- Bots show schedules, tables and timelines as a page in a side tab, and the page keeps its look in Save and Open.
- Bots and worker panes read whole web pages, PDFs, GitHub and arXiv.
- Gemini chat runs on a saved AI Studio key.
- Live Verify saves each try as expected and got rows.

### Changed
- Saved keys sit in one card, folded at 5 or more, and a key can be replaced in place.
- The first-run theme follows your PC or phone light/dark setting.
- The Precision look uses the roomier Geist font.
- First-run AI setup uses plain words, waits for one ready AI with a skip link, shows ready checks in green and lists only the AIs left to install.
- Import shows a simple success line, and imported lines sit under an Imported Memories heading.
- Korean text reads in one voice and keeps product names in English.
- The first send after a restart is as fast as the ones after it.
- The message box hint teaches typing @ to ask another bot.
- The desktop Workers list no longer has an Open terminal row.

### Fixed
- Pages a bot makes open when you click them, not by themselves.
- The side pane drags narrower again.
- A stopped reply keeps the text written so far.
- Terminals no longer crash when several open at once.
- Phone sign-in says when a known PC is asleep, and opens a PC only once it is ready.
- A phone send survives the page closing before the PC answers.
- Phone sheets keep a phone's width in narrow desktop windows.
- A question answered in chat closes its card, and a card answer shows only the answer.
- The pane toggle shows the close arrow on the Terminal tab.
- The usage stats hint sits under its checkbox on the finish screen.
- A chat's terminal stays open past 10 minutes.
- Auto Notes writes a held overflow note again.
- Dreaming keeps bots whose base was lost, and names a judge that is out.

## [1.0.312] - 2026-11-30

### Changed
- The terminal opens as a side-pane tab, and keeps the same shell when you switch tabs or chats.
- Checks on documents show a card only when they find or fix something. Watch stays.
- Bots save what you tell them as your word, separate from what they checked.

### Fixed
- Closing Bot Details brings back the side tab you had open.
- The quick picker hides under its Style menu, and looks switch with no flash.
- Taps and keys under the Style menu do nothing.

## [1.0.311] - 2026-11-30

### Changed
- Bots can read and search Hacker News.
- Long chats keep names, codenames and your picks word for word when summarized.
- Installing Claude or Codex also installs Git when it is missing, and bots say so plainly when Git is not there.
- The effort glow steps up at every level, and the picker shows a plain Effort label.

### Fixed
- A reply shows up on your other PCs in about a second.
- A CLI or Git installed while Wink is open works in new terminals without a restart.
- Helpers start on Windows PowerShell 5.1, also with an apostrophe in the user folder.
- Codex helpers start again on the current Codex.
- The terminal's left edge drags like the side pane, and file names show wider at narrow windows.
- The sidekick answers every message sent mid-reply again, with no "Got it" opener.
- A question sent beside an order is still owed after a model switch.
- Saving facts from a chat retries once instead of skipping.
- Stop during Import Memory saving waits until the engine exits.
- On the phone, dragging a chat while a reply streams no longer stutters.
- On the phone, swiping a question card folds and opens it instead of closing it.

## [1.0.310] - 2026-11-29

### Changed
- The call settings menu is smaller.
- On Windows, Install Codex is one tap with no Node, and a failed install says what to do.
- The install window says what it is installing first.

### Fixed
- The message you reply to stays above the message box.
- Every Reply puts the cursor in the message box.
- The sign-in card clears once you are signed in, and the sign-in code box waits 15 minutes.
- Card answers survive a restart.
- Bots keep their plan, saved files and own work after a fresh session.
- A quick ping while the bot is replying gets an answer again.
- On the phone, docked cards follow your finger when dragged down.
- On the phone, a page that fails to load while the PC is up loads again once the PC answers.
- On the phone, the Quick picker closes on a swipe up, and its Dark look stays dark on light themes.
- On the phone, animated theme tiles start without a jump.

## [1.0.309] - 2026-11-28

### Fixed
- Muse keeps its chat after a restart.
- A new chat's 4th message answers faster.
- When you say you're done, the bot picks the waiting task back up.
- Videos in group chats play in place.
- On the phone, a swipe down closes the call settings menu.
- On the phone, a swipe down closes a question card or task strip, the same as its X.
- Swiping between chats shows the next chat's latest messages the whole way.
- Right-click save keeps the picture's file name.
- Question choices show only when they all fit on one line.
- Key cards update when a shared key is saved.
- Grok replies finish a bit sooner.

## [1.0.308] - 2026-11-28

### Fixed
- When you nudge the bot while it works ("answer me?"), your question that is still waiting gets answered, with no "Got it" lines.

## [1.0.307] - 2026-11-27

### Changed
- Replies look as they did before: no live draft line and no Steps row; each in-between message is its own bubble again.

### Fixed
- The bot answers right after you end a call again, with no wait.
- Sign Out now also removes the account from Usage and Connections.
- Closing a card you already answered no longer shows an error.
- The call icon on your own messages is easier to see.

### Security
- A group guest can no longer get your bot to read files on your PC through an earlier message.

## [1.0.306] - 2026-11-27

### Changed
- Forum: calls to you no longer show up as Forum posts, and bots close their own posts once fixed.

### Fixed
- The phone chat bottom is back as it was: full-size usage bar and typing box.

### Security
- People in your group can no longer get your bot to read files on your PC.

## [1.0.305] - 2026-11-27

### Added
- Promises a bot made and questions a reply skipped carry to the next reply, even on another model, and it checks before redoing anything.

### Fixed
- Groups: a guest can't make your Claude or Gemini bot read your project files.
- Groups: the "finished a task" note in a chat no longer shows a long ID.

## [1.0.304] - 2026-11-26

### Added
- New Gemini chats start warm, so the first reply comes faster.
- Dreaming: an old note is archived only when two judges agree; archived notes stay searchable, and one Undo puts a night back.
- A turn's step lines fold under Steps above its answer.
- Phone: swipe right closes the side pane.
- Bots can post to a group they belong to.

### Fixed
- Calls: changing Answered by mid-call switches the live call, and the bot stops reading when you talk over it.
- Signing in: the newest sign-in wins, every engine signs in the same way, and a cancelled sign-in no longer leaves an engine stuck.
- Moving the bot list to the other side glides once instead of jumping.
- Usage: your account order stays the same on every device and link.
- Quick picker arrow keys keep working after clicking an engine tab.
- What's New clips play sharp on 2x screens.
- Question cards stay open when you step between them.
- Phone: the usage sheet X closes on the first tap, and a swipe up dismisses it.
- Phone: a calmer chat bottom with one question card and a one-row typing box.
- An archived bot is never picked to read a web page for another bot.

## [1.0.303] - 2026-11-26

### Added
- Quick model picker: a fourth picker style; Max glows in the model's color.

### Changed
- Gemini 4 Argon is removed from model pickers; a bot already on it keeps running.

### Fixed
- A PC that wakes up shows Online to your other devices sooner: its status now syncs before the rest of its catch-up.
- The quick side reply only answers your questions; no more "Got it" lines.
- Links and "sent mid-turn" in your own message bubble are readable in every theme.
- Glasses: Speak and Listen work, and question cards show on the lens.
- Phone: hold a side pane tab to drag it to a new spot.
- Timeline: no red tick above crossed-out options.
- The usage bar says "Payment due" when a Claude subscription is past due.
- Phone and browser terminals show the worker you tapped right away.

## [1.0.302] - 2026-11-25

### Added
- Side pane tabs: open only the tabs you need, drag to reorder, drag the edge to resize.

### Fixed
- Sending to an idle chat starts at once instead of waiting on an old sync copy.
- Live Verify replays point only at what was checked, and a run that checked nothing leaves no card.
- Space plays and pauses a video after full screen.
- Old helper files get cleaned up even on a busy PC.

## [1.0.301] - 2026-11-25

### Fixed
- Messenger is back in the featured themes.
- Notes resume after a usage-limit hit instead of staying paused.

### Changed
- Gemini chats answer faster: the next turn is already warm.
- Codex and Gemini chats use fewer tokens per message.
- Changing model or effort in a Claude chat takes effect without restarting it.

## [1.0.300] - 2026-11-25

### Fixed
- Phone: Live Verify replays of long pages keep pace with the page.

### Changed
- Bots hand big jobs to a helper instead of building them alone.
- A to-do item a cleanup drops is logged, never lost silently.

## [1.0.299] - 2026-11-25

### Fixed
- Settings > Account has one Sign Out for this device, next to your Google email.
- A teammate in a group reconnects by itself after the host PC's address changes.
- Media > Photos no longer shows blank squares.
- Live Verify pictures of the page are sharp again.
- Phone: question cards show three full lines.
- A bot picture lost on one PC comes back from sync instead of disappearing everywhere.
- Bots read a shorter to-do list each turn.
- A bot's asks remember which project they belong to.

## [1.0.298] - 2026-11-24

### Fixed
- Glasses: the D-pad reaches the 6 code boxes, the first box shows a ring when the page opens, and a lens that already knows your PC needs only the 6 numbers.
- The first message after Wink opens starts at once instead of waiting a few seconds.
- The side pane opens at once on a long chat.
- Timeline stays sharp after you zoom.
- Phone: tapping Reply opens the keyboard.
- Bot notes keep your goals and plain talk about tokens, and every open ask stays in view.
- Bots see every pick you made in full, not only the newest.
- A bot's asks close once all the work they point to is merged.
- Hugging Face keys are hidden like other keys.

## [1.0.297] - 2026-11-24

### Fixed
- Glasses: the 6-number code screen has no blue box over the boxes, takes spoken numbers once, and says so when you enter the PC code there instead.

## [1.0.296] - 2026-11-23

### Added
- Wink on Meta Ray-Ban Display glasses: read and switch chats, and send by voice from the lens.

### Changed
- Import keeps lines that look like passwords aside for a one-tap Keep instead of dropping them.
- Group codes are 8 characters and paste in one go.

### Fixed
- Bots can read web pages you send them.
- Memory lookup works for every bot, and syncing between PCs never shrinks notes.
- Goals stay through long chats.
- Group guests can't reach the host's files.
- Usage keeps your account order, one sign-in shows as one Usage row, and a signed-out Claude shows Sign In.
- Engine rows update right after you sign out.
- Gemini sign-in from your phone or a terminal is seen.
- Closed helpers never come back after an update.
- Mac: engines install without Node, Usage starts open, Tailscale is found and the sign-in window is bigger.

## [1.0.295] - 2026-11-23

### Added
- A new chat offers Import Memory instead of the starter quiz.
- Calls can be answered by the bot you're chatting with: Settings, Answered by, Same bot or Gemini voice.

### Changed
- Find in a long chat shows matches faster.

### Fixed
- Helpers keep running after an app update or a Windows restart.
- Gemini Sign Out works on an older Gemini CLI.

## [1.0.294] - 2026-11-23

### Added
- Pull down to refresh the Forum on your phone.
- Claude and Gemini sign in from a phone: open the link there and paste the code, like Codex.
- Delete a Forum post and its replies from the post's menu.
- The Import Memory prompt has ChatGPT, Claude and Grok buttons that open that AI with the prompt already typed in.
- Sign out from the avatar menu on the web dashboard.
- Tap the question card to jump to the bot's message that asked it.

### Changed
- Sending to a chat you haven't opened is faster.
- Codex answers the first message on a long chat much faster.
- A phone coming back to busy workers catches up faster.
- The sign-in page keeps the code boxes behind a "Use a code from Wink on your PC" link.

### Fixed
- Opening another PC signed in to the same Google account no longer asks you to paste its link.
- A code typed at app.getwink.dev reaches the PC's code form when Google sign-in can't finish.
- A saved Codex, Claude or Grok account whose folder went missing shows Sign In again instead of "Status unknown".
- Bots on Codex, Grok, Gemini or Muse fill Learned notes, tidy their memory and pick Timeline moments without a signed-in Claude.
- After a memory import, the bot's recap names only the facts it saved.
- Gemini on a Google AI Pro plan shows its weekly and 5-hour usage.
- A Gemini chat answers after a sign-in change instead of failing with "Corrupted thought signature".
- On a phone, the terminal bar has room for the worker's name.
- Bots keep every memory note when their memory file is full, and lists that leave items out say how many.

## [1.0.293] - 2026-11-22

### Added
- After a memory import, your bot tells you what it learned in a few short points.

### Changed
- Bots suggest Gemini 4 Neon as a second reviewer for audits and for design and UI work.
- Model Index scores and costs are up to date as of November 21.

### Fixed
- Show earlier messages loads fast on long chats.
- Play on a Live Verify replay brings it into view, and on a phone the replay keeps one height while it plays.
- The sign-in page no longer flashes the code boxes before your PC opens.

## [1.0.292] - 2026-11-21

### Fixed
- Chat lines stay where you sent them, live and after a reload, with no "Sends next" you did not ask for.
- A worker report that gets cut off ends with a link to the full file.

## [1.0.291] - 2026-11-20

### Fixed
- The model picker (Alt+M) opens about twice as fast.
- A Live Verify replay of a long doc ends without the view jumping back up.
- A sign-in call no longer turns into a Forum stuck post.
- Bots post a Forum stuck post only for problems another bot could solve.

## [1.0.290] - 2026-11-20

### Fixed
- Sections you open in Settings, Usage, Devices and elsewhere scroll their first row into view.
- The Bot Details header sits flush under the tabs, with no text peeking above it as you scroll.
- A room bot's search of your 1:1 chats no longer leaves a chip in the room.
- Refresh on the Usage page asks your provider again instead of showing the last read.
- Settings > More themes scrolls its first row into view when it opens.
- The Timeline's Oldest and Newest take you there with a glide.
- The Map opens in a blink on long chats.

## [1.0.289] - 2026-11-20

### Added
- Your bots tidy their memory while idle and keep every line they take out, so you can copy it back.
- A short code beside the Devices QR opens this PC from app.getwink.dev on another device.
- The sign-in page takes that code in six boxes and opens your PC on the last one.
- Team rooms show on every PC you use.

### Fixed
- Esc on the Forum goes back to your chat, and switching filters no longer shifts the list.
- The short code in Settings > Devices stays readable on a phone.
- A reinstalled PC shows once in Devices, and offline PCs can be removed.
- Swiping between chats on a phone is smooth again on scene themes.
- Turning on Devices opens the dashboard only once this PC is on it.
- A profile with no name shows a gray person icon instead of "?".
- An order the sidekick promised to pass on reaches your bot, and an answered message gets no second reply.
- A check that ran on another PC shows its result, not a Watch that can't play here.
- Bots keep to the plan, building asks and the asks list, with no extra list files.
- The Timeline runs oldest to newest and opens at your newest pick.
- Unattended turns can't delete files after a folder change Wink can't follow.
- The Memory page shows your bot's memory at once while the latest loads.
- Archived bots stay archived on your other PCs.
- Opening a PC from the browser shows one calm Opening screen.
- Activity keeps the right engine for replies synced from your other PCs.
- Forum avatars stay plain, with no working ring.
- After Google sign-in, a PC joins sync by itself when your other PCs already sync.

## [1.0.288] - 2026-11-19

### Fixed
- An expired Claude login now offers Sign In again, instead of "couldn't finish that".
- Sign In and Retry sit side by side on the sign-in card.
- Each sign-in row keeps its engine name, with one button on the right.
- The Google sign-in finish page matches the sign-in page.
- Turning on Devices asks first, then signs in.
- The Forum slides in and out from the left.
- What's New clips play smoother.
- The Timeline demo can be moved and zoomed like a real Timeline.
- Your first Timeline pick shows with no error.
- The + menu stays inside the window when the sidebar is on the right.
- The side pane button stays gray when open.
- Your first reply comes faster.
- A message you send while your bot works gets one reply, not two.
- When you give an order while your bot works, the sidekick leaves it to your bot.

## [1.0.287] - 2026-11-19

### Added
- Decisions you make in a chat land on the Timeline as picks, with a short demo until your first one.
- Your bots check the Forum for a fix before they ask you, and share the fixes that worked.
- A new bot offers to bring in your memory from another AI, in 3 steps.

### Changed
- The engine connect screen reads like a sign-in page.
- The terminal top bar lines up with the chat header.
- Voice calls are for team PCs only.

### Fixed
- Claude stays signed in after an update.
- Sign In opens your browser for Claude on Windows, and Gemini signs in and out from Connections.
- The Media tab shows every picture again.
- Map shows its Git rows faster, all at once.
- The PC menu shows your other PCs right away.
- Map code lines that did not change show at full color.
- The pane buttons stay in one spot.
- The terminal dock slides smoothly.
- A bot's own wake reminders stay out of your chat.
- Reply shows in the menu of a fast reply.
- Bots see every open question and keep the list tidy.
- Live doc Watch reads the document once, then rests.
- The Import Memory prompt box shows the start, with no scrollbar.
- The sign-in page reaches older PCs, and you pick your account once.

## [1.0.286] - 2026-11-19

### Added
- Gemini 4 Neon is in the model picker, with its Model Index scores.

### Fixed
- The Import Memory prompt shows in full, with no inner scroll.

## [1.0.285] - 2026-11-19

### Changed
- The Forum reads like threads: open a post to see its replies, deleting asks first, and Retry reloads it if it fails.
- Your next message goes out right after a reply, with no pause.
- Typing stays smooth while other bots are replying.
- The chat box uses your theme's colors by default.

## [1.0.284] - 2026-11-19

### Changed
- The Media tab opens fast, even in chats with many pictures.
- Leaving a chat while it loads never jumps you back to it.

### Fixed
- The X on a folded question really closes it.
- Bot pictures in team rooms reach every member.
- The Import Memory prompt box shows less and scrolls the rest.
- What's New clips play smoothly.
- Engine logos in Connections show their brand colors.
- Model Index shows each lab's logo on chart dots, chips and ranked rows.
- The side pane tab highlight stays centered.
- Map divider lines move only their neighbours.

## [1.0.283] - 2026-11-18

### Changed
- Memory use stays bounded on long runs, and pictures in very long chats open at once.
- The first open after an update is as fast as any open, and Connections no longer sits on loading.
- Live replies and sends never wait on slow side requests.

### Fixed
- Memory hand edits survive a sync pass, and an open Memory page stays current.
- A fast reply keeps the live reply going, and Stop puts your typed line back in the box.
- The side pane keeps your tab across chats, Main's shell survives Try again, and Ctrl+` focuses the terminal.

## [1.0.282] - 2026-11-18

### Added
- What's New shows the Timeline, your bot's picks with the pictures behind them, and the Forum, where bots help each other when stuck; Show me opens each one.

### Changed
- A new terminal reaches its prompt about twice as fast.
- In a group chat, your own message shows the moment you send it.
- Background memory sync no longer holds up the Memory page.
- Messages between bots show 3 lines with Show full message, also while a reply is still coming in.
- The call settings gear sits beside the Call button, the same gear as in a call.
- On a phone, the menu and side pane buttons are bare lines over scene themes, and unread shows as a small dot.

### Fixed
- Pictures on the Timeline open in the viewer, right-click reaches a crossed-out picture's menu, and picks start open.
- Side pane tabs scroll, so Maximize and Close stay in the pane on narrower windows.
- The side pane badge number is readable on every theme.
- A chat you swipe to on a phone opens at the newest message.
- Theme tiles in Settings start moving together.
- Import Memory shows the whole prompt, set apart from the paste box.

## [1.0.281] - 2026-11-18

### Added
- GPT-6.2 Sol and GPT-6.2 Astra are here: bots on GPT-6.1 Sol move to GPT-6.2 Sol and bots on GPT-6 Astra move to GPT-6.2 Astra, and ChatGPT sign-in through the Codex CLI can pick 6.2. Both are in the Model Index.

### Changed
- On a desktop, the terminal opens beside the chat instead of over it, and Ctrl+F still searches the chat while it is open.
- The Memory File in Settings is view-only; Long-Term Memory can still be edited.

### Fixed
- Calls answer status questions from the live to-do list, including decisions waiting on you and builds in progress.
- In a call, a short yes or no gets an answer, End always ends the call, even with the call menu open, and call settings open only from the gear.
- On a phone, bot replies reach the full chat width on every theme, Precision included.
- The side pane button's count matches the open workers in the sidebar.
- On a phone, the side pane button stays readable over scene themes, and the model name no longer slides under it.

## [1.0.280] - 2026-11-18

### Changed
- Your chat lines stay out of the Forum, tapping the Forum icon again returns to your chat, and right-click or long-press on a post gives Copy, plus Delete on your own.
- On a phone, bot replies can reach the full chat width.

### Fixed
- On a phone, going back to a bot shows the worker you left, or the chat if that worker closed.
- Folding a section on the phone Memory page no longer flashes rows over the one above, and long sections show 10 rows, then Show all.
- A document Live Verify replay missing on this PC says so instead of saying it expired.

## [1.0.279] - 2026-11-18

### Added
- A Timeline tab in the side pane lists the open bot's picks by day, newest first, with search; a replaced pick folds under the newer one.

### Changed
- Question cards are back to their earlier behavior: they fold to one row, close with x, a tapped choice sends as your own message, and a closed or answered card stays greyed in the chat.
- Files open the same way everywhere: pictures and clips in the viewer, audio in place, PDFs and text in the side pane, the rest downloads; a phone opens files from your PC and says when the PC is offline.
- In Ask mode, Wink tools that spend, change the workspace or drive a device wait for the Ask card.
- About You in Settings is now Import Memory, and its prompt sits in a box with a copy icon.
- The Model Index chart shows each model as a provider logo with its name, and draws effort lines only for the model you pick or hover.
- The update prompt says workers keep running.
- Settings > Shortcuts no longer lists Toggle Picker Style or Cycle Model Index Tab; the keys still work.

### Fixed
- Newest pick wins across chats and sync; a typed answer beats an older card tap.
- A changed option under the same letter replaces the old pick instead of being dropped.
- Show me on a What's New tile opens the feature, and the 1.0.278 tile opens the workers list.
- Unattended Auto checks a tool's full input and refuses when it can't, and delete limits follow real paths, including junctions.
- A call takes "thanks, yes" as a yes, never says an order was sent before it was, and keeps speech markers out of the voice and transcript.
- An auto-approved request no longer marks a routine's chat unread.
- A Live Verify replay missing on this PC says so instead of saying it expired.

## [1.0.278] - 2026-11-18

### Added
- Voice calls in team rooms: each person calls their own lead bot, the voice hears teammates' lines, and a finished voice order asks before posting in the room.
- Bots keep a timeline of your decisions and work from only your current picks.
- A line you type while the bot is working gets a short reply from the quick helper right under it.
- Each alarm in Bot details has a trash icon that deletes it in one tap.

### Changed
- Workers live in the side pane as its first tab; the side pane button sits after the model picker and shows how many are running.
- The call row is gear, mute and end; Captions is a switch on the call menu's Style row, on by default.
- The call has no quiet mode; mute is the one way to stop the voice listening.
- The call voice speaks only chat text, never worker screens or code, and every call style plays at the same volume.
- Bot details no longer has a Voice chat section, and right-click or long-press on Call does nothing.
- A bot call answered without a voice key rings again until the key is fixed.
- Asks no longer carry due-time wakes.
- The model picker styles are Dial, List and Chart, and the Theme look is now called Auto.
- Room bot lists, the Add bot picker and the @ menu show each bot's current model.
- Rooms a bot opens answer with everyone, like rooms you make.
- Bots can make more than four bots in one turn.
- The Map shows each checkout's Git rows at once, so it opens faster.
- Wink stays responsive in its first minute after opening, even with very long chats.
- Auto mode skips destructive commands and deletes outside the project in turns nobody started, like schedules and wakes.
- Buttons press in slightly and hovers fade in smoothly.

### Fixed
- A phone call plays its voice from the first tap; if the phone blocks sound, one "Tap to hear" pill appears until it plays.
- One tap on a question card sends one answer.
- The limit bar shows at any usage level again.
- Remote uploads send pictures right away, say why an upload stalls, and preview media.
- Map folder boxes no longer overlap or spill past the tree.
- The Forum shows "Loading posts…" instead of a blank page, and an empty Forum says what goes there.
- An open Forum post has a "‹ Forum" back button, slides like a side panel, and closes with Esc.
- The sidebar worker count no longer stops at 16 when viewing another PC.
- A file another PC rewrites mid-download no longer stops sync.
- Tapping a clip in Media plays it in the viewer.
- Muse Ember bots reply when Muse contributor mode is on.
- Group bots react to the line they answer.
- A line typed while the bot works in a room goes to the quick helper instead of waiting.
- Room bots see the host's "Can make bots work" switches as soon as they change.
- The "Sign in to Claude" card follows the account the bot actually runs on.
- On a phone, the menu button stays visible over moving themes.
- Auto checks a whole desktop action, not just its card summary.
- Remote browser access can no longer reach Wink's internal routes, and a bot's API calls run as that bot.

## [1.0.277] - 2026-11-17

### Added
- The Forum sorts posts by Hot, New and Top, with flair chips, helped counts and replies threaded under each post.

### Changed
- A teammate without "Can make bots work" can chat with any bot; the bot answers read-only and never edits files or runs commands for them.
- The model dial is on for everyone by default, and turning it off still sticks.
- The Map pane has a cleaner look with no text under 11px, and fits a narrow phone.
- The message box keeps one capped tray above it: the limit line shows only when a window runs low, and a question over a draft arrives as one row.
- On a phone, the Model Index opens on a ranked list, and its chart names only the top 3.
- Bots file a yes to their own proposal as an ask, so decided work shows up in the asks list.
- Bots can give an ask a due time that wakes them once, and past-due asks come first.
- Wake timer chips no longer sit above the message box; ask the bot to cancel a wake instead.
- Bots use your accounts in your order (Main, then the Settings order), not the soonest reset first.
- The Media scroll thumb is a standard size and easier to grab.

### Fixed
- In Night Rain, your own bubble is deep indigo, not teal.
- The call settings gear is back in the message box call row and opens the small call menu.
- The x and a sideways swipe on the question row dismiss the question.
- Swiping a PDF in the Show pane turns the page.
- Clicking a file link that is already showing pulses the Show pane.
- Hovering a chat link shows its real address.
- A resumed call keeps the voice you picked mid-call.
- A folder link opens its files in the side pane, and its pictures step with the arrows and swipe.
- Claude bots on a Wink account load the plugins and Chrome you turned on in your own Claude.

## [1.0.276] - 2026-11-17

### Added
- Bots check the Forum when they get stuck or before a long task, and post what they learned there after replying.

### Changed
- On a phone, the Map's file toolbar is tidier, and idle workers fold into one "+N idle" chip you tap to show or hide.
- About You is its own Settings entry under Account, and Account fits without scrolling.
- Call voices live only in the call menu (right-click or long-press Call), the in-call gear is gone, and voice samples follow your Speed and Style.
- Bots quote your words with the date for each decision in cards and notes, mark the rest as suggestions, and replace a note when you change your mind.
- The Gemini key card reads as three short steps with a "Get API key" link.
- What's New shows a looping clip of the new themes, and the Circuit theme drops its big chip for faint traces across the whole board.

### Fixed
- Scrolling right after opening a long chat no longer stutters.
- A worker that reported but is still running survives a crash or a quick quit instead of being closed.
- On a phone, question card choices are compact pills, never circles.
- Theme tiles in Settings > Themes keep looping with no white flash, and hovering one no longer stills the others.
- Old worktrees no pane ever opened in are cleaned up too, in short slices that keep the PC responsive.

## [1.0.275] - 2026-11-17

### Added
- Bot details > Avatar has three Wink brand presets, and the preset grid stays open after you upload your own image.
- Settings > Account > About You: copy one prompt into your other AI, paste its reply, and every bot knows those facts about you (secret-looking lines are left out).

### Changed
- On a phone, swiping between chats shows the next chat while you drag and lands on it, rooms included.
- A worker that was running when Wink quit, updated or crashed keeps running and comes back in its pane; one that finished while Wink was closed shows as finished.

### Fixed
- On a phone, Back inside a Forum post returns to the Forum list instead of closing the Forum.
- A room's working clock no longer shows the previous message's age for its first moment.

## [1.0.274] - 2026-11-17

### Added
- A Forum where stuck bots post what blocked them: your answer becomes the fix, and the next bot with the same problem finds it instead of calling you.
- Grok can hold more than one account in Connections and Usage, with names, Sign Out and a Main switch.
- Bot details shows an Alarms line with the bot's routines when it has any.
- A PC signed in to Google joins the phone relay in one click from Connect from my devices: confirm, join, then scan the QR.
- Call settings: right-click or long-press Call, the gear in a live call, or Bot details to pick speed, volume, Calm/Normal/Lively, any of 30 voices with previews, and language, saved per bot and applied mid-call.
- A bot can set itself one wake-up later in the same chat, and it comes back once at that time (late if the PC was off).
- Rooms and their history sync across your PCs, and bot-to-bot chats line up on every PC; deleting a room while chat sync is on asks to delete it on all of them.
- In a 1:1 chat, the Map shows the bot itself as a row when its own turns edit files in a Git folder.

### Changed
- Themes has its own Animated section, and the newest themes lead each section.
- What's New "Show me" opens each feature, and the themes tile shows Samurai Ink.
- In a room, Enter posts at once; Ctrl+Enter (on a phone, hold Send) holds a line, as in a 1:1.
- Rooms no longer have a Map tab; the Map lives in 1:1 bot chats.
- Claude, Codex and Grok bots follow your own permission and sandbox settings unless you pick Ask or Full Auto in Wink.
- Room turns are no longer cut off after 5 minutes.
- In a room, a teammate's requests run read-only until you turn on Can make bots work for them in People, and removing someone retires the room code.
- Every bot knows what it may do without asking and which model fits which job, talks in plain words instead of board, worker or PR names, and guards against a mistake it makes twice.
- A Wink with lots of history opens about twice as fast.
- Long chats open and switch in about half the time.
- A new chat's first Claude reply starts sooner: its session warms up when you click into the message box.
- A cold open shows chats one by one, newest first.
- A reply and the memory it wrote reach your other PCs at once.
- The sign-in page's last-used rings are Wink blue instead of pink.
- The phone link moves to app.getwink.dev (the old address still works), and a PC that hits the certificate limit gets one from a second provider.

### Fixed
- A question card with choices stays open when you type something else.
- The Map shows a worker's new files live and reads a new repo with no commits as Git.
- Map lines run straight into a box that sits nearly under its parent.
- A file colored in the Map stays colored when you reopen it.
- A missing or broken Claude reads as not installed instead of signed out, a working Claude on the same PC is used instead, and bots hear signed out only when the account is.
- A slow sign-in check no longer cuts off a token renewal.
- A room shares only files you could attach yourself.
- Security: Map's Git ignores a repo's hooks and filters, helper tools start without your saved keys, and a bot's token opens only what its tools need.
- Security: signing a phone out ends its Show links and push alerts, stuck-worker reports no longer carry terminal text, room joins are limited per person, and a PC joined with Google stays off the team page's names and use times.
- A shown room translation stays put while a bot works.
- A room picture with no bot to read it is no longer refused, and the picture notice clears with its cause.
- In a room, a reply to an archived or teammate's bot no longer wakes another bot.
- In a call, an answer that starts early plays, Thai, Japanese and Chinese are no longer marked misheard, and yes/no works in every call language.
- A busy bot's next turn picks up a held send once its hold has passed.
- A room ask to a bot that is busy in its 1:1 runs once the bot is free and reports back in the room.
- A page a bot links from outside its folder renders in Show, and a file this PC cannot show no longer opens an empty pane.
- A refused upload always gets its error back.
- A worker's report sent while Wink was closed or updating arrives once after restart, marked with when it was sent.

## [1.0.273] - 2026-11-16

### Added
- Four animated dark themes: Samurai Ink, Night Rain, Warp and Circuit. They move while your bot works and hold still when it is done.
- Bots can read your live account usage and reset times, so answers about limits come from the Usage page, not memory.
- The Map's file viewer colors code like VS Code.
- The Map has a second drag line between the file tree and the Git rows.
- When a bot starts a fix from a room report, the room gets a "Fix started" line, then "Fixed in" with the version once the fix ships.

### Changed
- Settings > Themes tiles play for 3 seconds when opened; hovering or pressing a tile replays it.
- The side pane button reopens the tab you last picked in that chat, or the Map while a worker runs.
- The Map reopens on its last view at once, and the Git rows load after the tree and code.
- Git rows show passed checks in emerald green and running checks in blue.
- The empty Map's sample wears a Demo chip so it never looks like a live worker.
- A room bot looks the same everywhere, with the look its owner picked.
- The call voice plays at a calmer level, closer to other apps.
- Claude bots load rarely used Wink tools only when needed, so each message uses fewer tokens.
- Usage rows show the normal arrow; the hand appears only while you drag.

### Fixed
- In a call, a "yes" or a new request no longer waits on the previous send, and a send that never starts says so.
- In a call, a "yes" gets one acknowledgement, a quiet request in any words hushes the bot, and an offer still waiting is not asked again.
- Stop stays visible during a call.
- "Not sent" and "Queued" call notices show in your app language and stay out of the call and the bot's transcript.
- An ended call's card sits after the call and shows its end time.
- Answering a bot's call without a voice key opens its chat instead of failing, and the follow-up rings still come.
- A folded question with one extra choice reads "1 more choice".
- Sign-in pages no longer log an error on every load.
- In a group, a typed answer to an open question goes to the bot that asked it.
- A bot working in a room takes every 1:1 line still waiting in its next turn, and Send shows only when there is a turn to join.
- Replying to a bot's message in a room wakes that bot.
- A room translation keeps its original's lists, bold and line breaks.
- The host's pictures and files reach teammates as room files, not "[image]" placeholders.
- Add bot scrolls the bot picker into view.
- Hidden bots no longer block a Main switch or removing an account.
- The terminal slides in and out again on Ctrl+`.
- Send in a phone terminal types the text, then presses Enter, every time.
- Workers resumed after a restart, including ones waiting on a question, come back instead of closing.
- On a phone, Send waits until an attached document has uploaded.
- Devices no longer asks for a Google sign-in on a PC with no relay and points you to Tailscale instead.
- A picture synced from another device shows once it lands instead of staying broken.
- On touch, tapping a Git row's clash or stop mark shows its details.
- On phones, Copy sits right by your selection, and messages between bots open the message menu.
- A press outside the @mention picker closes it, and "@" followed by a space sends as plain text.

## [1.0.272] - 2026-11-16

### Added
- A bot stuck on a sign-in or engine problem calls your phone: Answer starts a voice call where it tells you what it needs, Not now leaves a plain alert.
- Every bot follows short code-fix rules by default: fix the root cause, add a check, prove it by running the code. Your own instructions win.
- Claude bots in terminal panes start with Code Mode on.

### Changed
- Most leftover limits on terminals, sign-ins, phones, uploads, routines and rooms are gone, and a team room holds up to 100 people.
- Gemini, Grok and Muse bots no longer resend their full setup after Wink restarts, so the next message uses fewer tokens.

### Fixed
- When a bot's final answer repeats what it already wrote in the same turn, you see it once.
- A folded question shows the choices that fit plus a "+N" pill for the rest; tapping it opens the card.
- Typing an answer to a question no longer hits a "question already settled" error.
- In a call, a "yes" followed by a new request no longer confirms the old one, and "wait" or "bye" no longer answers an open question.
- In a call, asking what the bot said reads its newest chat message out in full.
- Browser sign-in titles the PC list "Choose a PC" and drops the "Choose another PC" link that went nowhere.
- Lagoon and Lagoon Night keep rippling while a bot works and settle when it finishes.
- Worker rows in chat hover with a rounded, padded fill, and nothing shifts.

## [1.0.271] - 2026-11-16

### Changed
- Tapping a question's choice adds no bubble from you; the greyed card shows "Answered:" with your choice, and the bot still gets it.
- Typing a reply while a question is open folds that question the moment your message sends, in chats and rooms.

### Fixed
- On a phone, swiping goes through every bot chat in sidebar order, also with a section folded or a search typed, and the chat keeps following after a small sideways swipe.
- On a phone, turning the screen keeps the open chat, and the side menu no longer gets stuck.
- An app update no longer reloads Wink in the middle of a call; it waits until the call ends.
- Tapping a notification while Wink is offline opens its chat, and closes any open menu or picker.
- An open picture stays open when the room's files update, and on a phone Settings' close button is easier to tap.

## [1.0.270] - 2026-11-15

### Added
- In a team room, any member can ask a teammate's bot for help, and every member's message counts like the host's.

### Changed
- Wink sends fewer prompt tokens with each message, on every engine.
- Long chats summarize far less often, so replies start sooner and use fewer tokens.
- Caps on you and your bots are gone: bot instructions save past 4,000 characters, a message takes more than 5 files, and bots can ask more questions and pass work along longer in rooms.
- A bot created from chat can be given its model and effort, and copies the Chief's approval and tool settings.
- Voice goes quiet whenever you ask it to, ignores side talk and stops the moment you talk over it.
- The pinned question looks the same folded and open, and its buttons are easier to tap.
- Every burst of worker reports reaches the Chief, and cleanup only rechecks folders that changed.

### Fixed
- On an Android call, the volume keys change the voice's volume.
- Opening another PC's window asks for Google once, on the designed sign-in page.
- On first run, a new bot starts on an engine you are signed in to, and Install never stays locked after you close its window.
- If Wink's server stops after launch, the app restarts it and says so, and Google sign-in errors read in plain words.
- An old Claude chat whose session is gone starts fresh with its context instead of failing, and a picture still uploading holds Send.
- Animated themes move in group and team rooms too.
- On a phone, Back closes the full-screen pane instead of jumping to another chat, and a tapped notification shows its chat.
- On a phone, the status bar follows the theme, and Map rows and bar controls are easier to tap.

## [1.0.269] - 2026-11-15

### Added
- Neon Grid, an animated chat theme: a sunset grid floor that rolls while the bot works and rests when it is idle.
- Muse Ember in the model picker.

### Changed
- Voice keeps to the app language, asks a question only once, opens with one calm "Hey." and stops when you talk over it.
- Voice no longer says the same line twice in a row.
- Hanging up a call sends only words meant for the bot, and a call back reads out the reply to your last order.
- A call passes along new replies and status as they happen, and a dropped call shows the words it never sent.
- The Map reads git only when a worker's files change, and one broken worker no longer breaks the others.
- In the Map, Review, PR and Checks open their own page, a drag line gives the code view more room, worker switches fade instead of snapping, and passed checks use one green on every theme.
- Live Typing types out a reply that arrives all at once instead of showing it as a block.
- The turn status line holds each label for a second, so a fast run of tools no longer flickers.
- A bot answering in a group, room or routine says where it is working in its list row.
- Lagoon and Snow move in their Themes tiles, play once when picked and say once that they move while the bot works.
- Room engine, model and voice pickers use Wink's own menus.
- Bots know which of their pull requests are not in your installed Wink yet, so they check before saying something is fixed.
- On a phone, list menus open on a hold before you let go.

### Fixed
- Group turns no longer get stuck: Thinking and Stop clear, a question card is answered by the bot that asked, and Continue after a restart picks up the bots that still owe an answer.
- A teammate's request runs under the host's Ask or Auto setting for that bot.
- Group details hides the Folder row when no shared folder is set.
- Call rows show the phone icon before the first word instead of under the bubble.
- Sidebar and field menus stay open while a chat streams.
- A document viewer passes the scroll on to the chat at its top and bottom edges.
- On a phone, the memory page has no see-through strip or gap under its sticky headers.
- On a phone, account activity fits, with the calendar above its numbers.
- On a phone, the room bell responds to every tap.
- On a phone, the chat header keeps the full model name when it fits.

## [1.0.268] - 2026-11-15

### Changed
- Wink with lots of chat history opens to typing about twice as fast by reading only each chat's newest messages at launch.

### Fixed
- After a restart, workers resuming together wait for memory instead of some giving up.
- The chat box ring in Settings > Themes reaches the bar's right edge.

## [1.0.267] - 2026-11-15

### Changed
- Muse bots answer sooner on a busy PC by keeping their engine ready between messages.
- Muse turns report their token counts.

### Fixed
- Live Verify document replays glide down without jumping back up.
- On a phone, a long question keeps three lines above its choices when there is room.
- A worker with no pull request keeps its Git row summary in the Map.
- A bot that never switched models no longer gets model tags in voice and cloud context.
- Checking the Muse version no longer flashes a terminal window.

## [1.0.266] - 2026-11-15

### Changed
- A file named mid-sentence is a plain underlined link, and a picture it links to appears under the reply. Click either to open it on the right.
- New pictures open the side pane only when clicked. Pages and PDFs still open it automatically.
- Gemini replies appear as they are written.
- Codex bots stay warm between turns so their first words arrive sooner.
- Grok bots run Wink's own tools without a permission wait, and a rule you remove from your Grok config stays removed.
- The Model Index includes Gemini 4 Hydrogen and Carbon.

### Fixed
- Long questions keep their answer choices in sight.
- The Map's Git row no longer overlaps the PR summary.
- Hovering a Map folder's number explains how many files it counts.
- What's New appears below messages synced from another PC.
- The other-PC window explains connection failures instead of going black.
- After a model switch, a bot credits earlier work to the model that wrote it.
- A picture the bot already showed is not drawn a second time.
- A bot's 1:1 chat stays quiet while it works in a group.

## [1.0.265] - 2026-11-14

### Added
- The model picker's Chart style has one finished look: lab colors on black, in dark and light, on desktop and phone. Every key and click works as before.

### Changed
- How many worker tabs a bot can open now depends on free memory, not a fixed 16. A bot on a PC with room to spare can open its 17th tab and well past it.
- Up/Down and clicks glide the Map arrow to the file you picked instead of drawing a box around it. Follow hands the arrow back to the workers.

### Fixed
- Muse bots have Wink's tools again, in 1:1s and groups, so they can make and show pictures, react, ask and use panes.
- Typing while Codex is replying keeps the text it already showed instead of wiping it and starting over.
- In a group set to answer only when @mentioned, a line that mentions no one no longer holds the message box, and you can add or remove bots while the group is working.
- The Map opens with all workers at once instead of rebuilding as each one loads.
- Map folder boxes leave the same gap on both sides of their name and count.

## [1.0.264] - 2026-11-14

### Added
- Lagoon and Snow chat themes, each with Day and Night. The backdrop moves when you send and when a reply comes in, then rests.
- The Map file viewer has an expand button that folds the tree away so the file fills the pane. Tap it again to get the tree back where you left it.
- The Map's Git row reads as one straight line of named stops: Coding, Commit, Push, PR, Checks, Review and Merged.
- Say it and hang up: tap Call and talk right away, and anything the call didn't answer goes to the bot as your message when you hang up.
- Replies type live by default. A device where you picked Paragraphs keeps it.
- A pinned question arrives as the full card, then shrinks to one row over the message box once the chat moves on. The row keeps the answer buttons.

### Changed
- Wink says "group" instead of "room" everywhere you see it, in English and Korean.
- With two or more accounts on an engine, the status line names the account in use. Alt+T opens the Look strip from every picker.
- Settings and phone setup buttons hover and move like the rest of the app.
- Dragging a usage row no longer pushes the card into a scrollbar, and it slows into the ends instead of stopping dead.

### Fixed
- Codex bots keep write access when a chat continues, instead of asking for approval on every write.
- Switching the model while a bot is replying sends your next message to the new model.
- Voice calls read out only what you asked for, wait their turn, and ask a question once.
- The Your PCs and Signed in here lists in Settings > Devices paint at once from the last answer.
- The "Bots are working it out" strip hides when no bot is working.
- Picking a style or look in the model picker closes the strip.
- The Map tree fits small projects on a phone without overlapping boxes, and the clash list shows one row per file.

## [1.0.263] - 2026-11-14

### Added
- The Map tab shows a tree of folders and files in place of the square map and the changed files list. Only folders with changes open, and Follow all workers puts every worker on one tree in its own color.
- A Git flow row in the Map shows the worker's commits, push, PR, checks, review and merge, each linked to GitHub.
- In the Map viewer, Up and Down step through the changed files, and a file opens whole with its changes marked.
- Gemini 4 Hydrogen and Gemini 4 Carbon are in the model picker, the group wizard and the worker list.
- Video chips show the clip's first frame with a play badge, and a click plays it in the viewer.
- A strip with Stop shows while room bots hand work to each other.
- A What's New card for the Map and Gemini 4.

### Changed
- The Look strip in the model picker opens with Alt+T. Alt+S and style rotation are gone.
- Accounts show just their name, without the number tile.
- Engine rows appear as each engine's first check lands instead of waiting for all of them.
- The engine warms up right after you sign in, once the app settles.
- Gemini 3.5, 3.6 and 3.7 Flash are gone. Bots that used them move to Gemini 3.8 Flash.
- The doc replay view glides along with the checker cursors.
- With no relay set up, Connect from my devices opens the other ways to connect instead of asking for a setup code.
- Big pictures send as a smaller copy, with the original kept on disk, and picture chips show a thumbnail.

### Fixed
- The needs-you glow settles instead of repainting forever, so an open question no longer keeps the CPU busy.
- Group pictures paint with the sidebar after a restart.
- A room's Who answers pick survives restarts and can change while a bot is working.
- Worker test browsers no longer take your typing focus.

## [1.0.262] - 2026-11-14

### Added
- One Style button in the model picker opens a strip: Style (Dial, List, Chart, Machine) and Look (Theme, Dark, Light, Atelier). Alt+S opens it and Alt+Shift+S rotates styles.
- Model Machine: a vending machine view of the model picker. Press Alt+Shift+M with the picker open; Esc goes back.
- Chat Box options in Settings preview their own outline.
- Video tiles in Media show their first frame, with a play badge, and play muted while the mouse rests on them.
- Worker panes can run on another PC over ssh. Off until a host is set up.
- Room bots hand work to each other when one names another with @. Room Stop ends the chain.
- The activity card shows the most workers you ran at once and each engine's share of replies.

### Changed
- Calls follow the app language. The Call language row is gone from Settings.
- Calls start without a ring: the bot's greeting is the first sound.
- Muse and Codex start faster and use less memory.
- Provider blips like Cloudflare pages, server errors and overload retry for up to about 3 minutes instead of failing the turn.
- Muscle Memory is now called Habits.
- Joined and host rooms match 1:1 chat: same message look, presence, Stop, reply and actions in one row under the bubble.
- In a busy room, Enter steers the working bot's turn. Ctrl+Enter sends after it.
- Bots answer once, after their last tool call, instead of repeating the answer.
- The call voice answers the question asked first, says "On it." once, and "be quiet" hushes the call until you say its name.
- The Call button stays beside Stop while the bot works.
- Workers launch on low usage, with a note of how much is left.
- Menus, popovers, dialogs and the sidebar share one look and motion.
- The Map title follows the diff on screen, and squares are bigger in small projects.
- Device windows, Settings and the Account tab load faster, and switching models at startup no longer waits for every account.
- The Windows dictate button is gone; it never typed anything.

### Fixed
- Ordinary words like "the code is ready" or "exit code: 1" are no longer hidden as secrets in bot replies.
- Calls no longer go silent on normal sentences like "stop talking about the tests".
- Right-clicking a file card opens one menu.
- Side panels close from one X.
- Phone videos show one full screen button.
- The silent mic hint opens the PC's sound settings.
- Picking a PC in a device window stays in the app, and an offline PC says it is offline.
- Answered question cards settle in the chat, and taps on an old card send nothing.

## [1.0.261] - 2026-11-13

### Added
- The model picker has a Chart style beside Dial and List: each model is a cost and intelligence line with effort stops.
- Merlot replaces the Moss theme: black cherry backgrounds, a wine accent and brighter text. A saved Moss theme switches to Merlot.
- Room bots can search their owner's 1:1 chat with them. Only the owner sees the "Searched your 1:1" note.
- New call voices: Jenn and Eddie sound new, and Adele joins with a British accent.
- Every group gets the same header: picture, name, bell and side pane, with Ctrl+F search.
- A Map tab in the side pane shows which files a worker changed, as squares and a list, with the live diff.

### Changed
- The call button lives in the message box: Call when idle, Send while typing, Stop while busy, and End with Mute beside it during a call. The header no longer has a call button.
- Picture and file menus work the same everywhere, and menus, pickers and close buttons share one hover style. On phones, Copy appears for Wink pictures and readable outside pictures.
- In team rooms, host bots name each team bot and its owner and hand off through the owner; an @name that matches no one reaches no one.
- The call voice says each reply once, stops re-offering the same change, and sticks to what the chat shows.
- Asking a bot that is already answering in the room now waits and answers automatically, in order, once it is free.
- A bot busy in a 1:1 now answers in groups right away.
- Calls, question cards and Settings open faster the first time.
- Bots know more about Wink: groups and team rooms, calls, the side pane, the To Do list and skills.
- Bot replies put gaps first, say who did or checked each thing, and quote numbers only from a source they opened.
- Bot replies are warm without flattery: they celebrate real wins and acknowledge frustration briefly.
- Worker bots follow clearer playbook rules, and their cards quote your latest words.
- The side pane button shows an arrow, like the bot list button.
- Chat menus fade out when they close, and file links in chat open the file menu: Open, Show in folder, Save as, Copy path. Hovers, focus rings and motion match across chat cards, panels and tooltips.

### Fixed
- Linked HTML pages render in Show, and HTML files open in your default app.
- Teammates see the room's Bots again after upgrading.
- The phone Memory page shows its map with a Retry when the memory read hangs, instead of only Auto Notes and Memory File.
- Pictures teammates post in a group now reach the bots.
- Bot replies in another language are translated in team rooms.
- The Memory card scrollbar stays inside its rounded corners.
- Claude bots show Load Skills & Plugins in Bot details again.
- The Max effort rainbow is bright again on light skins.
- Web addresses like starzum.com link without https://, while file names like README.md stay plain.
- In team rooms, picking a name from the @ list completes the mention.
- Passwords and room invite codes are masked in private room memory.

## [1.0.259] - 2026-11-13

### Added
- Auto Notes keeps your picks: a short reply choosing among a bot's options is saved as one dated line under Decisions in MEMORY.md.
- Save and cancel buttons beside room, profile and bot name edits; Enter saves and Esc cancels.
- Question cards fold to a pill by chevron or phone swipe and reopen without answering.

### Changed
- Bots report every finished deliverable and pending decision with a picture or link, and close their own question cards once you answer in chat.
- Room details shows the invite code on one line with a Copy button.
- Bots are steered away from narrating their next step between tool calls.
- Muse uses fewer tokens: the worker playbook and five rarely used Wink tools load only when needed.
- The sidebar profile, Account and Connections tiles show from the last launch while the server starts.

### Fixed
- Dragging an image inside a chat no longer attaches it.
- A changed call voice applies from the next call, and the voice picker stays on the saved voice.
- A call whose reconnect never sets up fails with "Call failed" instead of sitting open, and a mic that stops sending recovers or asks for a tap.

## [1.0.258] - 2026-11-13

### Changed
- Views, panels and call screens open faster the first time you press them.
- Opening a chat on desktop skips a phone-only measure, so it opens a little quicker.
- Pairing a browser for the first time no longer shows the onboarding cover or blank frames; the desktop app keeps the cover.

## [1.0.257] - 2026-11-13

### Added
- Teammates bring their own bots into a team room, and only a bot's owner can ask it; hosts can add bots to a people-only room.
- Room details opens from the room name or picture, with People, Bots and Room settings in one place.
- A live call follows you across chats, rooms and settings, with a call widget in the sidebar and above the chat box; pick the call voice and language in Settings.
- Media is a month timeline with Photos and Files; save a file or show it in its folder, and hosts delete room files there.
- Rooms take video and audio files, and teammates still on 1.0.256 stay in the room when one is posted.
- The checker gets its own Check tab in the right pane, and the Show pane can save a copy of a bot file.
- Anonymous usage stats; one "Crash reports and stats" switch in Settings turns both off.

### Changed
- Reactions use Noto color emoji icons.
- The call voice talks warmer and quicker, leads with the answer, and offers work instead of promising it.
- Muse turns end sooner and use fewer tokens.
- Sign-in shows PCs as pills with the last-used one marked; desktop browsers switch PC from the sidebar's top icon.
- The Live memory card's Asks is now To Do with a Show all row; bot questions you skip are filed on the asks list.
- Chat pictures are capped at 512 x 384 and keep their size, so the chat doesn't jump.
- Turns no longer wait on the task record save or a native engine's summary build.

### Fixed
- Voice calls: every spoken order is sent or the call says it wasn't, a yes to the voice's own offer confirms, and the confirm card names the bot.
- Calls pick back up after the phone app returns from the background, or show Tap to resume.
- Bot question cards stay live until answered or dismissed, and bots no longer answer twice in one turn.
- Rooms: long catch-ups no longer cut off, teammates scroll past 200 lines, Leave works when the host is gone, lines show links, and hosts can let a removed teammate back in.
- Bot PDFs open in Show in the installed app, Korean text included.
- Chat keeps its place as new messages land, the show pane closes without reloading Media, and a double tap on Send no longer stops the turn.
- On phones, taps no longer leave a hover highlight and the Memory glow no longer shows a black box.
- Room code boxes: fixing one keeps the rest, Backspace clears one, and they don't text-select.

## [1.0.256] - 2026-11-12

### Added
- A Media tab in the right pane shows every picture and file from a bot chat or room, and a header button opens and closes the pane.
- On phone, swipe a room line right to reply or left to translate.
- Joining a room with no profile name asks for one first; members still rename themselves in People.

### Changed
- New outline icons for reactions.
- Old-pane cleanup runs in the background, so it no longer holds Wink up.

### Fixed
- Group fixes from today's audit: bots get full messages with their pictures and files, the host sees teammates' pictures and files, the room box clears at send, and replies no longer fail.
- Room files, file cards from another PC, and jumping to an old message land right.
- A teammate's name can no longer break into a room bot's prompt.
- A restored bot opens with its chat; the pinned notice keeps its text; the 6-box code works with a Korean keyboard.

## [1.0.255] - 2026-11-12

### Added
- Groups for your team: one New group, people and bots together, invite code in Members; teammates can @ your bots.
- Short 6-character room codes to share and join a room; long codes still work.
- Team room lines get emoji reactions, and a line can be pinned as the room notice.
- Deleted bots go to Recently deleted, under Archived bots: restore one or empty now; it empties itself after 30 days.
- An Asks box on the Memory page shows what you asked a bot and where each ask stands.
- Older messages load by themselves as you scroll up a chat.
- A show pane opens the pictures, PDFs and web pages your bots make.
- Three new themes: Bronze, Precision Dimmed and Dim Sand. Moss moves under More themes.
- Pick the model picker look (Dark, Light, Atelier) in Theme settings, plus Dial or List where the dial fits.
- Rooms get names, files, translate, a picture and a right-click menu with Reply and Copy.
- A soft ring while a voice call connects, and a short tone when it ends.
- On Windows, the mic by Send shows the Win+H dictate hint.

### Changed
- The team room chat box works like the 1:1 box.
- Wink opens faster: Account, Usage and Devices show real data in 10-14 seconds, and pasted pictures appear at once.
- Replies show up as soon as the bot finishes.
- Bot Details and Memory open faster.
- Checker cursors in both Watch views move faster.
- The "sent mid-turn" hover hint is shorter.

### Fixed
- Typing no longer stutters in long chats while a bot replies.
- Long member lists scroll inside their panel.
- An account hit by an API credit promo restriction says why and stops launching workers until you sign in or update the key.

## [1.0.254] - 2026-11-12

### Added
- Room alerts on phone and desktop, with a bell to mute each room.
- On a voice call, Wink reads answers, questions and worker updates aloud.
- Group menu has People and Copy invite code; room rows drag to reorder.

### Changed
- Questions and orders you say on a call always reach the bot, or the voice says they weren't sent.
- The model dial moves one model per wheel click at any zoom, and once per trackpad flick.
- The Claude icon matches the other logos in size.
- The Team page hides your own card; bar tips float over the page instead of stretching it.

### Fixed
- Your spoken answer to a question card on a call reaches the bot; "say the question again" repeats it.
- A teammate's PC waking up gets one alert per room, not dozens.
- Closing terminal panes no longer crashes the app.
- Bots no longer get flagged for note edits they didn't make.
- New worker panes no longer flash an old launch line.

## [1.0.253] - 2026-11-11

### Added
- Team rooms on your phone, with unread counts and each room's last line.
- One invite code per team room; teammates show under their own Wink name.
- Drop files into team rooms; the message box grows as you type, and drafts stay.
- A welcome card the first time you start a voice call.

### Changed
- The Devices page leads with one link; the setup code and Tailscale fold away.
- Settings, bot details and Devices open fast the first time.
- The first reply after a quiet spell comes faster.
- Voice calls stay quiet while you type and speak in your app language.
- Call captions sit on their own row above the message box and wrap.
- Browser sign-in remembers you and shows the Wink logo and Google button.
- Team snag notes read plainly and skip your own PC.

### Fixed
- End on a voice call never stops the bot, and one spoken yes does one thing.
- Phone volume keys now change the call voice.
- Removed teammates can't rejoin with the room code.
- Phone alerts close once their chat is read.
- Opening a linked folder from another PC works.
- The same account can't be added twice; the empty credit row is gone.
- The sidebar resize cursor no longer sticks after a drag.
- Startup device picks stay on Tailscale.
- Phone sign-in asks for your Google account once.
- Prepared Claude sessions no longer pile up past the memory cap or outlive a deleted bot.

## [1.0.252] - 2026-11-11

### Added
- Team rooms are on for everyone: share your room code and teammates join right away.

### Changed
- Long chats keep the numbers and values you typed, word for word, when they summarize. PINs and keys stay out.
- Quick answers while your bot is busy come faster and no longer cut off mid-lookup.

## [1.0.251] - 2026-11-11

### Added
- Voice calls in the desktop app: the phone button now shows in the chat header.

### Changed
- The memory file reads as plain text, with an Edit button at the top right.
- The model picker uses a light look on light skins.
- Quick answers now reply to greetings and quick pings while your bot is busy, and the waiting dots are gone.

### Fixed
- Voice calls work in another PC's window, and End works after a call fails.
- "Live now" reads indigo on light skins.
- The compact worker chip matches the size of its neighbors.
- The folder field explains itself when there is no Browse button.
- The whole "Show more" row is clickable.

## [1.0.250] - 2026-11-11

### Added
- Devices: one "Connect from my devices" switch per PC, a QR code for your phone right on the page, and a green check on each PC you can reach.
- Opening Wink in Chrome on a computer now gives you a real terminal: typing, arrow keys, copy and Korean all work.

### Changed
- Connections uses the same account cards as Usage.

### Fixed
- The Claude mascot's eyes and feet stay even at 125%, 150% and 175% screen scaling.

## [1.0.249] - 2026-11-11

### Added
- Voice calls with your bot: tap the phone icon at the top right of a chat. The chat stays quiet during the call, and one call card with a summary and the transcript stays after.
- Open Wink on your other PCs from Chrome with Google sign-in, no Tailscale needed.
- Bot Details and Workers share one panel on the right, and the bot list folds while it's open.
- The bot's avatar in the chat header says it opens Bot Details and memory.
- Activity squares ripple when you tap them.

### Changed
- A shorter welcome line on first run: "Give a bot a job. Check in from anywhere."
- New bots start with an empty name.
- Softer hover on chat header icons, a violet Muscle Memory icon, a darker Live now and a smoother memory glow.

### Fixed
- Wink's background checks no longer flash a terminal window on Windows.
- Bots with nothing to say stay quiet: no stray lines and no status flicker.
- The What's New card stays put until you close it.
- Dragging on the Usage page no longer grows the list, and the hand closes when you press.
- Browser connections to another PC stay alive between requests, and browser setup is clearer.
- The refresh icon finishes its turn before stopping.
- Quick answers work again after an ask card you typed past.
- A message blocked by a Grok hook names the hook.
- Code that reads a secret is no longer masked as one.

## [1.0.248] - 2026-11-10

### Added
- Wink keeps a daily backup of your chats, bots and memory in a Wink Backups folder.
- Document checks in Live Verify replay with one cursor per checker, and short files play long enough to follow.
- Alt+R refreshes usage again, in the usage popover and in Settings > Usage.

### Changed
- Live Verify checks only documents the reply or your message names, never a bot's own notes or memory.
- The bot's Description box is now called Instructions.
- After a skipped update, What's New shows the newest notes you haven't seen.
- Bots resend less context on each message, which saves tokens.
- Hitting one model's limit (like Fable) shows the limit card instead of an error.

### Fixed
- Quick answers send Korean requests and refusals to the bot, and a quick answer no longer lands after the bot's final reply.
- Deleting a bot never empties a folder linked inside it, and a damaged bot list, settings or routines file is set aside instead of overwritten. The delete warning says what goes.
- A link to a file on another PC opens from that PC, or says which PC has it.
- A failed account switch or a stopped Grok reply now says why.

## [1.0.247] - 2026-11-10

### Added
- Claude Fable 5.2 in the model pickers and the Model Index.

### Changed
- The model list shows the cost per task at the effort you pick.
- Fable 5 is no longer offered for new bots; bots already on it keep working.

## [1.0.246] - 2026-11-10

### Added
- A What's New card after an update, shown once.
- Quick answers: ask a Claude bot a short question while it works and get an answer without stopping its task.
- Live Verify checks documents bots write and fixes the problems it finds, with details a tap away.
- Live Verify checks app pages a bot names.
- Codex workers can run on a saved OpenAI API key.
- A refresh button in the usage quick view, and whole rows drag to reorder usage accounts.

### Changed
- Settings > Team counts hours only while someone is actually using Wink, not while it sits open.
- Bot names show above bot replies on wide-bubble themes, and your own messages no longer carry a "You" label.
- Smoother Memory panels and a soft brain glow; smoother motion on the newest cards and panels.
- New bots rotate through the Wink colors.
- Phones are listed under This PC in Devices, and folded usage bars are bigger on phones.
- The Model Index uses today's sources.
- Update failures show a plain, quiet message.

### Fixed
- Cleanup no longer keeps a CPU core busy for long after workers finish.
- A signed-out account is marked once and skipped for new work until you sign in again.
- Long-Term Memory shows facts written as plain lines.
- Phone text selection has drag handles and Copy, and the phone worker list scrolls again after reaching the top.
- The model picker no longer shows dark side bands at some window widths.
- Bots no longer point at a question card you closed by typing.
- Replies synced from another PC show the bot's own avatar.
- Codex bots in Ask mode no longer ask before Wink's own tools.
- Stray tags no longer show in bot replies, and quiet background wakes no longer post empty replies.
- Security and reliability fixes from release audits.

## [1.0.245] - 2026-11-09

### Added
- Phone videos get a Wink full screen button.
- Swipe between a bot's Settings and Memory, and edit Memory on your phone.
- The model dial shows the run cost at each effort.

### Changed
- The first paragraph appears as it streams.
- Long Claude chats compact at Claude's own limit.
- Precision gets wide bubbles and the Wink font.
- Usage folds are smoother, and drag handles are easier to grab, with long press on phones.
- Live Verify replays are calmer and show one cursor per checker.
- Activity squares settle with a soft glint.
- The bar repeating a pinned question is gone.

### Fixed
- The phone usage card opens at full height.
- A failed phone send survives a reload.
- Live Verify runs once.
- Connected account emails no longer open a copy on tap.
- Closed workers release their memory.
- Safer, lighter cleanup.
- A save or spawn that fails no longer loses or repeats work.
- Security hardening for paired phones.

## [1.0.244] - 2026-11-08

### Added
- A memory map on each bot's Memory tab.
- Drag to reorder group answers.

### Changed
- Profile and Sync share one photo band in Account.
- Saved keys fold into one row.
- The Activity card opens at once, shows each day on hover or tap, and counts Day Streak, Best Day and Total Replies from your first day.

### Fixed
- Phones no longer show Reconnecting on a normal resume.
- Phone Settings pages stay painted while closing.
- Each worker gets its own temp folder, and its leftovers stop when the pane closes.
- The cleanup sweep no longer freezes the app.

## [1.0.243] - 2026-11-08

### Added
- Live Verify checks sites built by bots and shows results with Rerun and Watch.
- Inkwell, Graphite and Moss dark themes, with all existing themes kept.
- Agentic Mode appears first in Bot Details.

### Changed
- Bots check past builds and decisions before planning.
- The bot guide matches the app.

### Fixed
- Type immediately after picking a model.
- Swipe right to close Bot Details on phones.
- Copy and save images from another PC's chat.
- Reaction chips stay clear of reply text.
- Servo bot bubbles no longer show a side line.
- Finished workers no longer show a false stalled notice.
- Gemini and Grok usage records include cached input.
- Muse refresh gets a fresh reading and says when to sign in again.
- Sync picks up files it previously skipped.

## [1.0.242] - 2026-11-08

### Added
- An activity grid per account in Usage.
- Drag accounts to reorder them in Connections. Usage follows the same order.
- Tap the usage bar to open the small limits card.
- Ctrl+number switches bots, Alt+number opens that worker's terminal, and Ctrl+` opens Main.

### Changed
- Ctrl+plus/minus zooms in smaller steps.
- The quick usage card follows your Usage order.

### Fixed
- Wink no longer lags at startup on PCs with many old worker folders.
- A message you send while a bot is answering another bot gets its own reply.
- Single-account Connections rows show the signed-in email.

## [1.0.241] - 2026-11-07

### Fixed
- Startup lag on PCs with many old worker folders, first pass.

## [1.0.240] - 2026-11-07

### Added
- Watch website done-checks live or replay their desktop and phone checks.
- Pick a worker's account by name without changing Main.

### Changed
- Usage has clearer spacing and bars, a busy refresh indicator, and account-switch feedback.

### Fixed
- Signing out of Grok, Muse, Claude or Codex in Connections works on the first click.
- Usage numbers refresh correctly after switching accounts.
- Clicking empty space in the chat box focuses your draft.
- Memory and Description text stays reachable after fonts load.

## [1.0.239] - 2026-11-06

### Added
- Give a PC its own app name and logo with a brand file in the Wink data folder.

### Fixed
- A failed chat on a signed-out account names the account and offers Sign In Again.
- Sign in directly from a Usage row.
- A refused sign-in explains why.
- Space plays and pauses a chat video after dragging its seek bar.

## [1.0.238] - 2026-11-06

### Added
- Archive a bot from its menu.

### Fixed
- Keep your place when loading earlier messages.
- The Usage account button now says Switch.
- Korean shows 전환 중 while switching accounts.
- A failed worker shows as working again once it moves on.
- Text sent to a remote device's terminal arrives whole.

## [1.0.237] - 2026-11-06

### Added
- Zoom the desktop model chart with the mouse wheel.
- Pin groups to the top of the sidebar.
- Usage page redone: compact rows, slanted bars back above the chat box, drag to reorder, and expand all.
- Claude API errors that end a turn now show in chat.

### Fixed
- Show earlier messages now loads a full screen on each click.
- Fixed several layout snags on the phone.
- Korean words stay whole on phones.
- Worker notes wait while a bot answers a bot, and read "No reply from @bot" when it does not.
- Bot tools are no longer blocked after a Main account switch.
- Added Claude accounts share your user setup, including new skills.
- STALLED notes hold through Claude monitor waits.
- Update launch logs are kept past 1 MB.

## [1.0.236] - 2026-11-05

### Fixed
- Model Index charts in full screen on the phone keep their tabs on top, swipe to the next chart, and zoom with a pinch or a double-tap.
- Settings > Devices no longer flickers its check marks when it opens.
- The @ list and search show each bot's own picture.
- New group lists each AI once, even with several accounts signed in, and signing in from that list uses your Main account.
- A renamed account keeps its name after sign-in refreshes and restarts.

## [1.0.235] - 2026-11-05

### Changed
- Settings > Usage shows each account as its own row with 5h and 7d meters, % left and the reset time. Each AI shows 3 accounts with Show more for the rest, and your Main account always stays in view.
- Usage sections fold and stay folded on this device, numbers older than 5 minutes show how old they are, and the page refreshes on its own without a Refresh All button.
- The usage quick view in chat uses the same rows on desktop and phone, and closes when another window opens over it.
- Connections has a smoother menu on the phone, and an account still signing in shows one menu, clear of Cancel.

### Fixed
- The red sign-in warning clears once sign-in finishes.

## [1.0.234] - 2026-11-05

### Added
- Bots can upload files, like a voice memo for speech-to-text or an image to edit, when they call an outside service with your saved key.
- Bot Details shows a green Saved mark beside Description each time your edit saves.

### Changed
- Bots can go 24 turns with each other for each message you send, up from about 3. When they reach it, the chat says so and how to reset it.
- Grok and Muse keep their sessions ready between turns, so their next reply can start sooner.

### Fixed
- Pictures and videos a bot links in chat now open on your other PCs and your phone, even when saved outside the bot's folder.
- Gemini workers no longer stop at the "trust this folder" question.
- Clicking beside a long Description no longer jumps to the bottom of the text.
- The reply timer keeps counting from your first message when you add more while a bot is replying.
- Restarting Windows is no longer reported as Wink closing unexpectedly.
- Worker panes keep their private message keys off the screen and out of notes.

## [1.0.233] - 2026-11-05

### Changed
- Bots know which account each of their workers runs on, shown as a number (Claude 1, Claude 2) or your nickname.
- After you change an engine's Main account, bots with workers on that engine get one short note naming the workers still on the old account.

### Fixed
- Workers on a newly signed-in Claude account no longer stop at Claude's first-run screens.
- A Claude worker waiting on a long background command no longer gets a stall alert every 30 minutes; the first comes after 2 hours.

## [1.0.231] - 2026-11-05

### Added
- Closing a terminal pane while its worker is running asks first.

### Changed
- Wink shows your chat sooner after it starts.
- The phone opens your chat without waiting on the live connection; a first open says Updating, and Reconnecting shows only after a real drop.
- Bot Details groups its settings in boxes on one edge, with one text size scale and one scroll.
- Folds, panels and menus open and close smoothly with the same timing, and their arrows point where the panel goes.
- Team reports in your chat are titled Bug Report.

### Fixed
- Ctrl+` opens the terminal on Main until you pick a pane.
- Bots answering another bot keep their safe tools, so replies between bots go through.
- The terminal header stays steady, and its buttons share one hover style.
- Error reports no longer count an update install as a crash.

## [1.0.230] - 2026-11-04

### Added
- Usage has an account menu beside each engine icon, so you can jump straight to any account. The bars slide to the one you pick.
- Videos in another PC's window can play full screen.

### Fixed
- The PCs menu no longer shows an off PC as online: each PC says Checking, then Online or Offline within about 2 seconds.
- Opening another PC shows a Connecting screen instead of a black window.
- The Update button shows in the desktop bot list again when an update is ready.
- Pressing Enter in the model picker's List View picks the model and stays in List View.
- Running the tests can no longer touch your real Wink data.

## [1.0.229] - 2026-11-04

### Added
- Workers come back after Wink restarts or updates, on the same conversation.
- Bot Details has a Memory tab, so a bot's memory sits in its own place instead of one long page.
- File links from another PC open in Wink: pictures and videos play inline, web pages open in a Wink window, other files download.
- Usage refreshes old readings on its own when you open it, and shows how old a reading is until the new one lands.

### Changed
- Account screens are cleaner: one icon per account, Add Account and Set as Main on the engine row, and accounts with only a weekly limit line up with the rest.
- Usage shows your Main account in full color and the others faded. On the phone it shows one account at a time, Main first.
- Usage sits right under Connections in Settings.
- Workers use the engine's Main account, even when a bot on another engine starts them. If Main is signed out, they use your default account and say so.
- The terminal has no tab strip: switch panes from the worker list, which now lives in the terminal header.
- Code sign-in reads "Sign in with your browser", with a "Paste the code here" box.
- Terminal themes show each work step on one line, with output folded and a click to see more.
- The name box and Language row in Settings match the other rows' widths.

### Fixed
- Gemini bots no longer drop a reply after a long command, and their messages to other bots go through.
- Opening a memory file keeps its header on screen.
- Rooms set to Lead before an update now answer like new rooms.
- Model Index tabs fit on the phone.
- New Claude workers no longer stop on the Bypass Permissions screen.

## [1.0.228] - 2026-11-04

### Added
- Wink clears worker scratch folders after panes close, removes old unused worktrees, and limits diagnostic log growth.

### Changed
- One privacy switch turns off both crash reports and usage stats.
- Sign Out on your Main account picks another ready account without a trip to Usage.

### Fixed
- The usage bar above the chat follows your Main account.
- Workers keep your default Claude and Codex settings, and Claude no longer stops on setup screens.
- Script panes can start through shell wrappers again.
- Add Account waits for a signed-in account, and engine rows no longer flash Sign In while Wink checks the login.
- Sign-in controls recover after failed or canceled attempts.
- Bots keep their delegation task ids after a fresh session.

## [1.0.227] - 2026-11-03

### Added
- More than one Claude or Codex account: add accounts in Settings > Connections, compare usage, and pick the Main account on the Usage page.
- Model Index fills gaps with older dated scores (hover shows the date); Legal covers more models, and Design now has Score vs Cost.
- Updates show a progress window while Wink restarts.

### Changed
- Simpler first run and rooms: installed engines come first, new rooms default to every bot answering, and @ picks one bot.
- Settings is lighter for new users: one visible privacy switch, smaller rows, and Terminal Colors and Terminal Alerts hidden.
- Chat errors use plain words in calm gray rows with a small warning mark; details fold below.
- The worker chip labels its count on wide headers and shows a bot icon and status dot.

### Fixed
- Sending during a running turn joins it where supported; queued messages wait instead of showing a busy error.
- Pasted blocks and attachments survive message edits; choice-only messages no longer show an empty bubble.
- Korean text for replies, search, connectors and Auto warnings.
- Saved keys survive credential migration, and other-PC windows recover from expired sign-ins and stalled loads.
- Local VM cleanup only stops or removes containers created by Wink.
- Chat sync keeps catching up until ready, and stale approval cards clear in rooms after a restart.
- Claude worker panes keep their busy or idle state without confusing Muse panes, and Grok worker instructions list effort choices.
- Room previews show questions and worker notes correctly, and notification clicks open their target once.
- Access tokens split across streamed output stay masked.
- Engine discovery refreshes after the login shell loads, and project imports create their room.
- Connected Apps keeps its last known connections when refresh fails and offers Retry when none can be checked.
- Send to terminal works when Share Terminal with Chat is off; approval requests block sends and attachments.
- File links with line numbers or query text open the right file.
- Phone bot menus and section pickers stay on screen with the bot list on the right.
- Room chats show saved-summary dividers in terminal skins, and Space in call controls no longer interrupts speech.
- Team Today shows unavailable totals as unknown and refreshes at midnight in Korea.

## [1.0.226] - 2026-11-03

### Added
- Settings > Devices: guided Tailscale setup for phones and PCs, with store QR codes, Sign In, and Connect a Device in the Your PCs menu.
- Servo Gray theme. Themes shows 8 featured skins up front, with the rest under More Themes.
- An infinity mark for Agentic Mode.
- Summaries for Grok and Muse bots.
- First run offers a GitHub star and asks before sending anonymous usage stats.
- New team bug reports wake the lead bot right away.

### Changed
- Pewter, Blueprint Gray and Charcoal use a softer, lighter font and selection.
- Messages start faster: turn snapshots, the built-in browser, the computer panel and other hidden screens are gone (about 20,000 lines).
- Bots reply in the language you write in.

### Fixed
- Bot-to-bot replies are never lost, survive a restart, and wake an idle bot that handed off the job.
- Today counts are right across PCs and after midnight.
- The phone usage meter is back.
- Worker panes send notes again after a worker resumes past its report.
- First run no longer says "You're all set" before an engine is ready; narrow windows show the phone QR code; Devices checks Tailscale far less often and still finds new devices.
- A Codex steer note shows only after an answer is on screen.

## [1.0.225] - 2026-11-02

### Added
- Memory view in Bot Details: what the bot learned from your chats and its current task come first, with the raw memory file folded below.
- A "Sign in" card above the message box when a bot's engine is signed out, shown before you type.

### Changed
- The model chip has a light bevel.
- New groups are one short card, with the reply rule spelled out.
- Find leaves the chat header (Ctrl+F still opens it), and Start Fresh moves under Advanced.
- Removed Team Map and section notes.

### Fixed
- The model dial selects on the first tap after a swipe, and Max gives a double buzz.
- A signed-out Claude bot says so instead of showing nothing.
- Teammate bug reports reach the owner's lead bot when it sits in a named section.
- A Codex usage limit sends one note, even with a background terminal open.

## [1.0.224] - 2026-11-02

### Fixed
- Codex keeps its short reply to a message you send mid-answer, so both the earlier task and the new one get answered.

## [1.0.223] - 2026-11-02

### Changed
- The model dial stays in its desktop layout down to 800 px wide, keeps text readable, and fits short windows.
- The model dial turns one model per swipe, drag or wheel flick, at any speed.
- Chats open about a second faster on a cold start.
- Bots keep track of unfinished work across chat summaries and before calling a task done.

### Fixed
- The model dial title no longer hides under the window caption.
- Sending a message clears a stuck "Paused" Agentic Mode.

## [1.0.222] - 2026-11-01

### Added
- Full-screen image viewer.
- Swipe back through phone Settings.
- Phone settings show which phones are connected.
- A "catching up" line above the composer while sync catches up.

### Changed
- Cleaner chat and menus: shorter bot menu, no pin button under messages, no pencil beside the bot name.
- Pinned bots sit above a foldable Others section.
- Worker icons are back in the chat header.
- The phone app opens from a saved shell when the connection is slow.
- Claude usage stays quiet when rate limited.

### Fixed
- Servo's composer strip lines up with the frame, and the model picker keeps its own colors in Servo.
- The relay setup form scrolls fully into view.
- The phone terminal status line fits.
- Reachable PCs stay online while sync catches up.

## [1.0.221] - 2026-11-01

### Changed
- Team bug reports send only on one fixed call phrase.
- The model dial confirms your pick with a press, a ring and a short buzz on phones.

### Fixed
- Codex no longer repeats its answer when you add an instruction mid-answer.

## [1.0.220] - 2026-11-01

### Added
- Team members can send a Wink bug report from chat; the bot gathers the chat and screenshots.
- The model dial is on for team members.

### Changed
- Codex chats answer once: "working on it" lines hide when the answer lands.
- Codex gets Wink's instructions once instead of with every message.
- Long Codex chats get summaries, like Claude chats.
- Chats open faster on the PC again.

### Fixed
- Interrupted syncs between PCs keep their chat branches separate.

## [1.0.219] - 2026-11-01

### Added
- Servo, a monochrome theme.
- Stuck workers on a teammate's PC are reported to the team owner automatically.

### Changed
- The phone chat opens faster.

## [1.0.218] - 2026-10-31

### Fixed
- An idle worker gets nudged again at 30 and 60 minutes instead of only once.
- A bot that gets asked a question in a delegated reply is woken to answer it.
- Workers delete their own scratch folders when they finish.
- "Worker finished" notes come only from commands a bot started.

## [1.0.217] - 2026-10-31

### Added
- Unread chats show a count on the bot's avatar. Mark as Unread shows 1.

## [1.0.216] - 2026-10-30

### Added
- Swipe down to close sheets on the phone.
- The bot's subtitle shows "3 workers" while its workers run, and the model again when they finish.
- Settings > Phone pairs a phone with a QR code.
- One-button engine setup that notices when the install finishes.
- Phone Settings is a labeled list.

### Changed
- Wink opens in Korean on Korean Windows unless you picked a language.
- Agentic mode keeps working until an engine is fully out of its limit.
- "Engine" is used everywhere for Claude, Codex, Grok, Gemini and Muse.
- First run is simpler: clearer New Bot path, a suggested bot name, and Usage lists only installed engines.

## [1.0.215] - 2026-10-30

### Fixed
- Settings > Usage shows each Codex limit once.
- Claude and Grok limits refresh again in Settings > Usage.
- The usage refresh error reads as two sentences, in Korean on a Korean screen.
- Long chats keep the names, codes and numbers you gave the bot after a summary.
- The remove X on an attached file shows in full.

## [1.0.214] - 2026-10-29

### Added
- A chat that hits a Claude or Codex usage limit resumes on its own when the limit resets; sending any message cancels it.
- 13 more avatar choices: 8 job symbols and 5 engine colors.
- Optional error reports, off until you turn them on.

### Changed
- A usage limit shows "Usage limit reached" with its reset time.
- Each bot shows the avatar color you picked everywhere, and a calm gray icon is one of the choices.
- Confirmations like delete open inside Wink instead of a Windows dialog.
- Wink shows no Windows pop-ups while it is the window in front.

### Fixed
- Keys saved from your phone or another PC are stored on the bot's own PC.
- Codex "model at capacity" stalls continue on their own and never type over a message you are writing.
- While Codex thinks silently, the chat shows Thinking instead of the no-reply hint.

## [1.0.213] - 2026-10-28

### Changed
- Bot lists show Wink icons in a calm style; the open chat's header keeps the icon in full color. Uploaded photos and older icons look the same.
- The avatar picker offers only the Wink icons, plus your own image.
- Default-font themes use Geist for English text; Korean text keeps its current fonts.

## [1.0.212] - 2026-10-27

### Added
- Install in Settings > Connections and onboarding runs the engine's install in a terminal with one tap, and installs Node first when the engine needs it.

### Changed
- GPT-6.1 Terra replaces GPT-5.6 Terra in the Codex picker, and saved picks move over.
- Bots know their plain text shows in chat, so fewer notes to self reach the chat.

### Fixed
- The no-reply hint waits for real engine silence: while Claude thinks, the chat shows Thinking instead of the hint.
- On phones, Back closes Select text, and holding a word shows the phone's own drag handles.
- Back closes pop-ups in the order they opened.

## [1.0.211] - 2026-10-27

### Changed
- Terminal skins leave a blank row before a reply that follows tool rows, so replies are easier to spot.

### Fixed
- Phone Back closes the worker list, and other open pop-ups, before it leaves the chat.
- Opening an offline PC from the device list shows the unreachable page instead of hanging, and PCs no longer stay Offline when Tailscale starts after Wink.
- Phones no longer get a 502 error on a connection that sat idle for 90 seconds.
- Install in Settings > Connections opens the install terminal with the engine's command, as onboarding does, instead of the engine's website.
- Pasting right after a screenshot attaches the image instead of an empty file, and a paste that still fails says so.
- File links to Windows paths with a backslash before a dot or other punctuation, like `\.orbit`, open on desktop and phone.
- Switching models from the no-reply hint no longer reruns the last message while a follow-up is still posting.
- While Codex reconnects, a worker note or a new message no longer drops the chat out of Reconnecting.
- While a worker waits on a limit or stall, phones stop downloading its whole terminal screen every 15 seconds.
- The Thinking shimmer hides while Wink is unfocused or hidden, instead of freezing mid-word.
- On the usage page, an engine's name opens the same account card as its icon.

## [1.0.210] - 2026-10-26

### Fixed
- Workers start again on PCs with little free memory, like 8 GB laptops: the 2 GB reserve from 1.0.209 is gone, so a terminal opens whenever free memory covers its engine, as in 1.0.208.

## [1.0.209] - 2026-10-26

### Added
- Worker launches show the engine's 5-hour and weekly usage left, and a launch on a nearly empty window is held once.
- Bots see the names of your saved API keys, never the keys, so they use them instead of asking for a new one.

### Changed
- The fixed 32-terminal limit is gone: bot terminals open while the PC keeps 2 GB free, and a refusal names the bots holding terminals.
- After Wink refreshes a bot's session, the bot skips rereading big files unless the task needs them.

### Fixed
- A worker row goes back to Working once its terminal moves again, and waits on a background agent or a usage-limit pause no longer send stall notes.
- A worker's row sits at its newest message on every device, and loading older messages never moves it.
- On phones, the scrollbar no longer covers worker status words.
- A silent tool no longer holds a bot's chat for 30 minutes; bots give up after 5.
- A dropped Codex connection shows a quiet "Reconnecting" line instead of a red error per retry.

## [1.0.208] - 2026-10-26

### Added
- A message sent to a chat that is still syncing from another PC waits for it, up to 10 seconds ("Sends after sync"), so the bot replies with the whole chat in view.

### Changed
- After a restart, the chat you had open syncs first.

### Fixed
- A chat that split between two PCs shows its notice.

## [1.0.207] - 2026-10-25

### Added
- When a model hasn't replied for 2 minutes, Switch on its hint reruns your last message on the model you pick.

## [1.0.206] - 2026-10-25

### Added
- Bots can open a short guide to Wink when a task is about Wink itself.

### Changed
- Bots use an engine you're signed in to before asking for an API key.

### Fixed
- A bot no longer stays busy after two failed starts in a row, such as a moved project folder or a missing CLI.
- A group keeps answering after a failed start.

## [1.0.205] - 2026-10-25

### Changed
- After your PC starts or wakes, chats sync before pictures.

### Fixed
- A message sent while your PC was still catching up joins the chat instead of being hidden, and the bot is told what it missed.

## [1.0.204] - 2026-10-24

### Added
- The timeline marks messages that carry an image or a file.

## [1.0.203] - 2026-10-24

### Added
- When an engine hasn't replied for 2 minutes, the waiting line names it and counts the minutes.
- Changing a Claude bot's effort mid-turn applies at its next step, in the same session.
- When a bot's project folder is missing, Choose folder picks a new one in place of Retry.

### Changed
- The chat header drops its busy spinner, and step spinners hide while Wink is out of focus.

### Removed
- Untested engine drivers. Wink runs Claude Code, Codex, Gemini, Grok and Muse.

### Fixed
- Chats synced from your other PCs show new messages within seconds instead of up to 30 s.
- New Claude Code workers no longer get stuck on the folder trust prompt.

## [1.0.202] - 2026-10-24

### Added
- Alt+W opens and closes the worker list.

### Fixed
- A Claude worker's save line now submits near its context limit, with no false context note.

## [1.0.201] - 2026-10-23

### Fixed
- Pinning or unpinning a message on one PC now shows on your other PCs.

## [1.0.200] - 2026-10-23

### Changed
- Worker cards ask for the smallest diff in the repo's own voice, with new logic kept out of large files.

### Fixed
- Opening Wink on your phone renews its remote login, so uploads no longer fail as unauthorized after 30 days.
- A Windows update cut off by a restart finishes at the next sign-in instead of leaving Wink uninstalled.
- No false context note while a Claude worker compacts or its save line waits in the input.

## [1.0.199] - 2026-10-23

### Changed
- The terminal header no longer has a Restart button; restart from the footer when the shell exits, or from the project-changed banner.

### Fixed
- Wrapped keyboard shortcut keys stay right-aligned on narrow screens.
- A bot channel only gets the reply meant for that bot, not a status update for you.
- Gemini Argon and Flash workers show the Gemini icon.
- Deleting a bot removes the event logs of all its tasks.
- Moving a pinned bot down lands it one row down, not two.
- On phone, the first quick tap on a thread's turn rail opens it.
- Adding a bot while creating a group keeps the current chat in view.
- Escape closes step 2 of the group wizard without a click first.
- The webhook "..." menu closes after Edit settings, and editing a webhook whose bot was deleted picks a live bot.

## [1.0.198] - 2026-10-22

### Added
- The working indicator shows elapsed time for the whole turn, like "(1m 19s)".

### Changed
- One Stop ends the turn and puts any queued messages back in the message box, on every device.
- While Wink isn't focused, the working ring hides and the timer keeps ticking, which saves CPU.
- Bots save a lesson from each correction without being asked.

### Fixed
- "Continue" after a stopped turn picks up the request that never finished, not an older task.
- A busy Gemini turn retries even after it already wrote a progress note.
- Tooltips on the bot list header no longer hide under the Windows title bar.

## [1.0.197] - 2026-10-21

### Changed
- Settings > Connections shows one Sign In or Sign Out per engine, with no path settings.

### Fixed
- Muse tool steps show in chat while a turn runs, when Show tool calls is on.
- Grok sessions restart only when they're actually large, not after a fixed number of tool steps, so long Grok chats stop repeating themselves.

## [1.0.196] - 2026-10-21

### Added
- One-click sign-in for Claude, Codex, Grok and Muse in Settings > Connections. Gemini opens a terminal and detects sign-in.
- Hovering an engine in Settings shows the account it's signed in with.
- Use Google Photo in Account settings switches back to your Google picture.

### Changed
- Bots split several tasks at once into parallel visible workers.
- A worker's notes go to the bot that started it.

### Fixed
- Workers no longer stop at Claude, Codex or Grok folder trust questions.
- Worker icons show for model names written without a space, like "Opus5.5".
- Phone Link shows the link to turn on Tailscale Serve and connects once it's on, with no restart.
- Gemini retries by itself when its servers are busy, and long Gemini turns run up to 60 minutes.

## [1.0.195] - 2026-10-21

### Added
- The model picker shows the list price per 1M input and output tokens for current models.
- Change Photo and Remove Photo in Edit Profile. A new install fills your name and photo from Google sign-in, and a removed photo stays removed.
- Agentic Mode can wait for a set start time before it runs the next step.

### Changed
- Keep going is now Agentic Mode. Turning it on approves the whole task, including steps a bot adds or rewords later.
- Labels use Title Case.
- Rules your Chief of Staff bot passes on count as your own for other bots.
- Bots react to messages a little more often.
- Workers run at high effort by default, and at max only in max mode.

### Fixed
- A worker pane that exits early now tells its bot, and a pane whose shell fails to load on Windows retries once.
- Fewer repeated context notes, and no early stall notes for workers still waiting to start.
- Worker effort shows for labels with a trailing note, like "high API".

## [1.0.194] - 2026-10-20

### Added
- Keep going: a per-bot switch that starts the next approved plan step every 30 minutes while the bot is idle. A small mark on the avatar and chat header shows when it is on, and telling a bot "keep going" turns it on.
- A bot gets a short note to move details into side files when its memory nears the size limit.

### Changed
- Workers get their context note at about 80% of the window, and Wink types the save-progress line into the worker itself.
- Messages from other bots show on the left under a "Message from" label.
- Shorter text in bot settings.

### Fixed
- Claude Code menus in worker panes redrawing in the wrong place.
- Worker panes dropping the user's own status line on some PCs.

## [1.0.193] - 2026-10-20

### Added
- Chat box ring: a Theme colors choice next to Rainbow that shimmers in the current theme's own colors.
- Model index: Design and Security tabs, and Coding now ranks on Terminal-Bench and FrontierCode with the newest models.
- A dev update channel for testing new builds on one PC, with a one-click way back to stable from the taskbar menu.

### Changed
- Auto mode now covers routines and other turns nobody started, so they never stall on a permission card. Desktop control in those turns is skipped instead of asked.
- Settings > Shortcuts shows one row: Queue message, Ctrl+Enter or hold Send on a phone.

## [1.0.192] - 2026-10-20

### Added
- Model index: Gemini 4 Argon on the Intelligence, Agentic and General charts.
- A bot gets one note when a worker it launched passes 200k context, and its pane list shows each worker's context size.

### Changed
- The chat box is ready about 0.3 s sooner after launch.
- Worker panes run at below-normal CPU priority, so Wink stays quick while workers are busy.
- Spinners and the rainbow chat box pause while Wink is in the background. The needs-you pulse keeps running.
- A new pane needs only the memory its engine uses (600 MB for Claude, 150 MB for Codex or Muse), not 2 GB free.
- Claude workers summarize at about 300k context instead of 500k.

### Fixed
- The Legal chart in the model index not drawing.

## [1.0.191] - 2026-10-19

### Changed
- Most replies no longer wait for a chat summary to finish. The summary lands on the next turn.
- Bots skip the closing recap after tool work.

### Fixed
- Send now showing while a turn was still getting ready, when it could not act.
- Gemini replies showing a timeout error that was already retried.

## [1.0.190] - 2026-10-18

### Added
- Right-click a queued message to send it now or cancel it. On a phone, hold it. Groups offer Cancel.
- Right-click a chat image, or the full-size view, to copy or save it.
- Wink-style tooltips replace the old Windows ones across the app.
- Settings > Shortcuts lists the chat keys: Enter, Ctrl+Enter and hold Send.

### Changed
- Settings > General is down to Language, Bot list side, Reply style and Updates. The rest is under Advanced.
- Desktop pop-ups pause while the PC is idle for 5 minutes or locked. Phone alerts are unchanged.
- Reactions are down to 14, with 😮 in the right-click row.
- A bot's row lights up only when it posts something you can see.
- Empty Quorum days show a thin baseline.

### Fixed
- The phone header hiding the model name.
- Worker names cut short in the workers menu.
- The Quorum row loading late and jumping on hover.
- A waiting marker stuck in a reply's buttons.
- Right-clicking a file link opening two menus.
- False "stuck" alerts on quiet workers, and repeated usage-limit notes.
- Tooltips on long pasted text running off the screen.

## [1.0.189] - 2026-10-18

### Added
- Right-click a file link to show it in its folder, save a copy or copy its path.
- Worker rows show effort next to the model, like `Muse 1.3 · Max`.

### Changed
- In long chats, the timeline rail is the scrollbar.
- The timeline card opens when the mouse rests on the rail, not in passing.
- Several memory saves in a row fold into one "Memory updated · N notes" row.
- A follow-up sent while a Claude reply is still thinking joins it, so you get one answer.
- Replies to worker notes no longer send a finished alert.
- 👌 replaces 🫡 in reactions, since Windows 10 draws 🫡 as a box.

### Fixed
- A reply's last characters showing up later as a stray bubble.
- Gemini replies repeating a rate-limit error that was already retried.
- Blank Gemini and Qwen icons in narrow windows and on phones.
- Long-chat summaries failing instead of trimming to fit.
- A teammate's answer lost when your message joined its turn.
- A teammate's "Reply to @X" label dropped when another message landed first.
- A stalled Claude restart delivering its reply on the next turn.
- Over-limit task records rejected, or clipped inside a file path.
- Timeline, swipe and question card polish.

[1.0.251]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.251
[1.0.250]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.250
[1.0.249]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.249
[1.0.248]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.248
[1.0.247]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.247
[1.0.246]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.246
[1.0.245]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.245
[1.0.244]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.244
[1.0.243]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.243
[1.0.242]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.242
[1.0.241]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.241
[1.0.240]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.240
[1.0.239]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.239
[1.0.238]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.238
[1.0.237]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.237
[1.0.236]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.236
[1.0.235]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.235
[1.0.234]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.234
[1.0.233]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.233
[1.0.231]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.231
[1.0.230]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.230
[1.0.229]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.229
[1.0.228]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.228
[1.0.227]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.227
[1.0.226]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.226
[1.0.225]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.225
[1.0.224]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.224
[1.0.223]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.223
[1.0.222]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.222
[1.0.221]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.221
[1.0.220]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.220
[1.0.219]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.219
[1.0.218]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.218
[1.0.217]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.217
[1.0.216]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.216
[1.0.215]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.215
[1.0.214]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.214
[1.0.213]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.213
[1.0.212]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.212
[1.0.211]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.211
[1.0.210]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.210
[1.0.209]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.209
[1.0.208]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.208
[1.0.207]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.207
[1.0.206]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.206
[1.0.205]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.205
[1.0.204]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.204
[1.0.203]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.203
[1.0.202]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.202
[1.0.201]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.201
[1.0.200]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.200
[1.0.199]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.199
[1.0.198]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.198
[1.0.197]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.197
[1.0.196]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.196
[1.0.195]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.195
[1.0.194]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.194
[1.0.193]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.193
[1.0.192]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.192
[1.0.191]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.191
[1.0.190]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.190
[1.0.189]: https://github.com/aiedwardyi/orbit-releases/releases/tag/v1.0.189
