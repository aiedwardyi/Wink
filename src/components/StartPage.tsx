import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ArrowRight, Check, X } from "lucide-react";

import { reducedMotion } from "@/lib/reduced-motion";
import { useSkin } from "@/lib/skins";
import { START_LINES, type StartFlow, type StartLine } from "@/lib/start-flow";
import { spotOf } from "@/scenes/start-page/spot";
import { ProviderBrandMark } from "./ProviderIcons";
import type { startWords } from "./start-words";
import type { StartGlass } from "./use-start-glass";
import "./StartPage.css";

const DIAL = ["claudeAgent", "codex", "geminiAgent", "grok", "museAgent"];
const COUNT = START_LINES.length;
const vars = (style: CSSProperties & Record<`--${string}`, number>) => style;

type Props = {
  glass: StartGlass;
  words: ReturnType<typeof startWords>;
  /** What was started before, when the page stands over a chat. */
  flow?: StartFlow;
  /** The way in: the lines fold away while the picture is flown through. */
  leaving: boolean;
  /** Lines whose words and film are the phone's own. */
  handheld: ReadonlySet<StartLine>;
  /** Nobody sees the page: another view or a dialog is over it. */
  covered: boolean;
  busy: boolean;
  day: ReactNode;
  footer: ReactNode;
  /** Import Memory, once it was opened: folded away it keeps what was pasted. */
  memory: ReactNode;
  importing: boolean;
  onShow: (line: StartLine) => void;
  onStart: (line: StartLine, keyboard: boolean) => void;
  onClose: () => void;
};

/** A graphics card stands still for up to 0.2 s at every kind of paint it has never drawn. What a press brings is painted once, unseen, while the page opens. */
function Rehearsal() {
  const [over, setOver] = useState(reducedMotion);
  return over ? null : (
    <div className="start-rehearsal" aria-hidden onAnimationEnd={(event) => { if (event.target === event.currentTarget) setOver(true); }}>
      <i className="start-go">Ab<ArrowRight size={16} strokeWidth={2.4} /></i>
      <b>Ab</b>
      <i className="start-btn" style={{ borderRadius: 0 }}>Ab</i>
      <div className="start-step"><div className="start-told">
        <h3>Ab</h3>
        <p>Ab</p>
        <div className="start-btns"><i className="start-btn">Ab</i><i className="start-btn quiet">Ab</i></div>
      </div></div>
    </div>
  );
}

export function StartPage({ glass, words, flow, leaving, handheld, covered, busy, day, footer, memory, importing, onShow, onStart, onClose }: Props) {
  const skin = useSkin();
  const root = useRef<HTMLElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const marks = useRef<HTMLDivElement>(null);
  const home = useRef<HTMLDivElement>(null);
  const measure = useRef(() => {});
  const touch = useRef(false);
  const left = flow && START_LINES.indexOf(flow.line);
  const [at, setAt] = useState(left ?? 0);
  const [picked, setPicked] = useState(left);
  // How long until the lit line's own time begins; nothing once somebody took over.
  const [rest, setRest] = useState(flow ? undefined : 0);
  // The first words of the chat take its date along; the picture must not hop on its way in.
  const [date] = useState(day);

  const away = covered || importing;
  /** The line somebody came from and has not finished. */
  const leads = (line: StartLine) => flow?.line === line && !flow.done.includes(line);

  const said = (line: StartLine) => words.lines[!handheld.has(line) ? line : line === "phone" ? "fetch" : line === "point" ? "photo" : line];

  useLayoutEffect(() => {
    const transcript = root.current?.closest<HTMLElement>("[data-orbit-transcript]");
    if (!root.current || !transcript) return;
    const page = root.current;
    // The page lies over the transcript, not in it: the transcript would cut the glass off.
    const cover = () => {
      // The slim line comes on the way in and takes its room from the chat; the picture in flight must not hop.
      if (page.hasAttribute("data-leaving")) return;
      page.style.height = `${transcript.clientHeight}px`;
      measure.current();
    };
    // Speaks before the first picture. Read here, the height would lay the whole chat out once more.
    const sizes = new ResizeObserver(cover);
    sizes.observe(transcript);
    if (card.current) sizes.observe(card.current);
    return () => sizes.disconnect();
  }, []);

  useEffect(() => {
    const [page, chat] = [root.current, root.current?.closest("main")];
    if (!page || !chat || !home.current || !marks.current) return;
    const stage = glass.stage(chat, [...marks.current.querySelectorAll("svg")]);
    glass.hear((room, wait) => {
      setAt(room);
      setRest((now) => now === undefined ? now : wait);
    });
    stage.home(home.current);
    measure.current = () => {
      const [C, A, T, c, l] = [chat, page.offsetParent, page.closest("[data-orbit-transcript]"), card.current, list.current].map((each) => each?.getBoundingClientRect());
      if (!C?.width || !A || !T || !c || !l) return;
      // As large as the whole chat, from inside the transcript.
      Object.assign(stage.layer.style, { left: `${C.left - A.left}px`, top: `${C.top - A.top}px`, width: `${C.width}px`, height: `${C.height}px` });
      stage.place(spotOf(C, T, c, l));
    };
    measure.current();
    if (left !== undefined) stage.stand(left);
    return () => {
      measure.current = () => {};
      glass.hear(null);
    };
    // Where the page opened is where it stands from then on.
  }, [glass]);

  const drawnSkin = useRef(skin);
  useEffect(() => {
    if (drawnSkin.current === skin) return;
    drawnSkin.current = skin;
    glass.now()?.skin();
  }, [skin]);

  useEffect(() => {
    glass.now()?.layer.toggleAttribute("data-covered", away);
  }, [away, glass]);

  // Whoever came back by keyboard goes on from the line they left.
  useLayoutEffect(() => {
    if (left !== undefined && document.activeElement?.matches("[data-start-bar] :focus-visible")) step(0);
  }, []);
  useEffect(() => {
    if (away) return;
    // The message box has the focus when the page opens. Empty, it leaves the arrow keys to the page over it.
    const fromBox = (event: globalThis.KeyboardEvent) => {
      const box = event.target;
      if (box === document.body || box instanceof HTMLTextAreaElement && box.matches("[data-orbit-composer]") && !box.value) keys(event);
    };
    window.addEventListener("keydown", fromBox, true);
    return () => window.removeEventListener("keydown", fromBox, true);
  }, [away, at]);

  const show = (index: number) => {
    setPicked(index);
    setAt(index);
    setRest(undefined);
    onShow(START_LINES[index]);
    glass.now()?.show(index);
  };
  const step = (by: number) => {
    const rows = root.current?.querySelectorAll<HTMLElement>("[data-start-line]");
    const focused = [...rows ?? []].findIndex((row) => row === document.activeElement);
    rows?.[((focused < 0 ? at : focused) + by + COUNT) % COUNT].focus({ preventScroll: true });
  };
  const keys = (event: KeyboardEvent | globalThis.KeyboardEvent) => {
    const by = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!by || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    step(by);
  };
  const press = (index: number, event: MouseEvent) => {
    if (touch.current && event.detail > 0 && picked !== index) show(index);
    else onStart(START_LINES[index], event.detail === 0);
  };

  // On a phone the picture stands above the lines, on a PC beside them.
  const onPicture = (event: MouseEvent) => {
    const box = list.current?.getBoundingClientRect();
    return Boolean(box && event.target === card.current && (event.clientX > box.right + 20 || event.clientY < box.top));
  };

  return (
    <section
      ref={root}
      data-start-card=""
      data-covered={away || undefined}
      className="start-page"
      aria-label={words.title}
      aria-live="off"
      aria-busy={busy || undefined}
      data-over={flow && !leaving || undefined}
      data-leaving={leaving || undefined}
      onScroll={() => measure.current()}
      onWheel={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
      onTouchMove={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div ref={home} className="contents" />
      {date}
      {memory && <div className="start-memory" hidden={!importing}>{memory}</div>}
      <div
        ref={card}
        hidden={importing}
        className="start-card"
        onPointerDown={(event) => {
          touch.current = event.pointerType === "touch";
          // The picture a press began on stays until its click.
          if (!touch.current && picked !== at && onPicture(event)) show(at);
        }}
        onPointerMove={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          event.currentTarget.style.cursor = onPicture(event) ? "pointer" : "";
          glass.now()?.tilt(((event.clientX - box.left) / box.width - 0.5) * 2, ((event.clientY - box.top) / box.height - 0.5) * 2);
        }}
        onPointerLeave={() => glass.now()?.tilt(0, 0)}
        onClick={(event) => { if (onPicture(event)) press(at, event); }}
      >
        <div ref={list} className="start-list">
          <h2>{words.title}</h2>
          <p key={at} className="start-what">{said(START_LINES[at]).see}</p>
          <div className="start-rows" style={vars({ "--at": at })} onKeyDown={keys}>
            <i className="start-fill">{rest !== undefined && !reducedMotion() && <b key={at} style={{ animationDelay: `${rest}ms` }} />}</i>
            {START_LINES.map((line, index) => (
              <button
                key={line}
                type="button"
                data-start-line={line}
                data-on={at === index || undefined}
                data-picked={picked === index && at === index || undefined}
                data-left={leads(line) || undefined}
                style={vars({ "--from": at - index, "--off": Math.abs(at - index) })}
                aria-description={said(line).see}
                onPointerOver={(event) => { if (event.pointerType === "mouse" && !event.relatedTarget && picked !== index) show(index); }}
                onPointerMove={(event) => { if (event.pointerType === "mouse" && (event.movementX || event.movementY) && picked !== index) show(index); }}
                onFocus={(event) => { if (picked !== index && event.currentTarget.matches(":focus-visible")) show(index); }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  if (!event.repeat) onStart(line, true);
                }}
                onClick={(event) => { event.stopPropagation(); press(index, event); }}
              >
                <span>{said(line).line}</span>
                {flow?.done.includes(line) && <Check className="start-did" size={15} strokeWidth={2.6} aria-hidden />}
                <i className="start-go" aria-hidden={!leads(line)}><span>{leads(line) ? words.goOn : words.start}</span><ArrowRight size={16} strokeWidth={2.4} aria-hidden /></i>
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="start-x" aria-label={words.close} onClick={(event) => {
          if (event.detail === 0) root.current?.closest("main")?.querySelector<HTMLElement>("[data-orbit-composer]")?.focus();
          onClose();
        }}><X size={18} /></button>
      </div>
      {!importing && footer}
      <Rehearsal />
      <div ref={marks} hidden>{DIAL.map((kind) => <ProviderBrandMark key={kind} driverKind={kind} />)}</div>
    </section>
  );
}
