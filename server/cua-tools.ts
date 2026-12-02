// Generated from `cua-driver describe` 0.71.1; narrowed to background input, window scope and no URL launches.
export type CuaTool = { name: string; description: string; inputSchema: Record<string, unknown> };

export const CUA_TOOLS_VERSION = "0.71.1";

export const CUA_TOOLS: CuaTool[] = [
  {
    "name": "list_apps",
    "description": "List Windows apps — both currently running and installed-but-not-running — with per-app state flags:",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        }
      },
      "type": "object"
    }
  },
  {
    "name": "list_windows",
    "description": "List every top-level window currently known to the window manager. Each record self-contains its owning app identity so the caller never has to join back against list_apps.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "Only windows of apps with a name that contains this text (case-insensitive), or whose bundle id equals it. On macOS an app answers to its shown, possibly localized name and to its bundle's own name, so `Calculator` matches on every system language. Prefer this or `pid` over an unfiltered call, which returns every window on the host.",
          "type": "string"
        },
        "on_screen_only": {
          "description": "When true, drop windows that aren't currently on-screen. Default false.",
          "type": "boolean"
        },
        "pid": {
          "description": "Optional pid filter. When set, only this pid's windows are returned.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        }
      },
      "type": "object"
    }
  },
  {
    "name": "launch_app",
    "description": "Launch a Windows app hidden — the driver never brings the target to the foreground, the target's window is launched with SW_SHOWNOACTIVATE so it does not steal focus from whatever is currently frontmost.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "additional_arguments": {
          "description": "Extra command-line arguments passed to the launched process (or activation arguments for packaged apps).",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "aumid": {
          "description": "Explicit AUMID for a packaged app. Cleaner alternative to overloading `bundle_id`. Takes precedence over `bundle_id` / `name` when present.",
          "type": "string"
        },
        "bundle_id": {
          "description": "App User Model ID (AUMID) for a packaged app — pattern `{PackageFamilyName}!{ApplicationId}`, e.g. `Microsoft.WindowsNotepad_8wekyb3d8bbwe!App`. Falls back to a `name` alias if no `!` is present. Either bundle_id, name, aumid, path, or launch_path must be provided.",
          "type": "string"
        },
        "creates_new_application_instance": {
          "description": "Accepted for parity; no-op on Windows (ShellExecuteEx always creates a new process).",
          "type": "boolean"
        },
        "launch_path": {
          "description": "Round-trip the `launch_path` returned by `list_apps`. Highest precedence — when set, this exact string is handed to ShellExecuteEx unchanged. For Windows desktop apps it's the full `.exe` commandline (path + arguments preserved from the source shortcut); for UWP apps it's `shell:appsFolder\\{PackageFamilyName}!{AppId}`. For precise UWP pid capture, prefer `aumid` over `launch_path`.",
          "type": "string"
        },
        "name": {
          "description": "App display name. Tried against the `shell:AppsFolder` index first for packaged-app lookup; on a miss, passed to ShellExecuteEx's PATH search.",
          "type": "string"
        },
        "path": {
          "description": "Full path to executable. Windows-only; takes precedence over name/bundle_id/aumid (but not over `launch_path`).",
          "type": "string"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "start_minimized": {
          "description": "When true, launch the app's window minimized to the taskbar instead of restored-but-not-activated. Use this when the agent wants to drive the app entirely in the background — the user's previously-frontmost window (e.g. terminal) stays visually on top. Desktop launches hold the foreground lock through startup and use SW_SHOWMINNOACTIVE; packaged-app activation remains broker-controlled and receives a best-effort SW_SHOWMINNOACTIVE post-pass. UIA / background dispatch still work on a minimized window; only window screenshots and `delivery_mode:\"foreground\"` need it restored.",
          "type": "boolean"
        }
      },
      "type": "object"
    }
  },
  {
    "name": "get_window_state",
    "description": "Walk a running app's UIA tree and return it ONCE, as compact Markdown by default (`tree_format:\"markdown\"`). Every actionable element is tagged `[N]` (an element_index); its element_token is `<snapshot_id>:N`, where `snapshot_id` is printed in the response header and returned in structuredContent. Pass `tree_format:\"elements\"` for the structured `elements` array instead (explicit `element_token`, `frame`, `parent_index`, `value`, `actions` per row), or `\"both\"` for both (about twice the size). `Edit` elements carry `is_password` (`true` for a password field), and the Markdown row marks a password field with `password`.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "capture_mode": {
          "description": "DEPRECATED and ignored. get_window_state always returns BOTH the element tree and a screenshot — ground on both. The modality is chosen at action time by how you address the target: an element ax action (element_token) or an element px action (x,y). Any value (including the old \"som\"/\"screenshot\" aliases) is accepted but has no effect.",
          "enum": [
            "ax",
            "vision"
          ],
          "type": "string"
        },
        "display_only": {
          "description": "Default false. With include_accessibility_tree:false, returns pixels for display without registering an action capture or replacing the agent snapshot. The image cannot ground input actions.",
          "type": "boolean"
        },
        "full_output": {
          "description": "Default false. Set true to restore the previous full response: both `elements` and `tree_markdown`, all metadata, and the platform's own walk limits unless max_elements / max_depth are passed. Does not combine with `since`.",
          "type": "boolean"
        },
        "include_accessibility_tree": {
          "description": "Default true — walk the UIA tree and return it (per `tree_format`) alongside the screenshot. Set false to SKIP the UIA walk entirely and return just the screenshot plus window metadata (window_bounds, app_name, window_title) — the capture-only path for a live window preview / picture-in-picture. Mirrors include_screenshot. Setting BOTH include_accessibility_tree:false AND include_screenshot:false is an error (nothing to return).",
          "type": "boolean"
        },
        "include_screenshot": {
          "description": "Default true — returns a grounding screenshot alongside the tree. Set false to skip the grab and return tree only (the cheap path for re-indexing before an element ax action).",
          "type": "boolean"
        },
        "max_depth": {
          "description": "Cap on the UIA-tree walk depth. Nodes whose rendered indent would exceed this are omitted. Omit for the default (25, or the saved get_window_state.max_depth on a read without query or full_output). Lower for deep menu / Electron trees.",
          "minimum": 1,
          "type": "integer"
        },
        "max_dimension": {
          "description": "Legacy optional cap on the returned screenshot's long edge, in pixels (aspect ratio preserved). Applied on top of the configured max_image_dimension ceiling when max_image_dimension is omitted; the tighter wins.",
          "minimum": 1,
          "type": "integer"
        },
        "max_elements": {
          "description": "Cap on the total number of UIA nodes walked. Truncates depth-first; markdown and structured elements truncate together. Default 250, or the saved get_window_state.max_elements (5 000 with query or full_output:true); the response states when the tree was cut. Raise it to read further into a large window.",
          "minimum": 1,
          "type": "integer"
        },
        "max_image_dimension": {
          "description": "Per-call long-edge limit for the returned screenshot, in pixels (aspect ratio preserved). Explicit values override configured behavior; 0 returns native resolution. Omit to preserve the configured default.",
          "minimum": 0,
          "type": "integer"
        },
        "pid": {
          "description": "Process ID from `list_apps`.",
          "type": "integer"
        },
        "query": {
          "description": "Optional case-insensitive substring; `a|b` matches either. Projects both tree_markdown and structured elements to matches plus ancestors while preserving original indices. Compare total_element_count with returned_element_count; elements_complete continues to describe the underlying unprojected walk. A query that matches nothing says `0 of N elements match`.",
          "type": "string"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "since": {
          "description": "A `snapshot_id` from an earlier get_window_state of the same window, or \"latest\" for this window's most recent read with the same query/max_elements/max_depth. Use it on every re-read after acting. Returns only what changed against that snapshot: `+` added rows, `~` changed rows, `-` removed rows (removed ids are the old snapshot's), or `no change`. Falls back to a full read when the snapshot is unknown, expired, belongs to another window, or was read with a different query/max_elements/max_depth; `since_status` says which. The response still carries a NEW snapshot_id and its element_tokens; rows not listed keep their previous [N] unless a `reindexed:` line says otherwise. Every tree read also returns the window's `ui_tree_revision`: it stays the same while reads of the same view see the same rows, and grows when they change. Pass it as `ui_tree_revision` on an action to have the action refused with `stale_revision`, before any input, when a later read saw the tree change.",
          "type": "string"
        },
        "timeout_ms": {
          "default": 1000,
          "description": "Wall-clock budget in milliseconds for the accessibility-tree walk (default 1000, min 100, max 120000). Bounds the WHOLE walk. When the budget runs out the tool returns the PARTIAL tree it has, flagged with `truncated: true`, `truncation_reason`, `nodes_visited`, `nodes_pending` and `elements_complete: false`; retry with a larger value (e.g. 5000) or narrow with `query` / `max_depth`.",
          "maximum": 120000,
          "minimum": 100,
          "type": "integer"
        },
        "tree_format": {
          "description": "Which tree representation to return. Default \"markdown\": the compact `tree_markdown` only, where a row `[N]` is addressed with element_token `<snapshot_id>:N`. \"elements\": the structured `elements` array only (per-element element_token, frame, parent_index, value), plus `observations`: display-only rows such as static text, with role, label, value and frame but no element_token, for reading and verify_state only. \"both\": the two together, as before; roughly doubles the size.",
          "enum": [
            "markdown",
            "elements",
            "both"
          ],
          "type": "string"
        },
        "verbose": {
          "description": "Default false. Set true to include the `_note` string and the full `background_input` capability report (macOS), which are omitted by default to save context.",
          "type": "boolean"
        },
        "window_id": {
          "description": "HWND of the target window. Must belong to `pid`. Enumerate via `list_windows` or read from `launch_app`'s `windows` array.",
          "type": "integer"
        }
      },
      "required": [
        "pid",
        "window_id"
      ],
      "type": "object"
    }
  },
  {
    "name": "zoom",
    "description": "Zoom into a rectangular region of a window screenshot at full (native) resolution. Use this when `get_window_state` returned a resized image and you need to read small text, identify icons, or verify UI details.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "pid": {
          "description": "Optional target process ID. When omitted, the unique current snapshot for this session and HWND is used.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "window_id": {
          "description": "HWND of the target window.",
          "type": "integer"
        },
        "x1": {
          "description": "Left edge of the region (resized-image pixels).",
          "type": "number"
        },
        "x2": {
          "description": "Right edge of the region (resized-image pixels).",
          "type": "number"
        },
        "y1": {
          "description": "Top edge of the region (resized-image pixels).",
          "type": "number"
        },
        "y2": {
          "description": "Bottom edge of the region (resized-image pixels).",
          "type": "number"
        }
      },
      "required": [
        "window_id",
        "x1",
        "y1",
        "x2",
        "y2"
      ],
      "type": "object"
    }
  },
  {
    "name": "click",
    "description": "Left-click against a target pid. **Prefer `element_token` over pixel coordinates** — element_token works on backgrounded / minimized / hidden / off-desktop windows, surfaces a stable handle that survives rebuilds, and tells you what you're clicking via the cached element's role + label. Reach for `x, y` only when the target is a canvas / video / WebGL / custom-drawn surface that doesn't appear in the UIA tree.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "action": {
          "description": "Accessibility action for an element_token target. \"expand\" opens the element through UIA ExpandCollapsePattern, or clicks the dropdown half of an MSAA split button. Omit for the default invoke.",
          "type": "string"
        },
        "button": {
          "description": "Mouse button. Default \"left\".",
          "enum": [
            "left",
            "right",
            "middle"
          ],
          "type": "string"
        },
        "capture_id": {
          "description": "Optional ID from get_window_state or get_desktop_state. When present, x and y are admitted against that exact capture and the ID is consumed before native dispatch.",
          "minLength": 1,
          "type": "string"
        },
        "count": {
          "description": "Click count — 1 (single), 2 (double), 3 (triple). Default 1.",
          "maximum": 3,
          "minimum": 1,
          "type": "integer"
        },
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Element handle `<snapshot_id>:<row>` from get_window_state: row `[11]` of snapshot s0000002a is \"s0000002a:11\".",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "from_zoom": {
          "description": "When true, x and y are pixel coordinates in the last `zoom` image for this pid. The driver maps them back to window coords.",
          "type": "boolean"
        },
        "modifier": {
          "description": "Modifier keys held during the action: cmd, shift, option/alt, ctrl.",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "pid": {
          "description": "Target process ID for window scope. Optional with element_token (the token carries the pid). Omit with scope=desktop for screen-absolute coordinates from get_desktop_state.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "HWND of the target window. Omit when element_token is supplied (the token carries it).",
          "type": "integer"
        },
        "x": {
          "description": "X in window-local screenshot pixels — same space as the PNG get_window_state returns. Must be provided together with y.",
          "type": "number"
        },
        "y": {
          "description": "Y in window-local screenshot pixels. Must be provided together with x.",
          "type": "number"
        }
      },
      "type": "object"
    }
  },
  {
    "name": "double_click",
    "description": "Double-click against a target pid. Two addressing modes:",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Element handle `<snapshot_id>:<row>` from get_window_state: row `[11]` of snapshot s0000002a is \"s0000002a:11\".",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "from_zoom": {
          "description": "After a zoom call, pass true to translate zoom-image coords back to window space.",
          "type": "boolean"
        },
        "modifier": {
          "description": "Modifier keys held during the action: cmd, shift, option/alt, ctrl.",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "pid": {
          "description": "Target process ID. Optional with element_token (the token carries the pid).",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "HWND for the target window. Omit when element_token is supplied (the token carries it).",
          "type": "integer"
        },
        "x": {
          "description": "X in window-local screenshot pixels. Must be provided together with y.",
          "type": "number"
        },
        "y": {
          "description": "Y in window-local screenshot pixels. Must be provided together with x.",
          "type": "number"
        }
      },
      "required": [],
      "type": "object"
    }
  },
  {
    "name": "right_click",
    "description": "Right-click against a target pid. Two addressing modes:",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Element handle `<snapshot_id>:<row>` from get_window_state: row `[11]` of snapshot s0000002a is \"s0000002a:11\".",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "from_zoom": {
          "description": "After a zoom call, pass true to translate zoom-image coords back to window space.",
          "type": "boolean"
        },
        "modifier": {
          "description": "Modifier keys held during the action: cmd, shift, option/alt, ctrl.",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "pid": {
          "description": "Target process ID. Optional with element_token (the token carries the pid).",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "HWND for the target window. Omit when element_token is supplied (the token carries it).",
          "type": "integer"
        },
        "x": {
          "description": "X in window-local screenshot pixels. Must be provided together with y.",
          "type": "number"
        },
        "y": {
          "description": "Y in window-local screenshot pixels. Must be provided together with x.",
          "type": "number"
        }
      },
      "required": [],
      "type": "object"
    }
  },
  {
    "name": "scroll",
    "description": "Scroll the target pid's focused region.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "amount": {
          "description": "Number of scroll ticks. Default 3.",
          "maximum": 50,
          "minimum": 1,
          "type": "integer"
        },
        "by": {
          "description": "Scroll granularity. Default: line.",
          "enum": [
            "line",
            "page"
          ],
          "type": "string"
        },
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "direction": {
          "description": "Scroll direction.",
          "enum": [
            "up",
            "down",
            "left",
            "right"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Element handle `<snapshot_id>:<row>` from get_window_state: row `[11]` of snapshot s0000002a is \"s0000002a:11\".",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "pid": {
          "description": "Target process ID for window scope. Optional with element_token (the token carries the pid). Omit with scope=desktop for screen-absolute coordinates from get_desktop_state.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "HWND of the target window. Omit when element_token is supplied; otherwise auto-resolves the pid's first visible window.",
          "type": "integer"
        },
        "x": {
          "description": "With pid/window_id: window-local screenshot X used to target a nested scroll surface in foreground mode. Without pid/window_id: screen-absolute X for desktop scope. Must be paired with y.",
          "type": "number"
        },
        "y": {
          "description": "With pid/window_id: window-local screenshot Y used to target a nested scroll surface in foreground mode. Without pid/window_id: screen-absolute Y for desktop scope. Must be paired with x.",
          "type": "number"
        }
      },
      "required": [
        "direction"
      ],
      "type": "object"
    }
  },
  {
    "name": "drag",
    "description": "Press-drag-release gesture from (from_x, from_y) to (to_x, to_y) in window-local screenshot pixels. duration_ms (default 500) is the wall-clock budget; steps (default 20) interpolates intermediate WM_MOUSEMOVE events along the path. Background delivery does not steal focus; delivery_mode:\"foreground\" activates the target and refuses with foreground_unavailable, sending nothing, when another window still covers the start point. After a zoom call, pass from_zoom=true. Drags that start on a window caption / title bar or resize border (i.e. moving or resizing the window itself) cannot be delivered in the background — the OS move/resize loop needs real pointer input — so they return background_unavailable; re-issue those with delivery_mode:\"foreground\". `modifier` holds keys from press to release in delivery_mode:\"foreground\" and scope:\"desktop\" via SendInput. Background drags with modifiers return background_unavailable because posted messages and pen injection cannot carry live modifier-key state. Limits and fallbacks: `get_guide({topic:\"drag\"})`.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "button": {
          "description": "Mouse button. Default \"left\".",
          "enum": [
            "left",
            "right",
            "middle"
          ],
          "type": "string"
        },
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "duration_ms": {
          "description": "Wall-clock duration of drag path. Default: 500.",
          "maximum": 10000,
          "minimum": 0,
          "type": "integer"
        },
        "from_x": {
          "description": "Drag-start X in window-local screenshot pixels.",
          "type": "number"
        },
        "from_y": {
          "description": "Drag-start Y in window-local screenshot pixels.",
          "type": "number"
        },
        "from_zoom": {
          "description": "When true, coordinates are in the last zoom image for this pid.",
          "type": "boolean"
        },
        "modifier": {
          "description": "Modifier keys held during the action: cmd, shift, option/alt, ctrl.",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "pid": {
          "description": "Target process ID.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "steps": {
          "description": "Number of intermediate WM_MOUSEMOVE events. Default: 20.",
          "maximum": 200,
          "minimum": 1,
          "type": "integer"
        },
        "to_x": {
          "description": "Drag-end X in window-local screenshot pixels.",
          "type": "number"
        },
        "to_y": {
          "description": "Drag-end Y in window-local screenshot pixels.",
          "type": "number"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "Target window handle (HWND). Optional — driver picks frontmost window of pid when omitted.",
          "type": "integer"
        }
      },
      "required": [
        "from_x",
        "from_y",
        "to_x",
        "to_y"
      ],
      "type": "object"
    }
  },
  {
    "name": "type_text",
    "description": "Insert text into the target pid via character-by-character PostMessage(WM_CHAR) to the focused window. No focus steal.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "delay_ms": {
          "description": "Milliseconds between characters. Default 0 sends batched key events; a positive value sends one key per character with this pause.",
          "maximum": 200,
          "minimum": 0,
          "type": "integer"
        },
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Opaque element handle from get_window_state. When supplied, type_text writes through UIA ValuePattern and reads that exact element back by handle. The shared ActionResult is confirmed only when the complete expected value is synchronously visible. If SetValue succeeds but read-back is stale or unavailable, the result is unverifiable with no escalation; take a fresh snapshot before retrying because deferred providers may publish only after this call returns.",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "pid": {
          "description": "Target process ID.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "text": {
          "description": "Text to insert at the focused element's cursor.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "HWND of the target window. Omit when element_token is supplied (the token carries it).",
          "type": "integer"
        },
        "x": {
          "description": "Window-local screenshot-pixel X of the field to type into — the element px action form. Pass x,y (no element_token) and the tool pixel-clicks there to establish real renderer focus, then types. Use for Chromium/Electron inputs the UIA/WM_CHAR path can't reach. Read straight off the get_window_state PNG, same convention as click.",
          "type": "number"
        },
        "y": {
          "description": "Window-local screenshot-pixel Y of the field (see x).",
          "type": "number"
        }
      },
      "required": [
        "text"
      ],
      "type": "object"
    }
  },
  {
    "name": "set_value",
    "description": "Set a value on a UIA element via the ValuePattern interface.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Element handle `<snapshot_id>:<row>` from get_window_state: row `[11]` of snapshot s0000002a is \"s0000002a:11\".",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "pid": {
          "description": "Target process ID. Optional with element_token (the token carries the pid).",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "value": {
          "description": "New value. UIA will coerce to the element's native type.",
          "type": "string"
        },
        "window_id": {
          "description": "HWND of the window. Omit when element_token is supplied (the token carries it).",
          "type": "integer"
        }
      },
      "required": [
        "value"
      ],
      "type": "object"
    }
  },
  {
    "name": "press_key",
    "description": "Press and release a single key. Background delivery uses PostMessage(WM_KEYDOWN/WM_KEYUP) without fronting the target; explicit foreground delivery uses SendInput.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Element handle `<snapshot_id>:<row>` from get_window_state: row `[11]` of snapshot s0000002a is \"s0000002a:11\".",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "key": {
          "description": "Key name (return, tab, escape, up, down, left, right, space, delete, home, end, pageup, pagedown, f1-f12, letter, digit).",
          "type": "string"
        },
        "modifiers": {
          "description": "Optional modifier names held while the key is pressed (ctrl/shift/alt/win).",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "pid": {
          "description": "Target process ID.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "HWND for the target window. Omit when element_token is supplied; otherwise auto-resolves the pid's first visible window.",
          "type": "integer"
        },
        "x": {
          "description": "Window-local screenshot-pixel X — the element px action form: pixel-click there to focus, then send the key. Use when the key must go to a Chromium/Electron surface the UIA path can't focus. Pass with y, no element_token.",
          "type": "number"
        },
        "y": {
          "description": "Window-local screenshot-pixel Y (see x).",
          "type": "number"
        }
      },
      "required": [
        "key"
      ],
      "type": "object"
    }
  },
  {
    "name": "hotkey",
    "description": "Press a combination of keys simultaneously — e.g. `[\"ctrl\", \"c\"]` for Copy, `[\"ctrl\", \"shift\", \"t\"]` for reopen-closed-tab. Dispatch is target-aware:",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "element_token": {
          "description": "Element handle `<snapshot_id>:<row>` from get_window_state: row `[11]` of snapshot s0000002a is \"s0000002a:11\".",
          "pattern": "^s[0-9a-f]{8}:[0-9]+$",
          "type": "string"
        },
        "keys": {
          "description": "Modifier(s) and one non-modifier key, e.g. [\"ctrl\", \"c\"].",
          "items": {
            "type": "string"
          },
          "minItems": 2,
          "type": "array"
        },
        "pid": {
          "description": "Target process ID.",
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        },
        "ui_tree_revision": {
          "description": "The `ui_tree_revision` of the get_window_state read this action was planned from. The action is refused with `stale_revision`, before any input is delivered, when a later read of the same window saw the tree change or the driver has no revision for the window. It covers changes a read has observed: the driver does not watch the window between reads.",
          "minimum": 0,
          "type": "integer"
        },
        "window_id": {
          "description": "Explicit HWND when the pid owns multiple windows.",
          "type": "integer"
        },
        "x": {
          "description": "Window-local screenshot-pixel X — the element px action form: pixel-click there to focus, then send the combo (so e.g. Ctrl+V pastes into that field). Pass with y. Use for Chromium/Electron surfaces the background combo can't reach.",
          "type": "number"
        },
        "y": {
          "description": "Window-local screenshot-pixel Y (see x).",
          "type": "number"
        }
      },
      "required": [
        "keys"
      ],
      "type": "object"
    }
  },
  {
    "name": "invoke_menu",
    "description": "Resolve an exact application-menu path one live native level at a time and normally invoke its final item through accessibility APIs. Missing, ambiguous, structurally mismatched, and other disabled segments fail closed; this tool never falls back to pixels. On macOS, a disabled Save (⌘S) in a background document window with a known document path is saved through the app’s scripting interface using Apple Events instead, without activating the app. This requires per-app Automation consent and may show macOS’s first-use consent prompt; denied permission refuses the save. Menu paths and refusals: `get_guide({topic:\"menus\"})`.",
    "inputSchema": {
      "additionalProperties": false,
      "description": "Exact, immediate-child application menu path to resolve and invoke through\nthe operating system's accessibility API. Path labels are matched after\ntrimming surrounding whitespace and otherwise remain case-sensitive. On\nmacOS, three periods in a label also match the ellipsis character that\nnative menu titles use (`Save As...` finds `Save As…`).",
      "properties": {
        "delivery_mode": {
          "description": "Always background: input never raises the window or moves the user's pointer.",
          "enum": [
            "background"
          ],
          "type": "string"
        },
        "path": {
          "description": "Menu labels from the top-level menu to the item, e.g. `[\"File\", \"Save As...\"]`\n(1 to 16 labels).",
          "items": {
            "maxLength": 200,
            "minLength": 1,
            "type": "string"
          },
          "maxItems": 16,
          "minItems": 1,
          "type": "array"
        },
        "pid": {
          "description": "Process ID of the application that owns the menu.",
          "minimum": 1,
          "type": "integer"
        },
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that\naccepts it.",
          "type": "string"
        },
        "window_id": {
          "description": "Window ID from list_windows whose menu is invoked.",
          "minimum": 1,
          "type": "integer"
        }
      },
      "required": [
        "pid",
        "window_id",
        "path"
      ],
      "type": "object"
    }
  },
  {
    "name": "get_screen_size",
    "description": "Return the size of the main display in physical pixels plus its display scale factor. On Windows, screenshots and pixel clicks use this same physical-pixel coordinate space. Requires no special permissions.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "session": {
          "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it.",
          "type": "string"
        }
      },
      "type": "object"
    }
  }
];
