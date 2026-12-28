import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { VISITOR_NAME_MAX, type VisitorEnd, type VisitorLook } from "../../shared/visitors";
import { doorCode, join, look, newId, untilAnswered, type Wait } from "./door";
import { LanguageSwitch } from "./LanguageSwitch";
import { BoxGlow, Mark, WinkCard } from "./parts";
import { RoomPage } from "./RoomPage";
import { forgetKey, type GuestLink, keepSeat, readLink, readSeat, type Seat } from "./seat";
import { Wave } from "./Wave";
import { locale, onLanguage, otherName, say, waitWords, type WordKey } from "./words";

export function Guest() {
  useSyncExternalStore(onLanguage, () => locale);
  return <><Wave /><Page /></>;
}

function Page() {
  const [link] = useState(() => readLink(location.hash));
  const [seat, setSeat] = useState(() => link && readSeat(link));
  const [ended, setEnded] = useState<VisitorEnd | null>(null);
  if (!link) return <Door title={say("halfLink")}><p className="door-words">{say("halfLink")}</p><WinkCard /></Door>;
  if (ended) return <Ended why={ended} host={seat?.host} onBack={() => setEnded(null)} />;
  if (seat?.key && seat.me) {
    return <RoomPage link={link} seat={{ ...seat, key: seat.key, me: seat.me }} onEnd={(why, host) => {
      forgetKey(link);
      setSeat({ group: seat.group, host });
      setEnded(why);
    }} />;
  }
  return <Invitation link={link} known={seat} onEnded={() => setEnded("link")} onJoined={(joined) => {
    keepSeat(link, joined);
    setSeat(joined);
  }} />;
}

function Door({ title = say("title"), children }: { title?: string; children: React.ReactNode }) {
  useEffect(() => void (document.title = title), [title]);
  return <main className="door"><LanguageSwitch /><Mark className="door-mark" size={64} />{children}</main>;
}

function Ended({ why, host, onBack }: { why: VisitorEnd; host?: string; onBack: () => void }) {
  const words = why === "left" ? say("left") : host ? say("ended", { host }) : say("endedNobody");
  return (
    <Door title={words}>
      <p className="door-words" role="status">{words}</p>
      {why === "left" && <button type="button" className="button" onClick={onBack}>{say("back")}</button>}
      <WinkCard />
    </Door>
  );
}

const REFUSED: Partial<Record<string, WordKey>> = { "name-taken": "nameTaken", "bad-name": "nameBad" };

function Invitation({ link, known, onEnded, onJoined }: { link: GuestLink; known: Seat | null; onEnded: () => void; onJoined: (seat: Seat) => void }) {
  const [room, setRoom] = useState<VisitorLook | null>(null);
  const [name, setName] = useState("");
  const [joining, setJoining] = useState(false);
  const [wait, setWait] = useState<Wait | null>(null);
  const [problem, setProblem] = useState<WordKey | null>(null);
  const [over] = useState(() => new AbortController());
  const [joinId] = useState(newId);

  useEffect(() => {
    untilAnswered(() => look(link), setWait, over.signal).then((found) => {
      setRoom(found);
      setWait(null);
    }, () => over.signal.aborted || onEnded());
    return () => over.abort();
    // Once for the page's one link.
  }, []);

  if (!room) return <Door><p className="door-words" role="status">{wait ? waitWords(wait, known?.host) : say("reach")}</p></Door>;

  const enter = (event: FormEvent) => {
    event.preventDefault();
    const wanted = name.trim();
    if (!wanted || joining) return;
    setJoining(true);
    setProblem(null);
    untilAnswered(() => join(link, wanted, joinId), setWait, over.signal).then(({ key, me, group, host }) => onJoined({ key, me, group, host }), (error) => {
      if (over.signal.aborted) return;
      const refused = REFUSED[doorCode(error)];
      if (!refused) return onEnded();
      setProblem(refused);
      setWait(null);
      setJoining(false);
    });
  };

  return (
    <Door>
      <h1><span>{say("invited", { host: room.host })}</span>{room.group}</h1>
      <form onSubmit={enter}>
        <label htmlFor="name">{say("yourName")}</label>
        <div className="field">
          <input
            id="name" value={name} maxLength={VISITOR_NAME_MAX} autoComplete="name" autoCapitalize="words" spellCheck={false} enterKeyHint="go" readOnly={joining}
            aria-invalid={problem ? true : undefined} aria-describedby={problem ? "name-problem" : "quiet"}
            onChange={(event) => {
              setName(event.target.value);
              setProblem(null);
            }}
          />
          <BoxGlow />
        </div>
        <p id="name-problem" className="problem" role="alert">{problem && say(problem, { name: otherName(name.trim()) })}</p>
        <button type="submit" className="button" disabled={!name.trim() || joining}>{say(joining ? "joining" : "join")}</button>
        <p className="wait" role="status">{joining && wait && waitWords(wait, room.host)}</p>
      </form>
      <p id="quiet" className="quiet">{say("quiet")}</p>
    </Door>
  );
}
