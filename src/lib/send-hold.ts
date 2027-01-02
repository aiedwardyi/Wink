import type React from "react";

const SEND_HOLD_MS = 500;
const SEND_HOLD_SLOP = 10;
const SEND_SPOT = 44;

let press: { x: number; y: number; timer: ReturnType<typeof setTimeout> } | null = null;
let sent: { x: number; y: number; at: number } | null = null;
let guardUntil = 0;
let guarding = false;

function cancelPress(): void {
  if (press) clearTimeout(press.timer);
  press = null;
}

// The sent box unmounts Send under the finger, so the hold's own contextmenu
// and click land on whatever is there now: swallow them until the next touch.
function swallowTail(e: MouseEvent): void {
  if (Date.now() >= guardUntil && !(sent && e.detail > 1)) {
    sent = null;
    return;
  }
  e.preventDefault();
  e.stopPropagation();
}

// Stop, Call or a call's End now stands where Send was. A mouse counts its quick clicks in `detail`,
// an iPhone calls every tap a first one: a finger back on the spot this soon is still tapping Send.
function nextTouch(e: TouchEvent): void {
  const again = sent && e.timeStamp - sent.at < SEND_HOLD_MS && Math.hypot(e.touches[0]!.clientX - sent.x, e.touches[0]!.clientY - sent.y) < SEND_SPOT;
  sent = again ? { ...sent!, at: e.timeStamp } : null;
  guardUntil = again ? Date.now() + 2 * SEND_HOLD_MS : 0;
}

function watchTail(): void {
  if (guarding) return;
  guarding = true;
  document.addEventListener("contextmenu", swallowTail, true);
  document.addEventListener("click", swallowTail, true);
  document.addEventListener("touchstart", nextTouch, true);
}

/** Send button props: a tap sends now, a still one-finger hold sends after the running turn. */
export function holdToSendAfter(send: (after: boolean) => void) {
  return {
    onTouchStart: (e: React.TouchEvent<HTMLElement>) => {
      guardUntil = 0;
      cancelPress();
      const touch = e.touches[0];
      if (!touch || e.touches.length > 1) return;
      press = {
        x: touch.clientX,
        y: touch.clientY,
        timer: setTimeout(() => {
          press = null;
          guardUntil = Date.now() + 2 * SEND_HOLD_MS;
          watchTail();
          send(true);
        }, SEND_HOLD_MS),
      };
    },
    onTouchMove: (e: React.TouchEvent<HTMLElement>) => {
      const touch = e.touches[0];
      if (press && (!touch || Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > SEND_HOLD_SLOP)) cancelPress();
    },
    onTouchEnd: cancelPress,
    onTouchCancel: cancelPress,
    onClick: (e: React.MouseEvent<HTMLElement>) => {
      sent = { x: e.clientX, y: e.clientY, at: e.timeStamp };
      watchTail();
      send(false);
    },
    onContextMenu: (e: React.MouseEvent<HTMLElement>) => e.preventDefault(),
  };
}
