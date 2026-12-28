// The timeline rail's index of one chat: every turn on the active path,
// columnar so a long thread stays near 100 bytes a turn on the wire.
import { pathPlaces, rowKind } from "../shared/path-rows.ts";
import { isTurn, turnMedia, turnWords } from "../shared/turn-index.ts";

import { finish, inPieces } from "./context-steps.ts";
import type { Message } from "./store.ts";

export interface TurnIndex {
  ids: string[];
  /** Seconds: the first turn's epoch time, then the gap since the turn before. */
  at: number[];
  words: string[];
  /** Per turn: 2 an image, 1 any other file, 0 neither. */
  media: number[];
  /** The first row the chat draws as a message, where the rail's top end lands. */
  first: string | null;
}

type TurnCard = { words: string; media: number };
const cardByRow = new WeakMap<Message, TurnCard>();

function turnCard(row: Message): TurnCard {
  let card = cardByRow.get(row);
  if (!card) cardByRow.set(row, (card = { words: turnWords(row.text ?? ""), media: turnMedia(row.text ?? "") }));
  return card;
}

const isTurnRow = rowKind((row: Message) => isTurn(row));

export const turnIndex = (path: readonly Message[]) => finish(turnSteps(path));
export const turnIndexInPieces = (path: readonly Message[]) => inPieces(turnSteps(path));

function* turnSteps(path: readonly Message[]): Generator<void, TurnIndex> {
  const first = path.find((row) => row.kind === "text" && !(row.role === "bot" && row.summarized));
  const index: TurnIndex = { ids: [], at: [], words: [], media: [], first: first?.id ?? null };
  let previous = 0;
  const places = pathPlaces(path, isTurnRow);
  for (let i = 0, n = places.length; i < n; i++) {
    if (i && i % 256 === 0) yield;
    const message = path[places[i]!]!;
    const at = Math.floor(message.at / 1000);
    const { words, media } = turnCard(message);
    index.ids.push(message.id);
    index.at.push(at - previous);
    index.words.push(words);
    index.media.push(media);
    previous = at;
  }
  return index;
}
