# UI kit

Every screen builds from these parts. A new surface extends the nearest one instead of copying its classes. `pnpm check:ui-kit` (first step of `pnpm lint`, and in CI) fails on a hand-rolled copy and names the part to use. Copies that predate it are counted per file in `scripts/ui-kit.json`; counts only go down, so after removing one run `node scripts/check-ui-kit.mjs --lower`.

## Text sizes

| Size | When |
|---|---|
| 14px, 13px | A name: 14px in the bot list and a settings row, 13px in a denser list. A button is 13px. |
| 12.5px | A status ("Working since 14:54"), a segmented choice. |
| 12px | The second line under a name, a hint, a time. |
| 10.5px, 10px | A chip. |
| 15px | A pane's title, the words of a chat. |
| 16px to 28px | A page's title, one big number. |

The app has 10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 15, 16, 17, 18, 20, 22, 24 and 28px. Take the size of the nearest list, never of a drawing: one made large to be read is not at the app's scale. A pane that gets narrower wraps, moves or hides words, and keeps their size, so Ctrl + and Ctrl - scale every list alike.

Lint `text`: another size, `em`, `rem` or `%`, a container or window unit, `clamp()`, `max()` or `calc()`, `zoom`, or a size set inside `@container`. An older one stays in `scripts/ui-kit.json` with its reason (`why`).

## Motion

| Part | File | When |
|---|---|---|
| `--motion-fast` 110ms, `--motion-moderate` 150ms, `--motion-large` 240ms; `--ease-standard`, `--ease-exit` | src/motion.css | Every CSS duration and curve. Reduced motion zeroes them here. |
| `MOTION_FAST_MS`, `MOTION_MODERATE_MS`, `MOTION_LARGE_MS`, `EASE_STANDARD`, `EASE_EXIT` | src/lib/motion.ts | The same values for `element.animate()` and inline styles. |
| `SWIPE_MOTION_MS`, `SWIPE_SPRING` | src/lib/phone-swipe.ts | Settling after a swipe or drag. |
| `animate-pop-in`, `animate-fade-in`, `animate-tip-in` | src/motion.css | A floating card, a fade, a tooltip. |

Lint `motion`: a raw time or curve in CSS, a class (`duration-200`, `ease-out`, `animate-[...]`), an inline style or `animate()` options. Plain `linear` (timers), endless loops and the reduced-motion `.01ms` pass.

## Back

| Part | File | When |
|---|---|---|
| `<BackButton label ariaLabel onClick>` | src/components/BackButton.tsx | "‹ Name" at the top left of a pushed page; the label names the page it goes back to. |

Lint `back`: a button with a left chevron or arrow (icon or ‹ text) that is not a prev/next pager.

## Pages and panels

| Part | File | When |
|---|---|---|
| `data-side-panel` with `max-md:animate-panel-in md:animate-panel-slide md:*:animate-fade-in`; `usePresence` and `data-closing` to close | src/motion.css, src/lib/use-presence.ts | Page push and pop: side panels and a page opened over a list (SettingsPanel, InspectorPanel, Forum post). |
| `useSettingsSwipe` | src/lib/use-settings-swipe.ts | Swipe back from a pushed page on a phone. |
| `animate-fade-in` backdrop, `animate-pop-in` card, `usePresence` to close | src/lib/use-presence.ts | Sheets and floating cards (CreateBotSheet). |
| `PHONE_SHEET_MAX` | src/lib/phone-swipe.ts | Width cap of a phone-layout sheet or card, centered, so a desktop window under the phone breakpoint does not stretch it. |
| `<TabScroll tab>` | src/components/TabScroll.tsx | The scroll box under a row of tabs: each tab opens at the top. |
| `Fold` | src/components/Fold.tsx | Expand and collapse in place. |
| `<DockCard open id>`, `useDockFold` | src/components/DockCard.tsx | A card docked above the message box (question, approval, task recovery, sign-in). On a phone it opens and closes like the call settings sheet; one with a fold state calls `useDockFold` with its shape (row, card, tall): a swipe up opens the row and then makes the card tall, a swipe down folds either to the row in one go, riding the finger over the message box. |

Lint `tabs`: one `overflow-y-auto` box that shows several tabs by turns without `TabScroll`.

## Dialogs

| Part | File | When |
|---|---|---|
| `ConfirmDialog` | src/components/ConfirmDialog.tsx | Every confirm or destructive step: backdrop and Escape cancel, focus starts on Cancel. |

## Lower left cards

| Part | File | When |
|---|---|---|
| `UpdateCard` | src/components/UpdateCard.tsx | Every notice card in the lower left corner. `close` is what its X does; sliding the card away does the same. |

## Menus

| Part | File | When |
|---|---|---|
| `MENU_CLASS`, `menuKeyDown`, `holdToOpen` | src/components/MessageMenu.tsx | Every popup, dropdown and right-click menu: one menu look and keyboard (#1451). |
| `MENU_ITEM_HOVER` | src/lib/menu-style.ts | Each row in a menu. |
| `MediaMenu`, `FileMenu` | src/components/MediaMenu.tsx | The menu on a file or picture. |
| `useListMenuDismiss` | src/lib/use-hold-menu.ts | Closing a list's menu on scroll or an outside tap. |

Lint `menu`: `role="menu"`, a positioned `role="listbox"` or the menu look (`bg-card rounded-xl shadow-2xl shadow-black/60`) without `MENU_CLASS`; a `menuitem` without `MENU_ITEM_HOVER`.

## Buttons

| Part | File | When |
|---|---|---|
| `PRIMARY_BUTTON` | src/lib/button-style.ts | The filled accent action (Save, Send, Connect); add size and shape around it. |
| `CARD_BUTTON` | src/lib/button-style.ts | The corner of every text button on a card, notice, pop-up or call: the theme's own, never more than 8px (6px in the default look). Add fill, border and size around it. |
| `ROW_BUTTON` | src/components/SettingsPrimitives.tsx | A small bordered action inside a settings or details row. |
| `useCopyText()` | src/lib/clipboard.ts | Every Copy: true once the clipboard took the text, so a check mark waits for it; when it was refused the person is told. |

Lint `button`: a button with `bg-accent` and `text-accent-ink` but not `PRIMARY_BUTTON`.

Lint `clipboard`: `navigator.clipboard.write` or `writeText` outside `useCopyText`.

Lint `pill`: a full-round text button or link, except on the pages whose filters, tabs and chips keep it (`pillPages` in the lint). Icon-only buttons and counts stay round.

## Hover and press

- Menu rows `MENU_ITEM_HOVER`; list rows `hover:bg-raised/50`; primary `hover:brightness-110`; danger `hover:bg-danger/10`.
- Icon buttons `text-ink-secondary hover:text-ink`, with `hover:bg-raised` on a panel and `hover:bg-control` on a card.
- Press and fade come from one base rule in `src/motion.css`: every button dips to `scale: 0.97` while pressed, and every hover fades on `--motion-fast` with `--ease-standard`. Reduced motion makes both instant.
- Don't give a button its own `transition-*` or `active:` class, and make anything clickable a `<button>`; `pnpm check:ui-kit` fails both.

Lint `row`: a full-width, left-aligned row (`w-full text-left`) with a `hover:bg-raised/*` other than `/50`.

## Tooltips

| Part | File | When |
|---|---|---|
| `title` attribute | src/lib/tooltips.ts (`mountGlobalTooltips`) | Every hover hint; the global tip draws it. `PLAIN_TOOLTIP_CLASS` only for a tip it cannot show. |

## Focus ring

| Part | File | When |
|---|---|---|
| Shared keyboard outline | src/lib/focus-ring.ts, src/focus-ring.css | Every control. Tab and arrow navigation show it as focus moves. Escape restores the opener's input method. |

Lint `focus` catches rings drawn on pointer focus. Keep the shared outline. Use `focus-visible:` for keyboard styles and `has-focus-visible:` on a wrapper.

## List rows

| Part | File | When |
|---|---|---|
| `sidebarConversationRowTone` | src/lib/sidebar-row.ts | A row in a list of chats or people. |
| `DETAILS_BOX`, `DETAILS_ROW` | src/components/BotDetailsRows.tsx | Grouped rows in a details or settings panel. |

## Chips

| Part | File | When |
|---|---|---|
| `ChatOptionChips` | src/components/ChatOptionChips.tsx | Reply choices under a message. |
| `ReactionChips` | src/components/Reactions.tsx | Reactions on a message. |
| `RoomToolChip` | src/components/GroupView.tsx | A tool in a room header. |
| `WorkerChip` | src/components/WorkerRows.tsx | A worker's status. |
| `DEMO_CHIP` | src/lib/chip-style.ts | The label on an example that shows until the user's own content replaces it (Timeline). |
| `SOFT_CHIP` | src/lib/chip-style.ts | One quiet word that is true of a row (a shared bot in Members). |
| `RECOMMENDED_CHIP` | src/components/PendingQuestion.tsx | The bot's own pick on a question: the theme's green on `bg-card` with a thin green edge. Green on its own tint falls under 4.5:1. |

A new chip starts from the nearest one by job.

## Question card

- Over the message box, top to bottom: the tray of notices, the question card last in it, then the usage bar, right over the box in every state. What you send stands inside the box: the reply quote, pictures, files and pasted text in a row over the text.
- Its arrows, count and name share the heading line, folded and open; the question and its choices use the card's whole width.
- `FRAME`, `FILL`, `QUOTE_LABEL` and the buttons take every color from the theme's tokens. Accent as words is `text-accent-text`, never `text-accent`, which some themes leave under 4.5:1.
- `scripts/question-card.browser.test.mjs` lays it out on a phone and reads it in every theme; run it with `PLAYWRIGHT` set to a Playwright module.

## Settings row

Label left, control right, one row height.

| Part | File | When |
|---|---|---|
| `SwitchRow` (`DetailsSwitch` alone) | src/components/BotDetailsRows.tsx | On or off. |
| `SegmentedRow` (`Segmented` alone) | src/components/Segmented.tsx | 2 or 3 choices. |
| `AccountPicker` with `field` | src/components/UsageAccounts.tsx | A longer list. It stays open while the page scrolls, as long as its field shows. In a form or a panel's own row `field="combobox"`: the list hangs from the field and works and reads as the browser's own does. With `read` it takes typed text too, as the alarm time on desktop. Text it can't read stays and stops the form. On touch the alarm uses `AlarmTimePicker`. |

Lint `switch`: `role="switch"` outside BotDetailsRows.tsx. Lint `segmented`: a radiogroup or tablist drawn as a pill track (`bg-inset` or `bg-raised`, `p-1` or `p-[3px]`, rounded) outside Segmented.tsx. Lint `select`: a `<select>`; its list is the browser's own and takes none of our look.
