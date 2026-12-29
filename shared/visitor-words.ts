// Who reads what a guest writes: said on the guest's page. One link is one room.
export const VISITOR_READERS = {
  en: { guest: "Everyone here can read this, other guests too." },
  ko: { guest: "쓴 글은 여기 있는 모두가 볼 수 있어요. 다른 손님도요." },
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
