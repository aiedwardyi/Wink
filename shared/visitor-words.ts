// Who reads what a guest writes: said on the guest's page and in the team's window. One link is one room.
export const VISITOR_READERS = {
  en: { guest: "Everyone here can read this, other guests too.", team: "Guests also see what other guests write." },
  ko: { guest: "쓴 글은 여기 있는 모두가 볼 수 있어요. 다른 손님도요.", team: "손님끼리도 서로 쓴 글을 볼 수 있어요." },
};

export const GUEST_TAG = { en: "Guest", ko: "손님" };

export const ROOM_JOIN = {
  en: {
    joined: " joined", guest: " joined as a guest", guests: " joined as guests",
    pair: " and ", list: ", ", more: (n: number) => n > 0 ? ` and ${n} ${n === 1 ? "other" : "others"}` : "",
  },
  ko: {
    joined: "이 참여했어요", guest: "이 손님으로 참여했어요", guests: "이 손님으로 참여했어요",
    pair: " 님과 ", list: " 님, ", more: (n: number) => n > 0 ? ` 님 외 ${n}명` : " 님",
  },
};
