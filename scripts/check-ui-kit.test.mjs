import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkUiKit, uiKitHits } from "./check-ui-kit.mjs";

const tsx = "src/components/Fixture.tsx";
const css = "src/components/Fixture.css";
const back = 'import { ChevronLeft } from "lucide-react"; export const A = ({ back }) => <button onClick={back}><ChevronLeft />Settings</button>;';

describe("ui kit gate", () => {
  it("names the press identity a moving list needs", () => {
    const row = 'items.map(item => <button key={item.id} onClick={() => pick(item.id)}>{item.name}</button>)';
    expect(checkUiKit([tsx], () => row, {}).join(" ")).toContain("data-list-press");
    expect(uiKitHits(tsx, row.replace("key=", "data-list-press={item.id} key="))).toEqual([]);
  });

  it.each([
    ["text", ".tab > ul { font-size: clamp(14px, 3.3cqw, 18px); }", css],
    ["text", ".name { font: 600 4vw/1.2 var(--font); }", css],
    ["text", ".name { font-size: 1.1em; }", css],
    ["text", ".name { font-size: 19px !important; }", css],
    ["text", ".card { --name: max(12px, .82em); } .name { font-size: var(--name); }", css],
    ["text", ".name { font-size: var(--set-in-code); }", css],
    ["text", ".face { zoom: 1.55; }", css],
    ["text", "@container members (max-width: 490px) { .name { font-size: 13px; } }", css],
    ["text", `export const A = () => <b className="${"text"}-[19px]">Mira</b>;`, tsx],
    ["text", `export const A = () => <b className="md:${"text"}-[length:clamp(14px,3cqw,18px)]">Mira</b>;`, tsx],
    ["text", `export const A = () => <b className="@[30rem]/card:${"text"}-[13px]">Mira</b>;`, tsx],
    ["text", `export const A = () => <b className="${"text"}-3xl/9">Mira</b>;`, tsx],
    ["text", "export const A = ({ width }) => <b style={{ fontSize: width / 20 }}>Mira</b>;", tsx],
    ["text", "export const A = () => <svg><text fontSize={7}>Mira</text></svg>;", tsx],
    ["text", "const look = { zoom: 1.2 }; export const A = () => <b style={look}>Mira</b>;", tsx],
    ["text", 'el.style.fontSize = "3vw";', tsx],
    ["focus", ".row:focus { outline: 2px solid blue; }", css],
    ["focus", ".row:focus { OUTLINE: 2px solid red; }", css],
    ["focus", ".row:focus-within { outline: 0.125rem solid red; }", css],
    ["focus", ".row:focus-within { @apply ring-2; }", css],
    ["focus", ".row:focus-visible { & > span { outline: 2px solid red; } }", css],
    ["focus", ".row:focus-visible { &::before { color: red; } box-shadow: 0 0 0 2px red; }", css],
    ["focus", ".card { outline: 2px solid transparent; } .card:focus-within { outline-color: red; }", css],
    ["focus", "#row:focus-visible { outline: 2px solid red !important; }", css],
    ["focus", ".card { outline: var(--edge, none); } .card:has(:focus-visible) { --edge: 2px solid red; }", css],
    ["focus", ".card:focus-within { --edge: 2px solid red; } .card { --line: var(--edge); outline: var(--line); }", css],
    ["focus", ".card:has(:focus-visible) { outline: 2px solid red; }", css],
    ["focus", ".tile:focus-within { box-shadow: 0 0 0 2px blue; }", css],
    ["focus", ".tile:focus-visible::after { box-shadow: 0 0 0 2px blue; }", css],
    ["focus", 'const ring = "focus:ring-2 focus:ring-accent";', tsx],
    ["focus", 'const ring = "md:focus-within:outline-2";', tsx],
    ["focus", 'const ring = "focus:inset-ring-2";', tsx],
    ["focus", 'const ring = "focus:[box-shadow:0_0_0_2px_red]";', tsx],
    ["focus", 'const ring = "[&:focus-visible]:ring-2";', tsx],
    ["motion", ".card { transition: opacity 150ms ease-out; }", css],
    ["motion", ".card { animation: pop 0.2s cubic-bezier(0.2, 0, 0, 1) both; }", css],
    ["motion", 'export const A = () => <div className="transition-opacity duration-200 ease-out" />;', tsx],
    ["motion", 'export const A = () => <div className="animate-[fade-in_180ms_ease-out]" />;', tsx],
    ["motion", 'export const A = () => <div style={{ transition: "transform 240ms ease" }} />;', tsx],
    ["motion", 'el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: "ease-out" });', tsx],
    ["back", back, tsx],
    ["back", "export const A = ({ back }) => <button onClick={back}>‹ Forum</button>;", tsx],
    ["menu", 'export const A = () => <div role="menu" className="fixed z-40 rounded-lg bg-panel py-1 shadow-lg" />;', tsx],
    ["menu", 'export const A = () => <div className="animate-pop-in fixed z-40 rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60" />;', tsx],
    ["menu", 'export const A = () => <button role="menuitem" className="flex w-full px-3 py-2 hover:bg-raised">Copy</button>;', tsx],
    ["button", 'export const A = () => <button className="rounded-lg bg-accent px-3 py-2 text-accent-ink hover:brightness-110">Save</button>;', tsx],
    ["pill", 'export const A = () => <button className="rounded-full border px-3 py-1 text-[13px]">Allow</button>;', tsx],
    ["pill", 'const CHIP = "rounded-full border"; export const A = () => <button className={cn(CHIP, "px-2.5 py-0.5")}>Yes</button>;', tsx],
    ["pill", 'export const A = ({ url }) => <a href={url} target="_blank" rel="noreferrer" className="flex rounded-full pl-2.5 pr-3">Open</a>;', tsx],
    ["pill", 'export const NOTICE_BUTTON = "flex rounded-full border px-2.5 py-1";', tsx],
    ["pill", 'export const CARD_BUTTON = "rounded-full";', "src/lib/button-style.ts"],
    ["switch", 'export const A = ({ on }) => <button role="switch" aria-checked={on} className="h-6 w-11 rounded-full bg-control" />;', tsx],
    ["segmented", 'export const A = () => <div role="radiogroup" className="flex rounded-lg bg-inset p-[3px]"><button role="radio">One</button></div>;', tsx],
    ["button", "export const A = ({ extra }) => <button className={`bg-accent text-accent-ink ${extra}`}>Save</button>;", tsx],
    ["segmented", "export const A = ({ extra }) => <div role=\"radiogroup\" className={`rounded-lg bg-inset p-[3px] ${extra}`} />;", tsx],
    ["menu", 'export const A = () => <div role="menu" className="animate-pop-in fixed z-40 rounded-xl border border-hairline/50 bg-card py-1.5 shadow-2xl shadow-black/60" />;', tsx],
    ["motion", "el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, iterations: untilInfinityMs });", tsx],
    ["press", 'export const A = () => <button className="rounded-md px-2 transition-colors hover:bg-raised">Save</button>;', tsx],
    ["press", 'export const A = () => <button className="rounded-md px-2 hover:bg-raised active:scale-95">Save</button>;', tsx],
    ["press", 'export const A = ({ go }) => <div onClick={go} className="rounded-lg px-3 hover:bg-raised">Open</div>;', tsx],
    ["row", 'export const A = ({ go }) => <button onClick={go} className="w-full px-6 text-left hover:bg-raised/40">Post</button>;', tsx],
    ["link", "export const A = ({ url }) => <a href={url}>Docs</a>;", tsx],
    ["link", 'export const A = ({ url }) => <a href={url} target="_self">Docs</a>;', tsx],
    ["keys", "export const A = () => <kbd>Alt U</kbd>;", tsx],
    ["keys", 'export const A = () => <span title="Option+M" />;', tsx],
    ["keys", "export const A = () => <kbd>Option T</kbd>;", tsx],
    ["keys", "export const A = () => <kbd>Alt\n  X</kbd>;", tsx],
    ["keys", 'export const A = ({ key }) => <kbd>{`Alt+${key}`}</kbd>;', tsx],
    ["dispatch", "export const A = () => { const { dispatch } = useStore(); return <button onClick={() => dispatch({ type: \"x\" })} />; };", tsx],
    ["dispatch", "export const A = () => <button onClick={() => useStore().dispatch({ type: \"x\" })} />;", tsx],
    ["clipboard", "export const A = ({ path }) => { const copy = () => { void navigator.clipboard?.writeText(path).catch(() => {}); }; return <button onClick={copy} />; };", tsx],
    ["clipboard", "export const A = ({ text }) => <button onClick={() => navigator.clipboard.writeText(text)} />;", tsx],
    ["clipboard", "export const copyPicture = (item) => window.navigator.clipboard\n  .write([item]);", "src/lib/fixture.ts"],
    ["engines", 'export const load = () => fetch("/api/instances");', tsx],
    ["engines", 'export const load = () => api("/api/instances?refresh=1");', tsx],
    ["engines", "export const load = (query) => api(`/api/instances${query}`);", "src/lib/fixture.ts"],
    ["has", '.pane .tab:not(:has(.close:focus-visible)) > [role="tab"] > * { translate: none; }', css],
    ["has", ".pane:has(.tab[data-open]) :not(.x)::after { opacity: 0; }", css],
    ["has", ".step:has(> details[open]) .step-out > div { white-space: pre-wrap; }", css],
    ["has", "[data-menu]:is(:has(~ main[data-scene])) > svg:not(:hover) { filter: none; }", css],
    // Split so Tailwind, which scans the whole repo, never compiles these into the app's CSS: one such rule restyles the whole side pane.
    ["has", `export const A = () => <p className="${"group-has"}-[[data-open]]/card:hidden" />;`, tsx],
    ["has", `export const A = () => <p className="${"peer-has"}-checked:block" />;`, tsx],
    ["has", `export const A = () => <p className="[.card:has([data-open])${"_*"}]:hidden" />;`, tsx],
    ["select", 'export const A = ({ pick }) => <select onChange={pick}><option>One</option></select>;', tsx],
    ["tabs", 'export const A = ({ tab }) => <div className="flex-1 overflow-y-auto">{tab === "a" && <One />}{tab === "b" && <Two />}</div>;', tsx],
    ["tabs", 'export const A = ({ tab, on }) => <div className={cn("overflow-y-auto", on && "pb-0")}>{tab === "a" ? <One /> : null}{tab === "b" && on && <Two />}</div>;', tsx],
    ["follow", "export const A = ({ list }) => { const follow = () => { list.current.scrollTop = list.current.scrollHeight; }; return <div ref={list} data-orbit-transcript onLoad={follow} />; };", tsx],
    ["follow", "export const A = ({ last }) => <div data-orbit-transcript onLoad={() => last.current.scrollIntoView()}><p ref={last} /></div>;", tsx],
    ["follow", "export const useFollow = (list) => useLayoutEffect(() => list.current.scrollTo({ top: list.current.scrollHeight }));", "src/lib/fixture.ts"],
  ])("rejects a hand-rolled %s: %s", (rule, source, file) => {
    expect(uiKitHits(file, source).map((hit) => hit.rule)).toEqual([rule]);
  });

  it.each([
    ['const look = "focus:outline-none focus:border-hairline focus-visible:bg-control";', tsx],
    ['const look = "focus-visible:ring-2 has-focus-visible:outline-2";', tsx],
    [".row:focus-visible { outline: 2px solid blue; } .card { box-shadow: 0 0 2px; }", css],
    [".row:focus-visible { outline-offset: -2px; }", css],
    [".field:focus-within { border-color: blue; }", css],
    [".card { transition: opacity var(--motion-fast) var(--ease-standard); }", css],
    [".card { animation: pop-in var(--motion-moderate) var(--ease-standard, cubic-bezier(.2, 0, .38, .9)) both; }", css],
    [".spinner { animation: spin 1s linear infinite; }", css],
    ['el.animate([{ rotate: "0deg" }, { rotate: "360deg" }], { duration: 1200, iterations: Infinity });', tsx],
    ['export const A = () => <button className="rounded-md px-2 hover:bg-raised">Save</button>;', tsx],
    ['export const A = ({ go }) => <button onClick={go} className="w-full px-6 text-left hover:bg-raised/50">Post</button>;', tsx],
    ['export const A = () => <button className="transition hover:bg-raised motion-reduce:transition-none">Move</button>;', tsx],
    ['export const A = ({ drag }) => <div role="separator" onClick={drag} className="hover:bg-accent/40" />;', tsx],
    ["@media (prefers-reduced-motion: reduce) { * { transition-duration: .01ms !important; } }", css],
    [":root { --motion-fast: 110ms; --ease-standard: cubic-bezier(0.2, 0, 0.38, 0.9); }", "src/motion.css"],
    ['export const A = () => <div className="animate-pop-in transition-opacity duration-(--motion-fast) ease-standard" />;', tsx],
    ['import { EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion"; el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MOTION_LARGE_MS, easing: EASE_STANDARD });', tsx],
    ["export const A = ({ ms }) => <div style={{ animation: `drain ${ms}ms linear forwards` }} />;", tsx],
    ['import { BackButton } from "./BackButton"; export const A = ({ back }) => <BackButton label="Settings" ariaLabel="Back" onClick={back} />;', tsx],
    ['import { ChevronLeft, ChevronRight } from "lucide-react"; export const A = ({ go }) => <div><button aria-label="Previous" onClick={() => go(-1)}><ChevronLeft /></button><button aria-label="Next" onClick={() => go(1)}><ChevronRight /></button></div>;', tsx],
    ['import { MENU_ITEM_HOVER } from "@/lib/menu-style"; import { MENU_CLASS } from "./MessageMenu"; const ROW = cn("flex w-full px-3 py-2", MENU_ITEM_HOVER); export const A = () => <div role="menu" className={MENU_CLASS}><button role="menuitem" className={ROW}>Copy</button></div>;', tsx],
    ['import { PRIMARY_BUTTON } from "@/lib/button-style"; export const A = () => <button className={cn("rounded-lg px-3 py-2", PRIMARY_BUTTON)}>Save</button>;', tsx],
    ['import { CARD_BUTTON } from "@/lib/button-style"; export const A = () => <button className={`${CARD_BUTTON} border px-3 py-1`}>Allow</button>;', tsx],
    ['export const A = ({ count }) => <button className="flex min-w-4 rounded-full px-1 text-[10px]">{count}</button>;', tsx],
    ['import { X } from "lucide-react"; export const A = () => <button aria-label="Close" className="size-6 rounded-full p-1"><X /></button>;', tsx],
    ['export const A = () => <span className="rounded-full px-2 py-0.5">Connected</span>;', tsx],
    ['export const A = () => <button className="rounded-full px-3 py-1">All</button>;', "src/components/BoardView.tsx"],
    ['import { SwitchRow } from "./BotDetailsRows"; export const A = ({ on, flip }) => <SwitchRow label="Alerts" on={on} onToggle={flip} />;', tsx],
    ['import { SegmentedRow } from "./Segmented"; export const A = ({ value, pick }) => <SegmentedRow label="Style" value={value} options={[{ id: "a", label: "A" }, { id: "b", label: "B" }]} onChange={pick} />;', tsx],
    ['import { AccountPicker } from "./UsageAccounts"; export const A = ({ starts, start, pick }) => <AccountPicker field="combobox" label="Start" accounts={starts} viewedId={start} select={pick} />;', tsx],
    ['export const A = ({ url }) => <a href={url} target="_blank" rel="noreferrer">Docs</a>;', tsx],
    ['import { shortcutKeys } from "@/lib/shortcuts"; export const A = () => <kbd aria-keyshortcuts="Alt+ArrowUp">{shortcutKeys("usage").join(" ")}</kbd>;', tsx],
    ["export const A = () => <p>Choose Option A to continue.</p>;", tsx],
    ['export const A = () => <Note text="Choose Option A to continue." />;', tsx],
    ['export const A = ({ open }) => <button aria-keyshortcuts="Alt+U" onClick={open}>Usage</button>;', tsx],
    ['export const A = ({ on }) => <button aria-keyshortcuts={on ? "Alt+U" : undefined} />;', tsx],
    ['export const A = ({ on }) => <button aria-keyshortcuts={on && "Ctrl+Enter"} />;', tsx],
    ['export const A = () => <button {...{ "aria-keyshortcuts": "Alt+U" }} />;', tsx],
    ["export const A = () => { const dispatch = useStoreDispatch(); return <button onClick={() => dispatch({ type: \"x\" })} />; };", tsx],
    ["export const A = () => { const { state, dispatch } = useStore(); return <button disabled={state.busy} onClick={() => dispatch({ type: \"x\" })} />; };", tsx],
    ["export const load = (query) => api(`/api/instances${query}`);", "src/state/store.tsx"],
    ["export const signOut = (id) => api(`/api/instances/${id}/sign-out`, { method: \"POST\" });", tsx],
    ['.pane:has(.tab[data-open]:first-child) > .frame { border-top-left-radius: 12px; }', css],
    ['.pane .tab:not(:has(.close:focus-visible)) > [role="tab"] { --label-translate: none; }', css],
    [":scope:has(.chart) { background: var(--color-app); }", css],
    [".step:has(> details[open]) .step-out > .step-line { white-space: pre-wrap; }", css],
    ["[data-menu]:is(:has(~ main[data-scene])) > svg.lucide { filter: none; }", css],
    ['export const A = () => <p className="in-[[data-card]:has([data-open])]:hidden has-[[data-open]]:flex-wrap" />;', tsx],
    ['export const A = ({ tab }) => <TabScroll tab={tab}>{tab === "a" && <One />}{tab === "b" && <Two />}</TabScroll>;', tsx],
    ['export const A = ({ tab }) => <div className="overflow-y-auto">{tab === "a" && <One />}<Two /></div>;', tsx],
    ['import { scrollToFollowBottom } from "@/lib/bottom-follow"; export const A = () => <div data-orbit-transcript onLoad={(e) => scrollToFollowBottom(e.currentTarget)} />;', tsx],
    ['export const A = ({ list }) => { const jumpToLatest = () => list.current.scrollTo({ top: list.current.scrollHeight, behavior: "smooth" }); return <div ref={list} data-orbit-transcript onClick={jumpToLatest} />; };', tsx],
    ['export const land = (row) => row.closest("[data-orbit-transcript]").scrollTo({ top: row.offsetTop });', "src/lib/fixture.ts"],
    ['import { useCopyText } from "@/lib/clipboard"; export const A = ({ text }) => { const copyText = useCopyText(); return <button onClick={() => void copyText(text)} />; };', tsx],
    ["export const paste = () => navigator.clipboard.readText();", "src/lib/fixture.ts"],
    [".name { font-size: 12.5px; } .line { font: 500 12px/1.5 var(--mono); } .field { font: inherit; } .old { font-size: 0; }", css],
    [".card { --name: 13px; } .name { font-size: var(--name) !important; }", css],
    ["@container members (max-width: 490px) { .name { white-space: normal; } }", css],
    [`export const A = () => <b className="text-[13px] ${"text"}-[#fff] ${"text"}-[var(--ink)] max-md:${"text"}-base ${"text"}-xs/5">Mira</b>;`, tsx],
    ["export const A = () => <b style={{ fontSize: 13 }}>Mira</b>;", tsx],
    ["export const view = { zoom: 2 };", "src/lib/fixture.ts"],
  ])("accepts the shared part: %s", (source, file) => {
    expect(uiKitHits(file, source)).toEqual([]);
  });

  it.each([
    "async () => { await write(); setName(null); }",
    "() => write().then(() => setName(old))",
    "async () => { await write(); onClose(); }",
    "() => onSpeechTranscript(line => editText(line.text))",
    "async () => { await write(); change(''); }",
  ])("requires the saved field helper for %s", (save) => {
    const source = `function Editor() { const [name, change] = useState(""); const save = ${save}; return <input value={name} onChange={e => change(e.target.value)} />; }`;
    expect(checkUiKit([tsx], () => source, {})[0]).toContain("useSavedField");
  });

  it.each([
    "const save = async () => { const sent = saveField(read); await write(); sent.settle(() => setName(null)); }",
    "const cancel = () => setName(null)",
    "const save = async () => { await write(); setError(null); }",
  ])("allows edits unrelated to a late reset in %s", (action) => {
    expect(uiKitHits(tsx, `function Editor() { ${action}; return <textarea value={name} onChange={e => setName(e.target.value)} />; }`)).toEqual([]);
  });

  it.each([
    'function Editor() { const save = () => write().then(onClose); return <input value={text} />; }',
    'function Editor() { const save = () => dispatch({ onSuccess: () => onClose() }); return <textarea value={text} />; }',
    'function Editor() { const save = async () => setValue(await write()); return <input value={value} />; }',
    'function Editor() { const clear = () => setText(""); const save = async () => { await write(); clear(); }; return <input value={text} />; }',
    'function Editor() { const save = async () => { await write(); setText(""); }; return <textarea disabled={locked} value={text} />; }',
    'function Editor() { return <textarea value={text} onChange={() => { setLong(null); dispatch({ onError: () => setLong(old) }); }} />; }',
    'function applySaved(id, s, sent) { if (s.draft?.text === sent.text) setDraft(id, null); }',
  ])("guards late callbacks and stored drafts in %s", (source) => {
    expect(uiKitHits(source.includes("<") ? tsx : "src/lib/memory-drafts.ts", source).map((hit) => hit.rule)).toContain("saved-field");
  });

  it.each(["send({ replyToId: replyTo?.id })", "const replyToId = sentReply?.roomEntryId ?? sentReply?.id"])("requires the stored reply when sending beyond the visible rows in %s", (line) => {
    expect(checkUiKit([tsx], () => line, {})[0]).toContain("replyDraft");
  });

  it("allows a visible reply with the saved selection as a fallback", () => {
    expect(uiKitHits(tsx, "const replyToId = replyTo?.id ?? replyDraft(threadId)")).toEqual([]);
  });

  it("fails the gate for a new file and for one more in a listed file, naming the fix", () => {
    expect(checkUiKit([tsx], () => back, {})).toEqual([`${tsx}:1: hand-rolled back button; use <BackButton> from src/components/BackButton.tsx (docs/ui-kit.md#back)`]);
    expect(checkUiKit([tsx], () => back, { back: { [tsx]: 1 } })).toEqual([]);
    expect(checkUiKit([tsx], () => 'export const A = () => <button className="rounded-full px-3">Allow</button>;', {})).toEqual([`${tsx}:1: full-round text button; take the corner from CARD_BUTTON in src/lib/button-style.ts, the theme's own up to 8px (docs/ui-kit.md#buttons)`]);
    expect(checkUiKit([tsx], () => "export const A = () => <select />;", {})).toEqual([`${tsx}:1: browser-made list; use <AccountPicker field="combobox"> from src/components/UsageAccounts.tsx (docs/ui-kit.md#settings-row)`]);
    const errors = checkUiKit([tsx], () => `${back}\n${back}`, { back: { [tsx]: 1 } });
    expect(errors).toHaveLength(2);
    expect(errors[1]).toContain(`${tsx}:2: hand-rolled back button (one of 2; ui-kit.json allows 1)`);
  });

  it("names the sizes the app has, and keeps an old text size only with its reason", () => {
    const own = () => ".name { font-size: 19px; }";
    expect(checkUiKit([css], own, {})[0]).toMatch(/^src\/components\/Fixture\.css:1: text size 19px is not one the app has; write one fixed size the app has \(10, .*12\.5, .*28px\).*docs\/ui-kit\.md#text-sizes/);
    expect(checkUiKit([css], own, { text: { [css]: { hits: 1, why: "drawn on a picture" } } })).toEqual([]);
    expect(checkUiKit([css], own, { text: { [css]: 1 } })).toEqual([`${css}: ui-kit.json gives no reason for its own text size; add "why"`]);
    expect(checkUiKit([css], () => "", { text: { [css]: { hits: 1, why: "drawn on a picture" } } })[0]).toContain("allows 1 text hits but the file has 0");
  });

  it("fails the gate when a listed file has fewer hits than its entry permits, or is gone", () => {
    expect(checkUiKit([tsx], () => "", { menu: { [tsx]: 2 } })).toEqual([`${tsx}: ui-kit.json allows 2 menu hits but the file has 0; run node scripts/check-ui-kit.mjs --lower`]);
    expect(checkUiKit([], () => "", { motion: { "src/gone.css": 1 } })).toEqual(["src/gone.css: ui-kit.json allows 1 motion hits but the file has 0; run node scripts/check-ui-kit.mjs --lower"]);
  });

  it("accepts the repository with only its listed hand-rolled parts", () => {
    expect(checkUiKit()).toEqual([]);
  });

  it("gives every button the shared press and fade", () => {
    const css = readFileSync(new URL("../src/motion.css", import.meta.url), "utf8");
    expect(css).toMatch(/@layer base \{\s*:where\(button[^{]*\{\s*transition-property:[^;]*\bscale;\s*transition-duration: var\(--motion-fast\);\s*transition-timing-function: var\(--ease-standard\);/);
    expect(css).toMatch(/:where\(button, \[role="button"\]\):not\(:disabled\):active \{\s*scale: 0\.97;/);
  });
});
