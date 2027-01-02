import { RotateCw } from "lucide-react";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { visitorSite, VISITOR_PICTURES, type VisitorFile, type VisitorState } from "../../shared/visitors";
import { botPicture, initials } from "./face";
import { PageLine, Pages } from "./pages";
import type { Pictures, Room } from "./room";
import type { Shown } from "./Viewer";
import { say, WINK_SITE } from "./words";

export const Mark = ({ size, className }: { size: number; className?: string }) =>
  <img className={className} src="/app-icon.svg?v=2" alt="Wink" width={size} height={size} draggable={false} />;

export function WebLink({ href, children, className, label }: { href: string; children: ReactNode; className?: string; label?: string }) {
  const site = visitorSite(href);
  const open = useContext(Pages);
  const line = useContext(PageLine);
  if (site) {
    const { host, pathname } = new URL(site);
    const show = () => open({ id: line + ":" + site, name: host + (pathname === "/" ? "" : pathname), site: { href: site, line } });
    return <a role="button" tabIndex={0} onClick={show} onKeyDown={(event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      show();
    }}>{children}</a>;
  }
  return <a className={className} href={href} target="_blank" rel="noopener noreferrer" aria-label={label} title={label}>{children}</a>;
}

/** The outline that turns around a box in use, as around the chat box in the app. */
export const BoxGlow = () => <span className="box-glow" aria-hidden="true"><span /></span>;

export function WinkCard() {
  return (
    <aside className="wink-card">
      <p>{say("wink")}</p>
      <WebLink href={WINK_SITE}>{say("see")}</WebLink>
    </aside>
  );
}

/** A picture behind the guest's key: its address once it is here, or what went wrong. */
export function usePicture(pictures: Pictures, path: string | undefined, wanted = true) {
  const [found, setFound] = useState<{ path: string; url?: string } | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!path || !wanted) return;
    let gone = false;
    pictures.get(path).then((url) => gone || setFound({ path, url }), () => gone || setFound({ path }));
    return () => void (gone = true);
  }, [pictures, path, wanted, round]);
  const here = found?.path === path ? found : null;
  return { url: here?.url, failed: Boolean(here && !here.url), again: () => { setFound(null); setRound(round + 1); } };
}

/** The address of a file this browser holds itself. */
export function useBlobUrl(blob: Blob | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) return setUrl(undefined);
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [blob]);
  return blob ? url : undefined;
}

export type Speaker = { kind: "bot" | "person"; id: string; name: string };

export function Face({ who, state, pictures, size }: { who: Speaker; state: VisitorState | null; pictures: Pictures; size: number }) {
  const bot = who.kind === "bot" ? state?.bots.find((each) => each.id === who.id) : undefined;
  const photo = bot ? bot.photo : state?.people.find((each) => each.id === who.id)?.photo;
  const { url } = usePicture(pictures, photo && `photo/${encodeURIComponent(who.id)}/${encodeURIComponent(photo)}`);
  if (url) return <img className={who.kind === "bot" ? "face face-bot" : "face"} src={url} alt="" width={size} height={size} draggable={false} />;
  if (who.kind === "bot") return <img className="face-plain" src={botPicture(bot ?? { color: "" })} alt="" width={size} height={size} draggable={false} />;
  return <span className="face face-letters" aria-hidden="true" data-size={size}>{initials(who.name)}</span>;
}

/** True once the element has been near the screen. */
function useNear<T extends Element>() {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || !ref.current) return;
    const watch = new IntersectionObserver((seen) => seen.some((each) => each.isIntersecting) && setNear(true), { rootMargin: "600px" });
    watch.observe(ref.current);
    return () => watch.disconnect();
  }, [near]);
  return [ref, near] as const;
}

const pictures: readonly string[] = VISITOR_PICTURES;
export const isPicture = (file: { type: string; deleted?: true }) => !file.deleted && pictures.includes(file.type);

export function Picture({ file, room, onShow, alt = file.name }: { file: VisitorFile; room: Room; onShow: (shown: Shown) => void; alt?: string }) {
  const [ref, near] = useNear<HTMLButtonElement>();
  const { url, failed, again } = usePicture(room.pictures, `files/${encodeURIComponent(file.id)}`, near);
  return (
    <button ref={ref} type="button" className="picture" aria-label={failed ? say("pictureFailed") : say("picture", { name: alt })} onClick={() => (failed ? again() : url && onShow({ file, url }))}>
      {url ? <img src={url} alt="" draggable={false} /> : failed && <span><RotateCw size={18} aria-hidden />{say("pictureFailed")}</span>}
    </button>
  );
}
