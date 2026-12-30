// What waits for a bot's owner in a group, as the question card above its message box draws it: a teammate's question whose answer is in my 1:1 with a bot, and what a teammate taught one.
import { Check, Users, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useI18n, type MessageKey } from "@/lib/i18n";
import { DEFAULT_MAUS_COLOR } from "@/lib/mascot";
import type { JoinedEntry, OwnerAnswer, QuestionReply, RoomQuestion } from "@/lib/team-rooms";
import { useStoreDispatch } from "@/state/store";
import type { Message, OwnerAsk } from "@/state/store-types";

import { InitialsAvatar, profileInitials, RoomBotAvatar, type RoomBotLook } from "./Avatar";
import type { QuestionHead } from "./PendingQuestion";
import { QUOTE_LABEL } from "./ReplyQuote";
import { useShareBot } from "./ShareBot";

/** The card's fill as one solid color, so the face cuts a clean gap into the tile under it. */
const CARD_FILL = "color-mix(in srgb, var(--color-control) 40%, var(--color-card))";

function GroupTile({ src, size }: { src?: string; size: number }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (src && !failed) return <img src={src} alt="" width={size} height={size} draggable={false} onError={() => setFailed(true)} className="block shrink-0 rounded-[22%] object-cover" style={{ width: size, height: size }} />;
  const small = size < 24;
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center justify-center text-accent-text" style={{ width: size, height: size, borderRadius: Math.round(size * 0.27), background: "linear-gradient(180deg, color-mix(in oklab, var(--color-accent) 22%, var(--color-card)), color-mix(in oklab, var(--color-accent) 9%, var(--color-card)))", boxShadow: "inset 0 0 0 1px color-mix(in oklab, var(--color-accent) 32%, transparent)" }}>
      <Users size={Math.round(size * (small ? 0.62 : 0.48))} strokeWidth={small ? 2.25 : 2} />
    </span>
  );
}

function OwnerAskHead({ says, ask, bot, group, picture, photo }: { says: MessageKey; ask: OwnerAsk; bot: RoomBotLook; group: string; picture?: string; photo?: string }) {
  const { t } = useI18n();
  const name = "min-w-0 max-w-full truncate font-semibold text-ink";
  return (
    <>
      <span className="relative mr-2.5 size-10 shrink-0">
        <GroupTile src={picture} size={40} />
        <span className="absolute -bottom-2 -right-2.5 flex rounded-full p-0.5" style={{ background: CARD_FILL }}>
          <InitialsAvatar initials={profileInitials({ name: ask.person.name })} imageUrl={photo} size={22} tone="bg-ink-secondary/20" />
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className={QUOTE_LABEL}>{group}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1 text-[13.5px] leading-5 text-ink-secondary">
          {t(says).split(/(\{person\}|\{bot\}\S*)/).map((part) => part.trim()).filter(Boolean).map((part) => part === "{person}"
            ? <span key={part} className={name}>{ask.person.name}</span>
            : part.startsWith("{bot}")
              ? <span key={part} className="flex min-w-0 max-w-full items-center"><span className="mr-1 flex shrink-0"><RoomBotAvatar bot={bot} state="happy" size={18} animated={false} /></span><span className={name}>{bot.name}</span>{part.slice(5) && <span className="shrink-0">{part.slice(5)}</span>}</span>
              : <span key={part}>{part}</span>)}
        </span>
      </span>
    </>
  );
}

const ICONS = [Check, Users, X].map((Icon, index) => <Icon key={index} size={15} />);
const LESSON_ICONS = ICONS.slice(0, 2);
const NONE: readonly OwnerAsk[] = [];

export interface OwnerAskPin {
  message: Message;
  /** Absent on a bot's own question, which looks as it does on the host. */
  head?: QuestionHead;
  onPick: (choice: string) => void;
  onDismiss?: () => void;
  onJump?: () => void;
  movedOn?: boolean;
  /** Takes what I type for a question of my own bot, which no one else in the group sees. */
  onAnswer?: (text: string) => Promise<boolean>;
  /** Only a lesson: it waits behind every question, and my next message here answers it. */
  onSend?: () => void;
}

/** An answer leaves this screen at once, and comes back when it could not be sent. */
function useGiven<A, R>(answer: (askId: string, answer: A) => Promise<R>) {
  const [given, setGiven] = useState<ReadonlySet<string>>(new Set());
  const give = async (id: string, reply: A) => {
    setGiven((ids) => new Set(ids).add(id));
    try {
      return await answer(id, reply);
    } catch (error) {
      setGiven((ids) => new Set([...ids].filter((each) => each !== id)));
      throw error;
    }
  };
  return { given, give };
}

/** The open questions of the owner's bots, on a PC that does not keep the group. */
export function useRoomQuestions({ questions, bots, entries, answer, onJump }: {
  questions: readonly RoomQuestion[];
  bots: readonly (RoomBotLook & { id: string })[];
  entries: readonly JoinedEntry[];
  answer: (id: string, reply: QuestionReply) => Promise<{ ok: boolean }>;
  onJump: (entryId: string) => void;
}): OwnerAskPin[] {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const { given, give } = useGiven(answer);
  const put = (id: string, reply: QuestionReply) => void give(id, reply).catch(() => dispatch({ type: "error", message: t("errors.request") }));
  return questions.filter(({ id }) => !given.has(id)).map(({ id, botId, at, text, options, details, askId, entryId = entries.findLast(({ author, replyToId }) => askId && author.id === botId && replyToId === askId)?.id ?? askId, own }) => ({
    message: { id, role: "bot", kind: "options", at, from: { botId, name: bots.find((bot) => bot.id === botId)?.name ?? t("chrome.aBot"), color: DEFAULT_MAUS_COLOR }, card: { title: "", subtitle: text, options, details, askUser: true } },
    onPick: (choice) => put(id, { choice }),
    onDismiss: () => put(id, { dismissed: true }),
    onJump: entryId === undefined ? undefined : () => onJump(entryId),
    onAnswer: own && (async (choice) => (await give(id, { choice })).ok),
    // its own reply to the group ends the turn that asked
    movedOn: !own && entries.some(({ at: said, author }) => said > at && (author.kind === "host" || (author.kind === "bot" && author.id === botId))),
  }));
}

/** `photo` gives a person's picture, `localBot` this PC's id for a bot of the group; `canShare` is false where an older host decides. */
export function useOwnerAsks({ asks, lessons = NONE, group, shared = [], picture, photo, bots, localBot, canShare = true, answer }: {
  asks: readonly OwnerAsk[];
  lessons?: readonly OwnerAsk[];
  group: string;
  shared?: readonly string[];
  picture?: string;
  photo: (personId: string) => string | undefined;
  bots: readonly (RoomBotLook & { id: string })[];
  localBot: (botId: string) => string | undefined;
  canShare?: boolean;
  answer: (askId: string, answer: OwnerAnswer) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const { given, give } = useGiven(answer);
  const sharing = useRef("");
  const fail = (message: string) => dispatch({ type: "error", message });
  const share = useShareBot({
    group,
    shared,
    localBot,
    send: () => give(sharing.current, "share"),
    onProblem: (problem) => { if (problem) fail(typeof problem === "string" ? t(problem) : problem.said); },
  });
  const put = (id: string, reply: OwnerAnswer) => void give(id, reply).catch(() => fail(t("errors.request")));
  // another screen may answer while the share question is open
  useEffect(() => {
    if (!asks.some((ask) => ask.id === sharing.current)) share.close();
  }, [asks]);
  const [allow, everyone, deny] = [t("approval.allowOnce"), t("teamRoom.shareEveryone"), t("ownerAsk.deny")];
  const options = canShare ? [allow, everyone, deny] : [allow, deny];
  const pin = (ask: OwnerAsk, bot: RoomBotLook, says: MessageKey, why: MessageKey, choices: string[], icons: QuestionHead["icons"]) => ({
    message: { id: ask.id, role: "bot", kind: "options", at: 0, card: { title: bot.name, subtitle: ask.text, options: choices } } satisfies Message,
    head: {
      label: t(says, { person: ask.person.name, bot: bot.name }),
      why: t(why, { bot: bot.name }),
      icons,
      tile: <GroupTile src={picture} size={20} />,
      title: <OwnerAskHead says={says} ask={ask} bot={bot} group={group} picture={picture} photo={photo(ask.person.id)} />,
    },
  });
  const open = (list: readonly OwnerAsk[]) => list.flatMap((ask) => {
    const bot = bots.find((each) => each.id === ask.botId);
    return bot && !given.has(ask.id) ? [{ ask, bot }] : [];
  });
  const pins = open(asks).map(({ ask, bot }): OwnerAskPin => ({
    ...pin(ask, bot, "ownerAsk.asks", "ownerAsk.why", options, canShare ? ICONS : [ICONS[0], ICONS[2]]),
    onPick: (choice) => {
      if (choice === everyone) {
        sharing.current = ask.id;
        share.shareSwitch(bot, false).onToggle();
      } else put(ask.id, choice === allow ? "allow" : "deny");
    },
  }));
  const [lesson] = pins.length ? [] : open(lessons);
  if (lesson) {
    const { ask, bot } = lesson;
    const answers = [t("lesson.everywhere"), t("lesson.here")];
    const card = pin(ask, bot, "lesson.taught", "lesson.why", answers, LESSON_ICONS);
    pins.push({ ...card, head: { ...card.head, quote: true, under: ask.over && t("lesson.over", { line: ask.over }) }, onPick: (choice) => put(ask.id, choice === answers[0] ? "everywhere" : "here"), onSend: () => put(ask.id, "here") });
  }
  return { pins, dialog: share.dialog };
}
