import { useId, useState, type ReactNode } from "react";

import type { CouncilSide, CouncilView } from "../../shared/council";
import { cn } from "@/lib/cn";
import { useI18n, type MessageKey, type Translate } from "@/lib/i18n";
import { revealInChat } from "@/lib/reveal-on-open";
import { OrbitRingFrame } from "./OrbitRing";
import { ProviderBrandMark } from "./ProviderIcons";

type Seat = CouncilView["seats"][number];

const BIG = "text-[24px] leading-[30px] font-bold tracking-[-0.01em] @md/council:text-[28px] @md/council:leading-[34px]";
const BODY = "text-[15px] leading-[22px] text-pretty";
const SMALL = "text-[13px] leading-[18px] font-semibold";

/** What a seat says under its name when its answer is not a plain pick. */
const NOTES: Partial<Record<Seat["state"], MessageKey>> = {
  lookup: "room.seat.lookup", work: "room.seat.work", unclear: "room.seat.unclear",
  failed: "room.seat.failed", limit: "room.seat.limit", stopped: "room.seat.stopped",
};
const BUSY: ReadonlySet<Seat["state"]> = new Set(["asked", "lookup", "work"]);

/** A mark on a disc of the page color, so every brand color stays readable on the card. */
function Disc({ engine = "", busy }: { engine?: string; busy?: boolean }) {
  const disc = (
    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-app">
      <ProviderBrandMark driverKind={engine} size={17} />
    </span>
  );
  return busy ? <OrbitRingFrame style={{ inset: -2, borderRadius: "50%" }}>{disc}</OrbitRingFrame> : disc;
}

function Shimmer({ children }: { children: string }) {
  return (
    <span className="thinking-shimmer block min-w-0 truncate">
      {children}
      <span className="thinking-sheen" data-idle-hide aria-hidden="true"><span className="overflow-x-clip text-ellipsis">{children}</span></span>
    </span>
  );
}

function thinking(names: string[], t: Translate): string {
  return names.length === 1 ? t("room.thinkingOne", { name: names[0]! }) : t("room.thinkingMany", { names: names.slice(0, -1).join(", "), last: names.at(-1)! });
}

export type CouncilCardProps = {
  view: CouncilView;
  /** the question's row, whose find hits may stand in this card */
  questionId?: string;
  /** set while the question still runs on this PC's server */
  live?: { judging?: boolean };
  /** the bot whose answer a jump or a search hit points at */
  opened?: string;
  /** a pressed seat's answer, drawn as the message it is */
  renderAnswer: (rowId: string) => ReactNode;
  /** the name of the model that wrote an answer */
  modelName: (seat: Seat) => string | undefined;
  /** goes to an answer that stands as its own message below the card */
  onJump: (rowId: string) => void;
};

export function CouncilCard({ view, questionId, live, opened, renderAnswer, modelName, onJump }: CouncilCardProps) {
  const { t } = useI18n();
  const below = useId();
  const [open, setOpen] = useState(opened);
  const [pointed, setPointed] = useState(opened);
  if (opened !== pointed) {
    setPointed(opened);
    if (opened) setOpen(opened);
  }
  const { seats, sides, total, percent, decided, tie } = view;
  const answered = seats.filter((seat) => seat.rowId).length;
  const done = decided || tie || (!view.missing && !live);
  const top = sides[0];
  const votes = top?.botIds.length ?? 0;
  const even = tie && sides.length > 1 && sides.every((side) => side.botIds.length === votes);
  const others = tie ? sides : sides.slice(1);
  // the AIs that agree sit together, everyone else a little apart
  const lead = done && top ? seats.filter((seat) => even ? sides.some((side) => side.botIds.includes(seat.botId)) : top.botIds.includes(seat.botId)) : seats;
  const ordered = [...lead, ...seats.filter((seat) => !lead.includes(seat))];
  const reading = seats.find((seat) => seat.botId === open && seat.rowId && !seat.vote?.full);
  const waiting = seats.filter((seat) => seat.state === "asked").map((seat) => seat.name);
  const marks = (side: CouncilSide) => seats.filter((seat) => side.botIds.includes(seat.botId));
  // five in one row on a phone need every pixel
  const five = seats.length === 5;
  const columns = seats.length > 5 ? Math.ceil(seats.length / 2) : seats.length;
  const share = done && votes > 0 && total > 1;

  return (
    <section data-council data-find-for={questionId} aria-label={t("room.verdict")} className="council-surface @container/council w-full max-w-[42rem] min-w-0 rounded-[18px] px-5 pt-4 pb-5 text-ink [overflow-wrap:anywhere]">
      <div className={cn(SMALL, "flex justify-between gap-4")}>
        <span className="text-accent-text">{t("room.verdict")}</span>
        {share && <span className="tabular-nums">{t(even ? "room.votesEach" : "room.votesAgree", { count: votes, total })}</span>}
      </div>
      <div className="mt-0.5 flow-root">
        {share && <span data-council-percent className={cn(BIG, "float-right animate-fade-in pl-5 tabular-nums", tie ? "text-warning" : "council-share")}>{percent}%</span>}
        <h2 className={BIG}>
          {done
            ? <span className="animate-fade-in">{decided && top ? top.decision : answered ? t("room.noWinner") : t("room.noAnswers")}</span>
            : answered ? t("room.answered", { count: answered, total: seats.length })
            : waiting.length ? <Shimmer>{t("room.asking", { total: seats.length })}</Shimmer> : t("room.asking", { total: seats.length })}
        </h2>
      </div>
      <div
        className="mt-3.5 grid gap-1"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {ordered.map((seat, i) => {
          const note = NOTES[seat.state] && t(NOTES[seat.state]!);
          const says = note ?? (seat.state === "in" ? seat.vote?.decision : BUSY.has(seat.state) ? thinking([seat.name], t) : undefined);
          const agrees = done && Boolean(top) && lead.includes(seat);
          const pressed = reading?.botId === seat.botId;
          return (
            <button
              key={seat.botId}
              type="button"
              data-seat={agrees ? "agree" : seat.state}
              disabled={!seat.rowId}
              aria-expanded={seat.rowId && !seat.vote?.full ? pressed : undefined}
              aria-controls={pressed ? below : undefined}
              aria-label={says ? `${seat.name}: ${says}` : seat.name}
              title={says ? `${seat.name}: ${says}` : seat.name}
              onClick={() => seat.vote?.full ? onJump(seat.rowId!) : setOpen(pressed ? undefined : seat.botId)}
              className={cn(
                "flex min-h-[76px] min-w-0 flex-col items-center justify-center gap-1 rounded-[8px] @md/council:h-11 @md/council:min-h-0 @md/council:flex-row @md/council:gap-2 @md/council:px-1.5",
                five ? "px-0.5" : "px-1",
                agrees ? "council-lit" : seat.rowId ? "council-quiet" : "council-empty text-ink-secondary",
                done && i === lead.length && i % columns !== 0 && (five ? "ml-1.5 @md/council:ml-2" : "ml-2"),
                pressed && "council-open",
              )}
            >
              <Disc engine={seat.engine} busy={BUSY.has(seat.state)} />
              <span className="flex max-w-full min-w-0 flex-col items-center @md/council:items-start">
                <span className={cn(SMALL, "max-w-full truncate", five && "text-[12px] leading-[18px] @md/council:text-[13px]", note && "leading-[15px]")}>{seat.name}</span>
                {note && <span className="max-w-full text-center text-[11px] leading-[12px] text-ink-secondary @md/council:truncate @md/council:text-left">{note}</span>}
              </span>
            </button>
          );
        })}
      </div>
      <div id={below} className="mt-3.5 flex min-h-[115px] flex-col @md/council:min-h-[71px]">
        {reading ? (
          <div key={reading.botId} ref={revealInChat} className="council-answer flex flex-col gap-1">
            <p className={cn(SMALL, "text-ink-secondary")}>{[reading.name, modelName(reading)].filter(Boolean).join(" · ")}</p>
            {renderAnswer(reading.rowId!)}
          </div>
        ) : done ? (
          <>
            {!tie && top?.reason && <p className={BODY}>{top.reason}</p>}
            {!tie && others.length > 0 && <div className="council-line mt-3.5 mb-3 h-px" />}
            <div className={cn("flex flex-col", tie ? "gap-3 pt-0.5" : "gap-2.5")}>
              {others.map((side) => (
                <div key={side.key} className="flex items-start gap-2.5">
                  <span className="-my-[3px] flex gap-0.5">{marks(side).map((seat) => <Disc key={seat.botId} engine={seat.engine} />)}</span>
                  <p className={cn(BODY, "min-w-0 text-ink-secondary")}><span className="font-semibold text-ink">{side.decision}{/[.!?。]$/.test(side.decision) ? "" : "."}</span> {side.reason}</p>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className={cn("flex flex-1 flex-col", !sides.length && "justify-between")}>
            {sides.slice(0, 2).map((side) => (
              <p key={side.key} className={cn(BODY, "mb-[2.5px] truncate text-ink-secondary")}>{marks(side).map((seat) => seat.name).join(", ")}: <span className="font-semibold text-ink">{side.decision}</span></p>
            ))}
            {(waiting.length > 0 || live?.judging) && <p className={cn(BODY, sides.length > 0 && "mt-auto")}><Shimmer>{waiting.length ? thinking(waiting, t) : t("room.weighing")}</Shimmer></p>}
            {!sides.length && <><span className="council-bone h-2.5 w-3/5 rounded-full" /><span className="council-bone mb-1 h-2.5 w-2/5 rounded-full" /></>}
          </div>
        )}
      </div>
    </section>
  );
}
