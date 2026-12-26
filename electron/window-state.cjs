const DEFAULT_BOUNDS = Object.freeze({ width: 1440, height: 920 });
const MIN_BOUNDS = Object.freeze({ width: 600, height: 480 });
const ERR_ABORTED = -3;

const integer = (value) => Number.isFinite(value) && Number.isInteger(value);
const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function parseWindowState(raw) {
  let value;
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || !value.bounds || typeof value.bounds !== "object") return null;
  const { x, y, width, height } = value.bounds;
  if (![x, y, width, height].every(integer) || width <= 0 || height <= 0) return null;
  return {
    bounds: { x, y, width, height },
    maximized: value.maximized === true,
  };
}

function intersectionArea(a, b) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return width * height;
}

function validWorkAreas(workAreas) {
  return workAreas.filter(
    (area) =>
      area &&
      [area.x, area.y, area.width, area.height].every(integer) &&
      area.width > 0 &&
      area.height > 0,
  );
}

/** Keep restored windows reachable after monitor, resolution, or DPI changes.
 * workAreas must put the primary display first. */
function resolveWindowState(state, workAreas, defaults = DEFAULT_BOUNDS) {
  const areas = validWorkAreas(workAreas);
  const primary = areas[0];
  const defaultBounds = {
    width: primary ? Math.min(defaults.width, primary.width) : defaults.width,
    height: primary ? Math.min(defaults.height, primary.height) : defaults.height,
  };
  const parsed = parseWindowState(state);
  if (!parsed || !primary) return { bounds: defaultBounds, maximized: false };

  let target = primary;
  let bestArea = 0;
  for (const area of areas) {
    const overlap = intersectionArea(parsed.bounds, area);
    if (overlap > bestArea) {
      bestArea = overlap;
      target = area;
    }
  }

  const minWidth = Math.min(MIN_BOUNDS.width, target.width);
  const minHeight = Math.min(MIN_BOUNDS.height, target.height);
  const width = clamp(parsed.bounds.width, minWidth, target.width);
  const height = clamp(parsed.bounds.height, minHeight, target.height);
  if (bestArea === 0) {
    return {
      bounds: {
        x: target.x + Math.round((target.width - width) / 2),
        y: target.y + Math.round((target.height - height) / 2),
        width,
        height,
      },
      maximized: parsed.maximized,
    };
  }
  return {
    bounds: {
      x: clamp(parsed.bounds.x, target.x, target.x + target.width - width),
      y: clamp(parsed.bounds.y, target.y, target.y + target.height - height),
      width,
      height,
    },
    maximized: parsed.maximized,
  };
}

function normalizeUnreadCount(value) {
  if (!Number.isFinite(value)) return 0;
  return clamp(Math.trunc(value), 0, 999);
}

// Windows still hidden since they were created, each with the one way it is shown.
const unshown = new WeakMap();
const putAway = new WeakSet();

/** Shows `win` if it never was. Anything that wants the window up asks here first; false means it was put away for good. */
function revealWindow(win) {
  if (putAway.has(win)) return false;
  const show = unshown.get(win);
  unshown.delete(win);
  if (show && !win.isDestroyed()) show();
  return true;
}

/** Hides `win` while the app quits. Nothing brings it back. */
function putWindowAway(win) {
  putAway.add(win);
  win.hide();
}

/**
 * Leaves `win` hidden until a page of it is drawn or loaded, because Windows fills an undrawn window with its own
 * gray. `show` runs once, here or through revealWindow. Nothing has to wait for it: a page that was replaced before it
 * was drawn is never shown, and the next one counts.
 */
function showWhenDrawn(win, show) {
  unshown.set(win, show);
  const contents = win.webContents;
  let page = 0;
  contents.on("did-navigate", () => {
    page += 1;
  });
  win.on("ready-to-show", async () => {
    if (!unshown.has(win)) return;
    const own = page;
    // The graphics process has not finished the frame yet; a picture of it, even of one pixel, comes after.
    await contents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true }).catch(() => {});
    if (own === page) revealWindow(win);
  });
  contents.on("did-finish-load", () => {
    // A loaded page shows the window even if its first frame is still on the way, because a busy page can hold that
    // frame back. Only the connecting page does not: another page follows it.
    const connecting = page === 1 && contents.getURL().startsWith("data:");
    if (!connecting) revealWindow(win);
  });
  contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    if (code !== ERR_ABORTED && isMainFrame !== false) revealWindow(win);
  });
  contents.on("render-process-gone", () => revealWindow(win));
}

module.exports = {
  normalizeUnreadCount,
  parseWindowState,
  putWindowAway,
  resolveWindowState,
  revealWindow,
  showWhenDrawn,
};
