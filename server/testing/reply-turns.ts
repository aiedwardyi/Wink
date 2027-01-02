import { basename, join } from "node:path";

import { answerPrefix, askStates } from "../../shared/open-question.ts";
import { cardAnswer, type ReplyPictures } from "../pick-sources.ts";
import type { Picture } from "../picks.ts";
import type { Message } from "../store.ts";

const PICTURE_SCAN = 200;
const PICTURES_MAX = 8;
const CAPTION_MAX = 80;
const SHOW_IMAGE = /(?:^|[_.])show_image$/;
const PREVIEW_REQUEST = /^(?:please\s+|(?:can|could) you\s+)?(?:show\b|let me see\b)[^\n.!?]*[.!?]?$/i;
const CORRECTION = /^(?:actually\b|(?:no[,\s]+)?wait\b|i changed my mind\b)/i;
const CONFIRMATION = /^(?:option\s+)?[a-z1-9]\s+it is\b[^?]*$/i;

type ShownPicture = Picture & { original?: string };
type PictureTurn = { questionId: string; context?: string; contextIds?: string[]; options?: string[]; pictures: ShownPicture[] };

const sentByPerson = (message: Message) => message.role === "user" && message.kind === "text" && !message.from;

function botTurn(messages: readonly Message[], start: number, parent: (index: number) => number) {
  const turn: Message[] = [];
  for (let i = start, scanned = 0; i >= 0 && scanned < PICTURE_SCAN; i = parent(i), scanned++) {
    const row = messages[i]!;
    if (sentByPerson(row)) return { turn: turn.reverse(), previous: i };
    if (row.role === "bot" && !row.comm) turn.push(row);
  }
  return { turn: turn.reverse(), previous: -1 };
}

const OPTION = /(?:^|\s)[*_(]*(?:[a-h]|\d{1,2})[*_]*\s*[-.):]\s+\S/gi;
const isQuestionCard = (row: Message) => row.kind === "options" && row.role === "bot" && row.card?.askUser && !row.card.requestId;
const asks = (row: Message) => isQuestionCard(row) || (row.kind === "text" && (/[?？]/.test(row.text ?? "") || (row.text?.match(OPTION)?.length ?? 0) > 1));

function picturesIn(turn: Message[], attachments: string, answered?: Message): PictureTurn | undefined {
  const tools = new Map(turn.filter((row) => row.kind === "activity" && row.tool?.ok !== false && SHOW_IMAGE.test(row.tool?.name ?? "")).map((row) => [row.id, row.tool?.summary]));
  const pictures: ShownPicture[] = [];
  let lastScreen: string | undefined;
  // with two questions in one turn, a screen shown before the last one may be either's
  const asked = turn.filter(asks);
  for (const row of asked.length > 1 ? turn.slice(turn.indexOf(asked.at(-1)!) + 1) : turn) {
    if (row.kind !== "screen" || !row.image || basename(row.image) !== row.image) continue;
    const path = join(attachments, row.image);
    const caption = row.text?.replace(/\s+/g, " ").trim().slice(0, CAPTION_MAX);
    const original = row.parentId ? tools.get(row.parentId) : undefined;
    pictures.push({ path, caption, original });
    lastScreen = row.id;
  }
  const reply = turn.findLast((row) => row.kind === "text" && row.text?.trim());
  const question = answered ?? turn.findLast((row) => row === reply || isQuestionCard(row));
  const questionId = question?.id ?? lastScreen;
  if (!questionId) return undefined;
  const card = question?.card;
  // a question with no buttons can lean on the bot's words before it, as an unanswered one does; an answered one keeps its own too
  const lead = (answered && card?.options?.length) || !reply ? question : reply;
  const own = answered && lead !== question && !card?.options?.length ? card?.subtitle : undefined;
  const context = [lead === reply ? reply?.text : card?.subtitle, own, ...(card?.options ?? [])].filter(Boolean).join("\n");
  const contextIds = [...new Set([lead, ...(own || card?.options?.length ? [question] : [])].flatMap((row) => row ? [row.id] : []))];
  return { questionId, context, contextIds, options: card?.options, pictures: pictures.slice(-PICTURES_MAX) };
}

// replyTurns at ae4be0f1b, kept verbatim for comparison.
export function replyTurns(messages: readonly Message[], ids: string[], attachments: string): Map<string, ReplyPictures> {
  const wanted = new Set(ids);
  const found = new Map<string, ReplyPictures>();
  const byId = new Map(messages.map(({ id }, i) => [id, i]));
  const parent = (i: number) => {
    const id = messages[i]!.parentId;
    const index = id === undefined ? i - 1 : id ? byId.get(id) ?? -1 : -1;
    return index < i ? index : -1;
  };
  // the chat as the reply's own branch shows it, root first: a card on another branch is never its question
  const pathTo = (i: number) => {
    const path: Message[] = [];
    for (let at = i; at >= 0; at = parent(at)) path.push(messages[at]!);
    return path.reverse();
  };
  // a reply with no card id answers the newest card on its branch it quotes, answered before or not, else every card the bot closed for it or for a row it edits, else the card a tapped row it edits answered, else a card its branch closes with it: one with no buttons by any words, else by an option's whole text, as a tap sends it
  const chatCards = (answer: Message, path: readonly Message[], replaced: readonly Message[]): string[] => {
    const text = answer.text ?? "";
    const quoted = text.startsWith("Re: “") ? path.findLast((row) => row !== answer && isQuestionCard(row) && text.startsWith(answerPrefix(row))) : undefined;
    if (quoted) return [quoted.id];
    // newest first
    const closedFor = (ids: readonly string[]) => path.filter((row) => row !== answer && isQuestionCard(row) && ids.includes(row.card?.answeredBy ?? "")).map(({ id }) => id).reverse();
    const closed = closedFor([answer.id]);
    if (closed.length) return closed;
    const edited = closedFor(replaced.map(({ id }) => id));
    if (edited.length) return edited;
    const tapped = replaced.findLast((row) => row.answersCard)?.answersCard;
    if (tapped) return [tapped];
    for (const [card, state] of askStates(path)) if (state.state === "answered" && state.by === answer && (!card.card?.options?.length || card.card.options.includes(text.trim()))) return [card.id];
    return [];
  };
  for (let i = messages.length - 1; i >= 0 && wanted.size; i -= 1) {
    const answer = messages[i]!;
    if (!wanted.delete(answer.id)) continue;
    let path: Message[] | undefined;
    const branch = () => (path ??= pathTo(i));
    // an edit sits on the parent of the user's rows it replaces
    const replaced = messages.slice(0, i).filter((row, j) => sentByPerson(row) && parent(j) === parent(i));
    const replyTo = (cardId: string | undefined) => {
      const card = cardId ? byId.get(cardId) : undefined;
      const answered = card !== undefined && card < i && isQuestionCard(messages[card]!) ? messages[card] : undefined;
      const { turn, previous } = botTurn(messages, answered ? card! : parent(i), parent);
      const current = picturesIn(turn, attachments, answered) ?? { questionId: answer.id, pictures: [] };
      const previousAnswer = messages[previous];
      const preview = current.pictures.length > 0 && PREVIEW_REQUEST.test(previousAnswer?.text?.trim() ?? "");
      const correction = !current.pictures.length && !current.options?.length && (!current.context || CONFIRMATION.test(current.context)) && CORRECTION.test(answer.text?.trim() ?? "");
      const prior = previousAnswer && !answered && (preview || correction) ? picturesIn(botTurn(messages, parent(previous), parent).turn, attachments) : undefined;
      const reply: ReplyPictures = { ...current, prior: prior && { ...prior, kind: preview ? "preview" : "correction" }, previousAnswerId: previousAnswer?.id, invalidCard: Boolean(answer.answersCard && !answered), question: answered?.card?.subtitle };
      if (answered) {
        reply.cardId = answered.id;
        const { answer: words, choice } = cardAnswer(answered, answer, () => branch().slice(0, -1));
        // Typing an option during an edit keeps the link and takes precedence over taps.
        const editedTap = answer.answersCard && replaced.some(row => row.answersCard === answer.answersCard);
        if (choice !== undefined && (!editedTap || choice !== words)) reply.choice = choice;
        reply.answer = words;
      }
      // each earlier edit took effect after the rows it replaced, so a later edit is newer still
      if (replaced.length) reply.edits = replaced.reduce((after, row) => Math.max(row.actedAt ?? row.at, after + 1), -Infinity);
      return reply;
    };
    const [cardId, ...others] = answer.answersCard ? [answer.answersCard] : chatCards(answer, branch(), replaced);
    const reply = replyTo(cardId);
    const also = others.map(replyTo).filter(({ cardId }) => cardId);
    if (also.length) reply.also = also;
    found.set(answer.id, reply);
  }
  return found;
}
