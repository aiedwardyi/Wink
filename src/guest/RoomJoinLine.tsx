import type { ReactNode } from "react";
import { isVisitorId, type RoomJoin } from "../../shared/visitors";
import { ROOM_JOIN } from "../../shared/visitor-words";
import "./RoomJoinLine.css";

export function RoomJoinLine({ joins, locale, face }: { joins: readonly RoomJoin[]; locale: "en" | "ko"; face: ReactNode }) {
  const [first, second] = joins;
  if (!first) return null;
  const words = ROOM_JOIN[locale];
  const guests = joins.every((join) => isVisitorId(join.personId));
  const others = joins.length - 2;
  const ending = guests ? second ? words.guests : words.guest : words.joined;
  return (
    <div data-room-join data-row={`join-${first.personId}`} aria-live="off">
      <div data-join-pill>
        <div aria-hidden="true">{face}</div>
        <span data-join-text>
          <strong title={first.name}>{first.name}</strong>
          {second && <>{others ? words.list : words.pair}<strong title={second.name}>{second.name}</strong></>}
          {words.more(others)}{ending}
        </span>
      </div>
    </div>
  );
}
