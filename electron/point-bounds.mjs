const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

export function cardBounds({ spot, rect, area, scale }, dip) {
  // The monitor origin need not share the scale of the clicked pixel.
  const xAt = x => dip.x + Math.round((x - spot.x) / scale);
  const yAt = y => dip.y + Math.round((y - spot.y) / scale);
  const left = xAt(area.x);
  const top = yAt(area.y);
  const right = left + Math.floor(area.width / scale);
  const bottom = top + Math.floor(area.height / scale);
  const width = Math.min(512, right - left);
  const cap = Math.floor((bottom - top) * 0.6);
  const wide = rect.width / scale > width;
  const x = clamp((wide ? dip.x - 40 : xAt(rect.x)) - 20, left, right - width);
  const start = yAt(rect.y);
  const end = yAt(rect.y + rect.height);
  const roomBelow = bottom - end;
  const roomAbove = start - top;
  const fallback = Math.max(roomBelow, roomAbove) < Math.min(cap, 300);
  const above = fallback ? dip.y > (top + bottom) / 2 : roomBelow < Math.min(cap, 360) && roomAbove > roomBelow;
  const anchor = fallback ? dip.y + (above ? -18 : 18) : above ? start : end;
  const height = Math.min(cap, Math.max(260, above ? anchor - top : bottom - anchor));
  const y = clamp(above ? anchor - height : anchor, top, bottom - height);
  return { bounds: { x, y, width, height }, above, right: xAt(rect.x) - x > width / 2 };
}
