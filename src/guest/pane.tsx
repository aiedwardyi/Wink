import { PanelRightOpen } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { Door } from "./door";
import type { Feed } from "./feed";
import type { PageTab } from "./pages";
import { planOf } from "./plan-steps";
import type { Room } from "./room";
import type { Shown } from "./Viewer";
import { say } from "./words";

const GuestPane = lazy(() => import("./GuestPane"));

export function useGuestPane(room: Room, door: Door, feed: Feed, onShow: (shown: Shown) => void) {
  const { state } = feed;
  const plan = useMemo(() => state?.plans && planOf(state), [state]);
  const [opened, setOpened] = useState<PageTab[]>([]);
  const pages = opened.filter((page) => !feed.deleted?.has(page.id));
  const available = Boolean(state?.media || plan || pages.length);
  const [open, setOpen] = useState(() => Boolean(history.state?.guestPane));
  const [closing, setClosing] = useState(false);
  const [tab, select] = useState("media");
  const close = () => {
    if (history.state?.guestPane) history.back();
    else setOpen(false);
  };
  useEffect(() => {
    const back = () => {
      if (history.state?.guestPane || history.state?.picture) return;
      if (open && !matchMedia("(prefers-reduced-motion: reduce)").matches) setClosing(true);
      setOpen(false);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, [open]);
  useEffect(() => {
    if (open && state && !available) close();
  }, [open, state, available]);
  const show = useCallback(() => {
    if (!history.state?.guestPane) history.pushState({ guestPane: true }, "");
    setClosing(false);
    setOpen(true);
  }, []);
  const openPage = useCallback((file: PageTab) => {
    setOpened((held) => held.some((page) => page.id === file.id) ? held : [...held, file]);
    select(file.id);
    show();
  }, [show]);
  const remove = (id: string) => setOpened((held) => held.filter((page) => page.id !== id));
  const button = available && !open && (
    <button type="button" className="icon" data-show-pane-button aria-label={say("pane")} title={say("pane")} onClick={show}>
      <PanelRightOpen size={18} aria-hidden />
    </button>
  );
  const pane = available && state && (open || closing) && (
    <Suspense fallback={null}>
      <GuestPane {...{ room, door, feed, state, plan, onShow, tab, select, close, closing, pages, remove }} closed={() => setClosing(false)} />
    </Suspense>
  );
  return { button, pane, openPage };
}
