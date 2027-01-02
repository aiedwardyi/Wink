import { ArrowUp, FileText, Paperclip, X } from "lucide-react";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { VISITOR_TEXT_MAX } from "../../shared/visitors";
import { composerEnterIntent, isHangul } from "@/lib/composer-enter";
import { BoxGlow, useBlobUrl } from "./parts";
import { PICKS, takeFiles, type OutFile, type Room } from "./room";
import { followDraft, type GuestLink, keepDraft, readDraft } from "./seat";
import { say } from "./words";

export interface ComposerHandle { add: (files: File[]) => void; back: (words: string, lost: string[]) => void }

const touch = () => matchMedia("(pointer: coarse)").matches;

function Held({ file, onRemove }: { file: OutFile; onRemove: () => void }) {
  const url = useBlobUrl(file.type.startsWith("image/") ? file.blob : undefined);
  return (
    <li>
      {url ? <img src={url} alt={file.name} /> : <span className="held-file"><FileText size={20} aria-hidden /><small>{file.name}</small></span>}
      <button type="button" aria-label={say("remove", { name: file.name })} onClick={onRemove}><X size={13} aria-hidden /></button>
    </li>
  );
}

export function Composer({ ref, room, link }: { ref: Ref<ComposerHandle>; room: Room; link: GuestLink }) {
  const [draft] = useState(() => readDraft(link));
  const [text, setText] = useState(draft);
  const [files, setFiles] = useState<OutFile[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const ime = useRef({ composing: false, justEnded: false, hangul: false });

  const add = (fresh: File[]) => {
    const taken = takeFiles(files, fresh);
    setFiles(taken.files);
    setProblem(taken.problem ? say(taken.problem.key, taken.problem) : null);
    box.current?.focus({ preventScroll: true });
  };
  const names = useRef<string[]>([]);
  const back = (words: string, lost: string[]) => {
    names.current.push(...lost);
    box.current!.value = [words, box.current!.value].filter(Boolean).join("\n");
    setText(box.current!.value);
    setProblem(say("lost", { names: names.current.join(", ") }));
  };
  useImperativeHandle(ref, () => ({ add, back }));
  useEffect(() => followDraft(link, (before, after) => {
    const field = box.current!;
    if (ime.current.composing || field.value !== before) return;
    field.value = after;
    setText(after);
    if (!after && names.current.length) {
      names.current = [];
      setProblem(null);
    }
  }), [link]);
  useEffect(() => {
    if (!touch()) box.current?.focus();
  }, []);
  useLayoutEffect(() => {
    const at = box.current!;
    at.style.height = "auto";
    at.style.height = `${at.scrollHeight}px`;
  }, [text]);

  const ready = Boolean(text.trim() || files.length);
  const send = () => {
    if (!ready) return;
    if (text.trim().length > VISITOR_TEXT_MAX) return setProblem(say("tooLong"));
    room.send(text.trim(), files);
    if (readDraft(link) === text) keepDraft(link, "");
    names.current = [];
    box.current!.value = "";
    setText("");
    setFiles([]);
    setProblem(null);
  };

  return (
    <form className="composer" onSubmit={(event) => {
      event.preventDefault();
      send();
    }}>
      <p className="problem" role="alert">{problem}</p>
      <div className="frame" onClick={(event) => event.target === event.currentTarget && box.current?.focus()}>
        <BoxGlow />
        {files.length > 0 && <ul className="held">{files.map((file, i) => <Held key={i} file={file} onRemove={() => setFiles(files.filter((_, at) => at !== i))} />)}</ul>}
        <button type="button" className="icon" aria-label={say("attach")} title={say("attach")} onClick={() => picker.current?.click()}><Paperclip size={19} aria-hidden /></button>
        <input ref={picker} type="file" multiple hidden accept={PICKS} onChange={(event) => {
          add([...event.target.files ?? []]);
          event.target.value = "";
        }} />
        {/* The box keeps its own letters: Safari can redraw between a letter and its event, a box with a value would lose it. */}
        <textarea
          ref={box} rows={1} defaultValue={draft} placeholder={say("box")} aria-label={say("box")} aria-describedby="under"
          onChange={(event) => {
            setText(event.target.value);
            keepDraft(link, event.target.value);
          }}
          onCompositionStart={() => { ime.current = { composing: true, justEnded: false, hangul: false }; }}
          onCompositionEnd={(event) => {
            ime.current = { composing: false, justEnded: true, hangul: isHangul(event.data) };
            setTimeout(() => { ime.current.justEnded = false; }, 0);
          }}
          onKeyDown={(event) => {
            const intent = composerEnterIntent(event, { ...ime.current, touch: touch() });
            if (intent === "send" || intent === "send-after") {
              event.preventDefault();
              send();
            }
          }}
          onPaste={(event) => {
            const pasted = [...event.clipboardData.files];
            if (!pasted.length) return;
            event.preventDefault();
            add(pasted);
          }}
        />
        {/* The box keeps the focus, so a phone's keyboard stays open between two lines. */}
        <button type="submit" className="send" aria-label={say("send")} title={say("send")} disabled={!ready} onPointerDown={(event) => event.preventDefault()}><ArrowUp size={18} aria-hidden /></button>
      </div>
      <p className="under" id="under">{say("under")}</p>
    </form>
  );
}
