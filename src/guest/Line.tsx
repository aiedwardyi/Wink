import { Download, FileText, Globe } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { isMedia, type VisitorFile, type VisitorState } from "../../shared/visitors";
import type { Row } from "./feed";
import { besideWords, Markdown, Plain } from "./Markdown";
import { Marks } from "./Marks";
import { PageLine, usePage } from "./pages";
import { Face, isPicture, Picture, useBlobUrl } from "./parts";
import { Player } from "./Player";
import type { LinkState, OutFile, Outgoing, Room } from "./room";
import type { Shown } from "./Viewer";
import { say, times } from "./words";

export const clock = times({ hour: "numeric", minute: "2-digit" });
const day = times({ weekday: "short", month: "short", day: "numeric" });

const midnight = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();

/** As dayLabel in the app. */
export function DayLine({ at, row }: { at: number; row: string }) {
  const ago = Math.round((midnight(new Date()) - midnight(new Date(at))) / 86_400_000);
  return <p className="day" data-row={row}>{ago === 0 ? say("today") : ago === 1 ? say("yesterday") : day.format(at)} {clock.format(at)}</p>;
}

function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function FileCard({ file, room }: { file: VisitorFile; room: Room }) {
  const [failed, setFailed] = useState(false);
  const page = usePage(file);
  if (file.deleted) return <p className="file file-gone">{say("fileGone")}</p>;
  return (
    <button type="button" className="file" aria-label={page ? file.name : say("download", { name: file.name })} onClick={page ?? (() => {
      setFailed(false);
      room.openFile(file.id).then((url) => location.assign(url), () => setFailed(true));
    })}>
      <FileText size={20} aria-hidden />
      <span><b>{file.name}</b><small>{failed ? say("downloadFailed") : size(file.bytes)}</small></span>
      {page ? <Globe size={17} aria-hidden /> : <Download size={17} aria-hidden />}
    </button>
  );
}

export const Line = memo(function Line({ row, state, room, onShow }: { row: Extract<Row, { kind: "line" }>; state: VisitorState | null; room: Room; onShow: (shown: Shown) => void }) {
  const { line, own, named, last } = row;
  const { author } = line;
  const kind = own ? "own" : author.kind === "bot" ? "bot" : "peer";
  const files = useMemo(() => (line.files && kind === "bot" ? besideWords(line.text, line.files) : line.files ?? []), [line, kind]);
  return (
    <article className={`line line-${kind}`} data-row={row.key} data-named={named || undefined}>
      {named && !own && <p className="speaker"><Face who={{ kind: author.kind === "bot" ? "bot" : "person", id: author.id, name: author.name }} state={state} pictures={room.pictures} size={16} />{author.name}{author.kind === "visitor" && <span className="tag">{say("guest")}</span>}</p>}
      {(own || !named) && <span className="sr">{own ? say("you") : author.kind === "visitor" ? `${author.name} (${say("guest")})` : author.name}</span>}
      {(line.text || line.quote) && (
        <div className="bubble">
          {line.quote && <blockquote className="quote"><b>{line.quote.name}</b><span>{line.quote.text}</span></blockquote>}
          {line.text && <PageLine.Provider value={line.id}>{kind === "bot" ? <Markdown text={line.text} files={line.files} room={room} onShow={onShow} /> : <p className="plain"><Plain text={line.text} /></p>}</PageLine.Provider>}
        </div>
      )}
      {files.length > 0 && <div className="files">{files.map((file) => isPicture(file)
        ? <Picture key={file.id} file={file} room={room} onShow={onShow} />
        : isMedia(file) ? <Player key={file.id} file={file} room={room} size={size(file.bytes)}><FileCard file={file} room={room} /></Player>
        : <FileCard key={file.id} file={file} room={room} />)}</div>}
      <Marks lineId={line.id} room={room} />
      {last && <time dateTime={new Date(line.at).toISOString()}>{clock.format(line.at)}</time>}
    </article>
  );
});

function OutPiece({ file }: { file: OutFile }) {
  const picture = isPicture(file) && file.blob;
  const url = useBlobUrl(picture || undefined);
  const bar = <progress value={file.part ?? 0} max={1} aria-label={file.name} />;
  if (picture) return <div className="picture">{url && <img src={url} alt={file.name} />}{bar}</div>;
  return <div className="file"><FileText size={20} aria-hidden /><span><b>{file.name}</b><small>{size(file.bytes)}</small></span>{bar}</div>;
}

export function OutLine({ item, link, room }: { item: Outgoing; link: LinkState; room: Room }) {
  return (
    <article className="line line-own line-out" data-row={item.sendId} data-named>
      <span className="sr">{say("you")}</span>
      {item.text && <div className="bubble"><p className="plain"><Plain text={item.text} /></p></div>}
      {item.files.length > 0 && <div className="files">{item.files.map((file, i) => <OutPiece key={i} file={file} />)}</div>}
      {item.failed
        ? <p className="fate"><button type="button" onClick={() => room.retry(item.sendId)}>{say("failed")}</button><button type="button" onClick={() => room.discard(item.sendId)}>{say("discard")}</button></p>
        : <p className="fate">{link !== "live" ? say(item.files.some((file) => !file.sent) ? "waitingFile" : "waiting") : item.busy ? <><span>{say("busy")}</span><button type="button" onClick={() => room.discard(item.sendId)}>{say("discard")}</button></> : <span className="late">{say("sending")}</span>}</p>}
    </article>
  );
}

export function Writing({ state, room }: { state: VisitorState; room: Room }) {
  const bots = state.working.flatMap((id) => state.bots.find((bot) => bot.id === id) ?? []);
  if (!bots.length) return null;
  const words = say(bots.length === 1 ? "writing" : "writingMany", { names: bots.map((bot) => bot.name).join(say("and")) });
  return (
    <div className="writing" data-row="writing">
      {bots.map((bot) => <span className="ring" key={bot.id}><Face who={{ kind: "bot", id: bot.id, name: bot.name }} state={state} pictures={room.pictures} size={26} /></span>)}
      <span className="shimmer">{words}<span className="sheen" aria-hidden="true"><span>{words}</span></span></span>
    </div>
  );
}
