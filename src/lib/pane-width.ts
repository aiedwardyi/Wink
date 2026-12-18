import { useSyncExternalStore } from "react";
import { CHAT_MIN_WIDTH } from "./sidebar-preferences";

export const PANE_WIDTH_KEY = "omb-pane-width";
export const PANE_MIN = 380;
/** The narrowest a side pane goes while the window leaves room: 58 terminal columns, where PowerShell `ls` still prints names. */
export const PANE_FLOOR = 500;

/** The widest a side pane or the docked terminal may grow in a dock this wide. */
export const paneRoom = (dock: number) => Math.max(PANE_MIN, dock - CHAT_MIN_WIDTH);

const paneWidthViews = new Set<() => void>();
let paneWidthKept: number | undefined;
let paneWidthUnsaved = false;
const readPaneWidth = () => {
  if (paneWidthUnsaved) return paneWidthKept;
  try {
    const px = Number(localStorage.getItem(PANE_WIDTH_KEY));
    return px >= PANE_MIN ? px : undefined;
  } catch {
    return paneWidthKept;
  }
};
const keepPaneWidth = (px: number | undefined) => {
  try {
    if (px === undefined) localStorage.removeItem(PANE_WIDTH_KEY);
    else localStorage.setItem(PANE_WIDTH_KEY, String(px));
    paneWidthUnsaved = false;
  } catch {
    paneWidthUnsaved = true;
    // Storage blocked: the width lasts until the app closes.
  }
  paneWidthKept = px;
  for (const view of paneWidthViews) view();
};
const watchPaneWidth = (view: () => void) => {
  paneWidthViews.add(view);
  return () => { paneWidthViews.delete(view); };
};

/** One width for every side pane and the docked terminal, kept per PC, so a resize in one shows in the others. */
export function usePaneWidth() {
  return [useSyncExternalStore(watchPaneWidth, readPaneWidth), keepPaneWidth] as const;
}
