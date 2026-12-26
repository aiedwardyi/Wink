import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkUiKit, uiKitHits } from "./check-ui-kit.mjs";

const tsx = "src/components/Fixture.tsx";
const css = "src/components/Fixture.css";
const back = 'import { ChevronLeft } from "lucide-react"; export const A = ({ back }) => <button onClick={back}><ChevronLeft />Settings</button>;';

describe("ui kit gate", () => {
  it.each([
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
  ])("accepts the shared part: %s", (source, file) => {
    expect(uiKitHits(file, source)).toEqual([]);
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
