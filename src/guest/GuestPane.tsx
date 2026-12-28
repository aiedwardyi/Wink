import { Activity, Globe, Images, Maximize2, Minimize2, PanelRightClose, X } from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import type { VisitorState } from "../../shared/visitors";
import { ResizeEdge } from "@/components/ResizeEdge";
import { usePaneWidth } from "@/lib/pane-width";
import { useTabSlide } from "@/lib/use-tab-slide";
import type { Door } from "./door";
import type { Feed } from "./feed";
import { GuestMedia } from "./GuestMedia";
import type { PageTab } from "./pages";
import type { Plan } from "./plan-steps";
import { PlanView } from "./PlanView";
import type { Room } from "./room";
import type { Shown } from "./Viewer";
import { say, times } from "./words";
import "../components/VerifyWatch.css";
import "../components/ShowPane.css";
import "../components/PaneTray.css";
import "./pane.css";

const narrow = matchMedia("(max-width: 767px)");
const watch = (change: () => void) => {
  narrow.addEventListener("change", change);
  return () => narrow.removeEventListener("change", change);
};

interface Props {
  room: Room;
  door: Door;
  feed: Feed;
  state: VisitorState;
  plan?: Plan | null;
  onShow: (shown: Shown) => void;
  tab: string;
  pages: PageTab[];
  remove: (id: string) => void;
  select: (tab: string) => void;
  close: () => void;
  closing: boolean;
  closed: () => void;
}

export default function GuestPane({ room, door, feed, state, plan, onShow, tab, select, close, closing, closed, pages, remove }: Props) {
  const pane = useRef<HTMLElement>(null);
  const phone = useSyncExternalStore(watch, () => narrow.matches);
  const [width, setWidth] = usePaneWidth();
  const [maximized, setMaximized] = useState(false);
  const expanded = maximized && !phone;
  const tabs = [
    ...(state.media ? [{ key: "media", name: say("media"), icon: Images }] : []),
    ...pages.map((page) => ({ key: page.id, name: page.name, icon: Globe })),
    ...(plan ? [{ key: "plan", name: say("plan"), icon: Activity }] : []),
  ];
  const active = tabs.find((each) => each.key === tab) ?? tabs[0]!;
  const order = tabs.map((each) => each.key).join();
  const at = tabs.indexOf(active);
  const kept = (key: string) => key === active.key ? undefined : tabs.findIndex((each) => each.key === key) - at;
  const size = say(expanded ? "restore" : "maximize");

  useTabSlide(pane, phone && !closing ? JSON.stringify([order, active.key]) : null, (step) => {
    const page = pane.current?.querySelector<HTMLElement>(":scope > .verify-watch-frame:not([data-kept])");
    if (!page) return;
    const tab = tabs[at + step];
    const next = pane.current?.querySelector<HTMLElement>(`:scope > [data-kept="${step}"]`);
    return tab ? { page, next, open: () => select(tab.key) } : { page };
  });

  useLayoutEffect(() => {
    const chat = document.querySelector<HTMLElement>(".room");
    if (!chat || (!expanded && !phone)) return;
    chat.inert = true;
    return () => { chat.inert = false; };
  }, [phone, expanded]);
  useLayoutEffect(() => {
    pane.current?.querySelector<HTMLElement>('[data-pane-tab] [aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active.key, order, phone]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || closing || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (expanded) setMaximized(false);
      else close();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [expanded, close, closing]);

  const strip = (
    <div role="tablist" data-no-swipe aria-orientation={phone ? "horizontal" : "vertical"} className={phone ? "show-pane-tabs" : "pane-rail"} onKeyDown={(event) => {
      const step = event.key === (phone ? "ArrowRight" : "ArrowDown") ? 1 : event.key === (phone ? "ArrowLeft" : "ArrowUp") ? -1 : 0;
      const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      const at = items.indexOf(event.target as HTMLButtonElement);
      if (at < 0 || (!step && event.key !== "Home" && event.key !== "End")) return;
      event.preventDefault();
      items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (at + step + items.length) % items.length]!.focus();
    }}>
      {tabs.map(({ key, name, icon: Icon }, i) => (
        <Fragment key={key}>
          {!phone && key === "plan" && i > 0 && <i aria-hidden className="pane-rail-rule" />}
          <div data-pane-tab={key} className={phone ? "show-pane-tab" : "pane-rail-item"} data-selected={key === active.key || undefined}>
            <button type="button" role="tab" aria-selected={key === active.key} title={name} onClick={() => select(key)}>
              <Icon size={phone ? 13 : 17} aria-hidden /><span className={phone ? undefined : "sr"}>{name}</span>
            </button>
            {Icon === Globe && <button type="button" className="show-pane-tab-close" aria-label={say("closeTab", { name })} onClick={() => remove(key)}><X size={phone ? 12 : 10} /></button>}
          </div>
        </Fragment>
      ))}
    </div>
  );
  return (
    <aside ref={pane} className="verify-watch show-pane" data-side-panel data-wide data-rail={!phone || undefined}
      data-tab={active.key === "plan" ? "activity" : active.key} data-closing={closing || undefined} inert={closing}
      onAnimationEnd={(event) => { if (event.target === event.currentTarget && closing) closed(); }}
      style={{ "--pane-width": width ? `${width}px` : undefined } as CSSProperties}>
      {!phone && !expanded && !closing && <ResizeEdge pane={pane} width={width} onWidth={setWidth} label={say("resize")} />}
      <div className="show-pane-head">
        {phone ? <div className="show-pane-row">{strip}</div> : <span className="pane-rail-title"><active.icon size={16} aria-hidden /><span>{active.name}</span></span>}
        <span className="verify-watch-grow" />
        <span className="show-pane-holder">
          {!phone && <button type="button" className="verify-watch-icon" title={size} aria-label={size} onClick={() => setMaximized(!maximized)}>{expanded ? <Minimize2 size={18} /> : <Maximize2 size={18} />}</button>}
          <button type="button" className="verify-watch-icon" title={say("close")} aria-label={say("close")} onClick={close}>{phone ? <X size={18} /> : <PanelRightClose size={18} />}</button>
        </span>
      </div>
      {state.media && (
        <div className="verify-watch-frame show-media" data-show-media data-maximized={expanded || undefined} data-kept={kept("media")} inert={active.key !== "media"}>
          <GuestMedia {...{ room, door, feed, onShow }} />
        </div>
      )}
      {pages.map((page) => (
        <div key={page.id} className="verify-watch-frame show-frame" data-maximized={expanded || undefined} data-kept={kept(page.id)} inert={active.key !== page.id}>
          <Page door={door} page={page} state={state} />
        </div>
      ))}
      {plan && (
        <div className="verify-watch-frame show-workers" data-maximized={expanded || undefined} data-kept={kept("plan")} inert={active.key !== "plan"}>
          <div className="group-activity"><PlanView plan={plan} state={state} pictures={room.pictures} /></div>
        </div>
      )}
      {!phone && strip}
    </aside>
  );
}

const updated = times({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function Page({ door, page, state }: { door: Door; page: PageTab; state: VisitorState }) {
  const site = page.site;
  const copy = site && state.previews?.find((each) => each.line === site.line && each.href === site.href);
  const id = site ? copy?.id : page.id;
  const ready = id && (!id.startsWith("copy-") || copy?.at);
  if (!ready) return <div className="show-stage" data-ready><p role="status">{say(copy?.preparing ? "preparing" : "previewUnavailable")}</p></div>;
  return <Frame key={id + "/" + copy?.at} id={id} name={page.name} at={copy?.at} door={door} />;
}

function Frame({ door, name, id, at }: { door: Door; name: string; id: string; at?: number }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let gone = false;
    door.page(id).then((url) => gone || setSrc(url), () => gone || setSrc(""));
    return () => void (gone = true);
  }, [door, id]);
  return (
    <div className="show-stage" data-ready>
      {src && at && <time dateTime={new Date(at).toISOString()}>{say("updated", { time: updated.format(at) })}</time>}
      {src && <iframe sandbox={at ? "" : "allow-scripts"} referrerPolicy="no-referrer" title={name} src={src} />}
      {src === "" && <p role="status">{say("previewUnavailable")}</p>}
    </div>
  );
}
