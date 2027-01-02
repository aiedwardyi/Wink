// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

import { slidePage } from "./swipe-motion";

it.each(["", "transform", "auto"])("writes the page's own style before every slide and leaves it as it was (%j)", (willChange) => {
  const page = document.createElement("div");
  page.style.willChange = willChange;
  const writes = new MutationObserver(() => undefined);
  writes.observe(page, { attributes: true, attributeFilter: ["style"] });
  const fresh: boolean[] = [];
  page.animate = vi.fn(() => {
    fresh.push(writes.takeRecords().length > 0);
    return new Animation();
  });

  slidePage(page, 32, 0, 0);
  slidePage(page, 32, 0, 0);

  expect(fresh, "a page kept behind a picture would come back dead to touch").toEqual([true, true]);
  expect(page.style.willChange).toBe(willChange);
});
