import { useSyncExternalStore } from "react";
import { trackSetting } from "./usage-stats";

export type ModelPickerView = "dial" | "list" | "chart" | "quick";

const KEY = "omb-model-picker-view";
const watchers = new Set<() => void>();
let kept: ModelPickerView = "quick";

export function loadModelPickerView(): ModelPickerView {
  try {
    const view = localStorage.getItem(KEY);
    if (view === "dial" || view === "list" || view === "chart") return view;
    // A saved Machine style predates its removal and opens Dial.
    return view === "machine" ? "dial" : "quick";
  } catch {
    return kept;
  }
}

export function saveModelPickerView(view: ModelPickerView, via?: "picker"): void {
  trackSetting("pickerView", loadModelPickerView(), view, via, KEY);
  kept = view;
  try {
    localStorage.setItem(KEY, view);
  } catch {
    /* The choice still applies for this session. */
  }
  for (const notify of watchers) notify();
}

export function nextPickerStyle(styles: readonly ModelPickerView[], shown: ModelPickerView): ModelPickerView {
  return styles[(styles.indexOf(shown) + 1) % styles.length]!;
}

function subscribe(notify: () => void) {
  watchers.add(notify);
  return () => { watchers.delete(notify); };
}

export function useModelPickerView(): ModelPickerView {
  return useSyncExternalStore(subscribe, loadModelPickerView, loadModelPickerView);
}
