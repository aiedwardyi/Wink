import { ArrowDown, Ellipsis, Moon, Sun } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { isVisitorId, type VisitorEnd, type VisitorState } from "../../shared/visitors";
import { holdFollowForTouch, isBottomFollowScroll, scrollToFollowBottom } from "@/lib/bottom-follow";
import { Composer, type ComposerHandle } from "./Composer";
import { Door } from "./door";
import { type Row, rowsOf } from "./feed";
import { DayLine, Line, OutLine, Writing } from "./Line";
import { Mark, WINK_SITE, WebLink } from "./parts";
import { Room, type LinkState, type RoomView } from "./room";
import { backToBox, type GuestLink, onTheme, pickTheme, readTheme, readWaiting, type Seat, unsentKeeper } from "./seat";
import { PictureViewer, type Shown } from "./Viewer";
import { say, waitWords } from "./words";

type Seated = Seat & { key: string; me: { id: string; name: string } };

/** The visible part of the page: a phone's keyboard covers the rest. */
function useScreen() {
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const root = document.documentElement;
    const fit = () => {
      // A pinched page keeps the size it had.
      if (view.scale > 1.01) return;
      root.style.setProperty("--screen", `${view.height}px`);
      root.style.setProperty("--shift", `${view.offsetTop}px`);
      root.toggleAttribute("data-keyboard", window.innerHeight - view.height > 120);
    };
    fit();
    view.addEventListener("resize", fit);
    view.addEventListener("scroll", fit);
    return () => {
      view.removeEventListener("resize", fit);
      view.removeEventListener("scroll", fit);
      root.removeAttribute("data-keyboard");
    };
  }, []);
}

export function RoomPage({ link, seat, onEnd }: { link: GuestLink; seat: Seated; onEnd: (why: VisitorEnd, host: string) => void }) {
  const [room] = useState(() => new Room(new Door(seat.key), seat.me.id, readWaiting(link), unsentKeeper(link)));
  const view = useSyncExternalStore(room.hear, room.now);
  const [shown, setShown] = useState<Shown | null>(null);
  const [dropping, setDropping] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const { state } = view.feed;
  const host = state?.host ?? seat.host;
  const group = state?.group ?? seat.group;
  const me = state?.me ?? seat.me;

  useScreen();
  useEffect(() => room.start(), [room]);
  useEffect(() => backToBox(link, (words, names) => composer.current?.back(words, names)), [link]);
  useEffect(() => {
    if (view.ended) onEnd(view.ended, host);
  }, [view.ended, host, onEnd]);
  useEffect(() => {
    document.title = group;
    return () => void (document.title = "Wink");
  }, [group]);

  const drag = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setDropping(event.type === "dragover");
    if (event.type === "drop") composer.current?.add([...event.dataTransfer.files]);
  };

  return (
    <div className="room" onDragOver={drag} onDragLeave={drag} onDrop={drag}>
      <Header group={group} state={state} me={me} onLeave={() => room.leave()} />
      <main>
        <LinkLine link={view.link} host={host} />
        <Log room={room} view={view} me={me} onShow={setShown} />
        <Composer ref={composer} room={room} link={link} />
      </main>
      {dropping && <div className="drop">{say("drop")}</div>}
      {shown && <PictureViewer shown={shown} room={room} onClose={() => setShown(null)} />}
    </div>
  );
}

function hereLine(state: VisitorState, me: { id: string; name: string }): string {
  const people = state.people.filter((person) => person.id !== me.id).map((person) => (isVisitorId(person.id) ? `${person.name} (${say("guest")})` : person.name));
  const bots = state.bots.length;
  return [...people, `${me.name} (${say("you")})`, ...(bots ? [bots === 1 ? say("ai") : say("ais", { n: bots })] : [])].join(", ");
}

function Header({ group, state, me, onLeave }: { group: string; state: VisitorState | null; me: { id: string; name: string }; onLeave: () => Promise<boolean> }) {
  const theme = useSyncExternalStore(onTheme, readTheme);
  const next = theme === "dark" ? "light" : "dark";
  return (
    <header>
      <WebLink className="home" href={WINK_SITE} label={say("about")}><Mark size={32} /></WebLink>
      <div className="names">
        <h1>{group}</h1>
        <p>{state ? hereLine(state, me) : "\u00a0"}</p>
      </div>
      <button type="button" className="icon" aria-label={say(next)} title={say(next)} onClick={() => pickTheme(next)}>
        {theme === "dark" ? <Sun size={19} aria-hidden /> : <Moon size={19} aria-hidden />}
      </button>
      <Menu onLeave={onLeave} />
    </header>
  );
}

function Menu({ onLeave }: { onLeave: () => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => box.current?.contains(event.target as Node) || setOpen(false);
    const key = (event: KeyboardEvent) => event.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return (
    <div className="menu-host" ref={box}>
      <button type="button" className="icon" aria-label={say("menu")} title={say("menu")} aria-expanded={open} onClick={() => setOpen(!open)}><Ellipsis size={20} aria-hidden /></button>
      {open && (
        <div className="menu">
          <WebLink href={WINK_SITE}>{say("about")}</WebLink>
          <button type="button" onClick={() => {
            setOpen(false);
            setAsking(true);
          }}>{say("leave")}</button>
        </div>
      )}
      {asking && <LeaveAsk onLeave={onLeave} onStay={() => setAsking(false)} />}
    </div>
  );
}

function LeaveAsk({ onLeave, onStay }: { onLeave: () => Promise<boolean>; onStay: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} className="ask" onClose={onStay} aria-labelledby="leave-ask">
      <p id="leave-ask">{say("leaveAsk")}</p>
      <small role="alert">{failed && say("leaveFailed")}</small>
      <div>
        <button type="button" className="button button-quiet" onClick={() => dialog.current?.close()}>{say("stay")}</button>
        <button type="button" className="button button-danger" disabled={busy} onClick={() => {
          setBusy(true);
          setFailed(false);
          void onLeave().then((left) => {
            setBusy(left);
            setFailed(!left);
          });
        }}>{say("leave")}</button>
      </div>
    </dialog>
  );
}

function LinkLine({ link, host }: { link: LinkState; host: string }) {
  return <div className="link-line" role="status">{link !== "live" && <p>{waitWords(link, host)}</p>}</div>;
}

/** Closer to the end than this counts as reading the newest line. */
const NEAR_END = 60;

function Log({ room, view, me, onShow }: { room: Room; view: RoomView; me: { id: string; name: string }; onShow: (shown: Shown) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  // Safari has no scroll anchoring, so the row on top is held by hand in every browser.
  const place = useRef<{ end: boolean; row?: string; top: number }>({ end: true, top: 0 });
  const [end, setEnd] = useState(true);
  const [seen, setSeen] = useState(0);
  // A screen reader hears what comes in, not what was there before.
  const [heard, setHeard] = useState(false);
  const { state, lines } = view.feed;
  const rows = rowsOf(view.feed, view.out, room.rows);
  const last = lines[lines.length - 1]?.seq ?? 0;

  const hold = () => {
    const at = box.current;
    if (!at) return;
    if (place.current.end) return void scrollToFollowBottom(at);
    const row = place.current.row && [...inside.current!.children].find((each) => (each as HTMLElement).dataset.row === place.current.row);
    if (row) at.scrollTop += row.getBoundingClientRect().top - at.getBoundingClientRect().top - place.current.top;
  };
  const note = () => {
    const at = box.current!;
    const top = at.getBoundingClientRect().top;
    const atEnd = at.scrollHeight - at.scrollTop - at.clientHeight < NEAR_END;
    const row = [...inside.current!.children].find((each) => (each as HTMLElement).dataset.row && each.getBoundingClientRect().bottom > top) as HTMLElement | undefined;
    place.current = { end: atEnd, row: row?.dataset.row, top: row ? row.getBoundingClientRect().top - top : 0 };
    setEnd(atEnd);
    if (at.scrollTop < 600) void room.loadOlder();
  };

  useLayoutEffect(hold);
  useEffect(() => {
    const watch = new ResizeObserver(hold);
    watch.observe(box.current!);
    watch.observe(inside.current!);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    if (end) setSeen(last);
  }, [end, last]);
  useEffect(() => setHeard(Boolean(state)), [state]);
  // A screen the first page does not fill has nothing to scroll.
  useEffect(() => {
    const at = box.current!;
    if (view.feed.more && at.scrollHeight <= at.clientHeight) void room.loadOlder();
  }, [room, view.feed.more, lines.length]);
  const wrote = view.out[view.out.length - 1]?.sendId;
  useLayoutEffect(() => {
    if (!wrote) return;
    place.current.end = true;
    hold();
    setEnd(true);
  }, [wrote]);

  const jumpToLatest = () => {
    place.current.end = true;
    box.current!.scrollTo({ top: box.current!.scrollHeight, behavior: "smooth" });
  };

  const draw = (row: Row) => row.kind === "day" ? <DayLine key={row.key} row={row.key} at={row.at} />
    : row.kind === "out" ? <OutLine key={row.key} item={row.item} link={view.link} room={room} />
    : <Line key={row.key} row={row} state={state} room={room} onShow={onShow} />;
  return (
    <div className="log-host">
      <div className="log" ref={box} onScroll={(event) => isBottomFollowScroll(event.nativeEvent) || note()} onTouchStart={(event) => holdFollowForTouch(event.currentTarget, event.nativeEvent, note)} tabIndex={0} role="log" aria-live={heard ? "polite" : "off"} aria-busy={view.older} aria-label={say("chat")}>
        <div className="rows" ref={inside}>
          {state && !view.feed.more && <p className="start" data-row="start">{rows.length ? say("start") : say("empty", { me: me.name })}</p>}
          {rows.map(draw)}
          {state && view.link === "live" && <Writing state={state} room={room} />}
        </div>
      </div>
      {!end && (
        <button type="button" className="latest" onClick={jumpToLatest}><ArrowDown size={15} aria-hidden />{say(last > seen ? "fresh" : "latest")}</button>
      )}
    </div>
  );
}
