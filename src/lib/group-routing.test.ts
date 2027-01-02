import { afterAll, describe, expect, it } from "vitest";

import { groupResponders } from "../../server/group-responders";
import { configureRoomAsks } from "../../server/rooms/asks";
import { closeRoomsDb, createRoom } from "../../server/rooms/db";
import { addTeamBot } from "../../server/rooms/team-bots";
import { roomResponders, Store } from "../../server/store.ts";

import { imageSupportForTargets } from "./composer-attachments";
import { turnElsewhere } from "./turn-stage";
import { roomLineSteers } from "./composer-busy";
import { groupComposerHint, groupPresencePrediction, groupPresenceResponder, groupResponseHint, roomRespondersForComposer } from "./group-routing";
import { translate } from "./i18n";
import { roomPeople, roomTeamBots } from "./team-rooms";

afterAll(() => {
  configureRoomAsks(null);
  closeRoomsDb();
});

describe("roomRespondersForComposer", () => {
  const members = [
    { id: "atlas", name: "Atlas" },
    { id: "milind", name: "Milind" },
  ];

  it("routes an unmentioned message to the configured lead", () => {
    expect(
      roomRespondersForComposer("hello there", members, { defaultResponder: { kind: "member", botId: "atlas" } }),
    ).toEqual([members[0]]);
  });

  it("lets explicit mentions override the configured lead", () => {
    expect(
      roomRespondersForComposer("@Milind take this", members, { defaultResponder: { kind: "member", botId: "atlas" } }),
    ).toEqual([members[1]]);
  });

  it("supports everyone and mentions-only room policies", () => {
    expect(roomRespondersForComposer("hello", members, { defaultResponder: { kind: "everyone" } })).toEqual(members);
    expect(roomRespondersForComposer("hello", members, { defaultResponder: { kind: "mentions" } })).toEqual([]);
    expect(roomRespondersForComposer("@everyone hello", members, { defaultResponder: { kind: "mentions" } })).toEqual(
      members,
    );
  });
});

describe("the composer routes a room line as the server does", () => {
  const members = [{ id: "scout", name: "Scout" }, { id: "pixel", name: "Pixel" }, { id: "ray", name: "Ray", hidden: true }];
  const botLine = (botId: string) => ({ from: { botId, name: botId, color: "teal" as const } });
  const teamLine = { ...botLine("tb-1"), author: { kind: "bot" as const, id: "tb-1", name: "tb-1", owner: "p-mina" } };
  const replies = [undefined, botLine("scout"), botLine("pixel"), botLine("ray"), teamLine, {}];
  const rules = [{ kind: "everyone" }, { kind: "mentions" }, { kind: "member", botId: "scout" }, { kind: "member", botId: "pixel" }] as const;
  const texts = ["why that one?", "@Pixel you?", "@everyone stop", "@Ray back?"];

  it("for every reply, rule and tag", () => {
    for (const replyTo of replies) for (const defaultResponder of rules) for (const text of texts) {
      const server = roomResponders(text, members, defaultResponder, replyTo).map((member) => member.id);
      const client = roomRespondersForComposer(text, members, { defaultResponder }, replyTo).map((member) => member.id);
      expect({ text, defaultResponder, replyTo, client }).toEqual({ text, defaultResponder, replyTo, client: server });
    }
  });

  it("steers a reply into the busy member only when it is to that member", () => {
    expect(roomLineSteers("why?", members, "scout", botLine("scout"))).toBe(true);
    for (const replyTo of [botLine("pixel"), botLine("ray"), teamLine]) expect(roomLineSteers("why?", members, "scout", replyTo)).toBe(false);
  });

  it("posts a teammate mention to the room while a mention of the busy bot still steers", () => {
    const defaultResponder = { kind: "member", botId: "scout" } as const;
    const people = ["Mina Park"];
    const text = "@Mina Park lunch?";
    expect(roomResponders(text, members, defaultResponder, undefined, undefined, people)).toEqual([]);
    expect(roomLineSteers(text, members, "scout", undefined, undefined, people)).toBe(false);
    expect(roomRespondersForComposer(text, members, { defaultResponder }, undefined, undefined, people)).toEqual([]);
    expect(roomLineSteers("@Scout lunch?", members, "scout", undefined, undefined, people)).toBe(true);
  });

  it.each([false, true])("allows a picture for a teammate's bot (picked: %s)", (usePick) => {
    configureRoomAsks({ store: new Store(() => ({ instanceId: "fake", model: "m" })), hostName: () => "Edward", instance: () => null, dispatch: () => {}, stopTurn: async () => {}, endSession: async () => {} });
    const local = { id: "scout", name: "Scout", modelSelection: { instanceId: "text" } };
    const members = [local];
    const defaultResponder = { kind: "member", botId: local.id } as const;
    const hosted = { roomId: createRoom("Crew").id };
    const other = addTeamBot(hosted.roomId, "p-mina", usePick ? local.name : "Pete", "teal", ["Mina"]);
    const group = {
      id: "crew", threadId: "crew-thread", name: "Crew", memberIds: [local.id],
      bulletin: "", defaultResponder, unread: false, createdAt: 1, messages: [],
      hosted, room: { name: "Crew", people: [], joins: [], teamBots: [other] },
    };
    const people = roomPeople(group).map((person) => person.name);
    const teamBots = roomTeamBots(group);
    const picked = usePick ? [other.id] : undefined;
    const text = `@${other.name} check this picture`;
    const server = groupResponders(group, text, members, defaultResponder, undefined, picked);
    const client = roomRespondersForComposer(text, members, group, undefined, picked, people, teamBots);
    const instances = [{ instanceId: "text", capabilities: { images: false } }];
    expect(server).toEqual([]);
    expect({
      steer: roomLineSteers(text, members, local.id, undefined, picked, people, teamBots),
      responders: client,
      image: imageSupportForTargets(instances, client),
    }).toEqual({ steer: false, responders: server, image: "supported" });
  });

  it("reads the host's full name as a person, in routing and the working indicator alike", () => {
    configureRoomAsks({ store: new Store(() => ({ instanceId: "fake", model: "m" })), hostName: () => "Scout Lee", instance: () => null, dispatch: () => {}, stopTurn: async () => {}, endSession: async () => {} });
    const members = [{ id: "scout", name: "Scout" }, { id: "juno", name: "Juno" }];
    const hosted = { roomId: createRoom("Crew").id };
    const group = {
      id: "crew", threadId: "crew-thread", name: "Crew", memberIds: members.map((member) => member.id),
      bulletin: "", defaultResponder: { kind: "mentions" } as const, unread: false, createdAt: 1, messages: [],
      hosted, room: { name: "Crew", host: "Scout Lee", people: [], joins: [], teamBots: [] },
    };
    const text = "@Scout Lee @Juno check the dates";
    expect(groupResponders(group, text, members, group.defaultResponder)).toEqual([members[1]]);
    expect(groupPresenceResponder({ sendId: "s1", text }, group, members)).toEqual(members[1]);
  });

  it("keeps the working indicator neutral when the reply target is not loaded", () => {
    const members = [{ id: "atlas", name: "Atlas" }, { id: "milind", name: "Milind" }];
    const group = {
      id: "crew", threadId: "crew-thread", name: "Crew", memberIds: members.map((member) => member.id),
      bulletin: "", defaultResponder: { kind: "member", botId: "atlas" } as const, unread: false, createdAt: 1, messages: [],
    };
    expect(groupPresenceResponder({ sendId: "s1", text: "what about this?", replyToId: "old" }, group, members)).toBeUndefined();
    expect(groupPresenceResponder({ sendId: "s1", text: "@Milind what about this?", replyToId: "old" }, group, members)).toEqual(members[1]);
  });

  it("only waits for another room and shows room work when private work ends", () => {
    const members = [{ id: "atlas", name: "Atlas", busy: true, workingThreadId: "atlas-thread" }, { id: "milind", name: "Milind" }];
    const group = {
      id: "crew", threadId: "crew-thread", name: "Crew", memberIds: members.map((member) => member.id),
      bulletin: "", defaultResponder: { kind: "everyone" } as const, unread: false, createdAt: 1, messages: [],
    };
    const send = { sendId: "s1", text: "check the dates" };
    expect(groupPresenceResponder(send, group, members)).toEqual(members[0]);
    const other = { name: "Other", threadId: "other", busyBotId: "atlas" };
    expect(groupPresencePrediction(send, group, members, [other])).toEqual({ waitForRoomSpeaker: true });
    const bot = { ...members[0]!, threadId: "atlas-thread" };
    expect(turnElsewhere(bot, [other])).toBeNull();
    expect(turnElsewhere({ ...bot, busy: false }, [other])).toEqual({ kind: "room", name: "Other" });
    const beside = { ...other, busyBotId: "birch", replying: [{ id: "atlas", since: 1, slot: "room-reply-r1" }] };
    expect(turnElsewhere({ ...bot, busy: false }, [beside])).toEqual({ kind: "room", name: "Other" });
    expect(groupPresenceResponder({ sendId: "s1", text: "@Atlas check the dates" }, group, members)).toEqual(members[0]);
    const inRoom = [{ ...members[0]!, workingThreadId: "crew-thread" }, members[1]!];
    expect(groupPresenceResponder({ sendId: "s1", text: "check the dates" }, group, inRoom)).toEqual(inRoom[0]);
  });
});

describe("group chrome phrases", () => {
  const members = [
    { id: "atlas", name: "Atlas" },
    { id: "milind", name: "Milind" },
  ];
  const room = {
    name: "Launch",
    defaultResponder: { kind: "everyone" },
  } satisfies { name: string; defaultResponder: { kind: "everyone" } };

  it("returns complete Korean response hints, not English sentences", () => {
    const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
      translate("ko", key, vars);
    expect(groupResponseHint(room, members, t)).toBe(translate("ko", "room.hint.everyone"));
    expect(groupResponseHint(room, members, t)).not.toMatch(/Everyone responds|@mention/i);
    const lead = { ...room, defaultResponder: { kind: "member" as const, botId: "atlas" } };
    expect(groupResponseHint(lead, members, t)).toBe("답변할 봇을 고르려면 @로 언급하세요.");
    expect(groupResponseHint(lead, members, t)).not.toMatch(/responds by default/i);
  });

  it("returns complete Korean composer placeholders without English fragments", () => {
    const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
      translate("ko", key, vars);
    const everyone = groupComposerHint(room, members, t);
    expect(everyone).toBe(translate("ko", "composer.roomEveryone", { name: "Launch" }));
    expect(everyone).not.toMatch(/everyone responds|Message Launch/i);
    const lead = groupComposerHint({ ...room, defaultResponder: { kind: "member", botId: "atlas" } satisfies { kind: "member"; botId: string } }, members, t);
    expect(lead).toBe("Launch에게 메시지 보내기");
    expect(lead).toContain("Launch");
    expect(lead).not.toMatch(/Atlas responds/i);
  });

  it.each(["en", "ko"] as const)("clips a very long group name with an ellipsis so the placeholder fits its box in %s", (locale) => {
    const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate(locale, key, vars);
    const name = "분기별마케팅성과검토회의준비위원회실무팀".repeat(5);
    const hint = groupComposerHint({ ...room, name }, members, t);
    expect(hint).toBe(translate(locale, "composer.roomEveryone", { name: `${Array.from(name).slice(0, 39).join("")}…` }));
    expect(Array.from(hint).length).toBeLessThan(60);
    expect(groupComposerHint({ ...room, name: "가".repeat(40) }, members, t)).toBe(translate(locale, "composer.roomEveryone", { name: "가".repeat(40) }));
  });

  it.each([["en", "Message the group, guests can read"], ["ko", "메시지 보내기, 손님도 볼 수 있어요"]] as const)("says in the box that guests can read while a guest link is on in %s", (locale, words) => {
    const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate(locale, key, vars);
    expect(groupComposerHint({ ...room, visitors: { since: 4, here: 0 } }, members, t)).toBe(words);
  });

  it.each(["en", "ko"] as const)("keeps every group mode's placeholder the same in %s", (locale) => {
    const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate(locale, key, vars);
    const modes = [
      { ...room, dm: true },
      room,
      { ...room, defaultResponder: { kind: "mentions" as const } },
      { ...room, defaultResponder: { kind: "member" as const, botId: "atlas" } },
    ];
    for (const group of modes) {
      expect(groupComposerHint(group, members, t)).toBe(locale === "en" ? "Message Launch" : "Launch에게 메시지 보내기");
    }
  });
});
