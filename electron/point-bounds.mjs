const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const capOf = height => Math.floor(height * 0.6);

export function cardBounds({ spot, rect, area, scale, marked }, dip) {
  // The monitor origin need not share the scale of the clicked pixel.
  const xAt = x => dip.x + Math.round((x - spot.x) / scale);
  const yAt = y => dip.y + Math.round((y - spot.y) / scale);
  const left = xAt(area.x);
  const top = yAt(area.y);
  const right = left + Math.floor(area.width / scale);
  const bottom = top + Math.floor(area.height / scale);
  const width = Math.min(512, right - left);
  const cap = capOf(bottom - top);
  if (!marked) {
    const alignRight = right - dip.x < 320 && dip.x - left > right - dip.x;
    const above = bottom - dip.y < 240 && dip.y - top > bottom - dip.y;
    const w = Math.min(width, (alignRight ? dip.x - left : right - dip.x) + 40);
    const height = Math.min(cap, (above ? dip.y - top : bottom - dip.y) + 36);
    // Only the shadow extends past the monitor edge.
    return { above, right: alignRight, bounds: {
      x: dip.x - (alignRight ? w - 20 : 20), y: dip.y - (above ? height - 24 : 12), width: w, height,
    } };
  }
  const start = yAt(rect.y);
  const end = yAt(rect.y + rect.height);
  const roomBelow = bottom - end;
  const roomAbove = start - top;
  {
    const up = spot.y <= rect.y;
    const alignRight = spot.x > rect.x;
    const x = clamp(dip.x - (alignRight ? width - 20 : 20), left, right - width);
    const room = up ? roomAbove : roomBelow;
    const height = Math.min(cap, Math.max(240, room));
    if (room >= height) {
      return { above: up, right: alignRight, bounds: { x, y: up ? start - height : end, width, height } };
    }
    const low = xAt(rect.x);
    const high = xAt(rect.x + rect.width);
    const side = alignRight ? right - high : low - left;
    if (side >= width) {
      return { above: !up, right: !alignRight, bounds: { x: alignRight ? high : low - width,
        y: clamp(up ? start : end - cap, top, bottom - cap), width, height: cap } };
    }
    const opposite = up ? roomBelow : roomAbove;
    const outside = opposite >= height;
    const anchor = outside ? (up ? end : start) : dip.y;
    return { above: !up, right: alignRight, bounds: { x, y: clamp(up ? anchor : anchor - height, top, bottom - height), width, height } };
  }
}

// The window takes the whole cap while it is still hidden, so a growing answer never resizes it on screen.
export function cardRoom({ x, y, width, height }, above, area) {
  const tall = Math.max(height, capOf(area.height));
  const low = Math.min(y, area.y);
  const high = Math.max(y + height, area.y + area.height);
  const top = clamp(above ? y + height - tall : y, low, high - tall);
  return { bounds: { x, y: top, width, height: tall }, shift: above ? top + tall - y - height : y - top };
}
