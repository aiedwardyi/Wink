import { describe, expect, it, vi } from "vitest";

import { BackNavigation, backDepth, followSelection, trailTarget } from "./back-navigation";

// session history: go() lands later, as a browser popstate does
function fakeHistory() {
  const entries: unknown[] = [null];
  const landed: unknown[] = [];
  const history = {
    index: 0,
    entries,
    get state() {
      return entries[history.index];
    },
    pushState: (state: unknown) => {
      entries.splice(history.index + 1);
      entries.push(state);
      history.index++;
    },
    go: (delta: number) => {
      history.index += delta;
      landed.push(entries[history.index]);
    },
    deliver: (navigation: BackNavigation) => {
      while (landed.length) navigation.pop(backDepth(landed.shift()));
    },
  };
  return history;
}

describe("BackNavigation", () => {
  it("notes a Back press with the layers it is about to close, and a UI open or close with none", () => {
    const history = { pushState: vi.fn(), go: vi.fn() };
    const order: string[] = [];
    const note = vi.fn((back?: string[]) => void order.push(back ? `back ${back}` : "changed"));
    const navigation = new BackNavigation(history, note);
    navigation.sync([{ key: "drawer", close: () => order.push("drawer closed") }, { key: "popup:usage", close: () => order.push("usage closed") }]);
    navigation.pop();
    navigation.sync([]);
    navigation.pop();
    expect(order).toEqual(["changed", "back popup:usage", "usage closed", "changed"]);
  });

  it("pushes on open and consumes the marker when UI closes", () => {
    const history = { pushState: vi.fn(), go: vi.fn() };
    const navigation = new BackNavigation(history);
    const close = vi.fn();

    navigation.sync([{ key: "settings", close }]);
    expect(history.pushState).toHaveBeenCalledOnce();

    navigation.sync([]);
    expect(history.go).toHaveBeenCalledWith(-1);
    navigation.pop();
    expect(close).not.toHaveBeenCalled();

    navigation.pop();
    expect(close).not.toHaveBeenCalled();
  });

  it("closes only the top layer on browser Back", () => {
    const history = { pushState: vi.fn(), go: vi.fn() };
    const navigation = new BackNavigation(history);
    const closeChat = vi.fn();
    const closeModal = vi.fn();

    navigation.sync([{ key: "chat:second", close: closeChat }, { key: "settings", close: closeModal }]);
    expect(history.pushState).toHaveBeenCalledTimes(2);
    navigation.pop();
    expect(closeModal).toHaveBeenCalledOnce();
    expect(closeChat).not.toHaveBeenCalled();
    navigation.sync([{ key: "chat:second", close: closeChat }]);
    navigation.pop();
    expect(closeChat).toHaveBeenCalledOnce();
    navigation.sync([]);
    navigation.pop();
    expect(history.go).not.toHaveBeenCalled();
  });

  it("replaces a closed drawer with a newly selected chat", () => {
    const history = { pushState: vi.fn(), go: vi.fn() };
    const navigation = new BackNavigation(history);
    const close = vi.fn();

    navigation.sync([{ key: "drawer", close }]);
    navigation.sync([{ key: "chat:second", close }]);
    expect(history.go).toHaveBeenCalledWith(-1);
    navigation.pop();
    expect(history.pushState).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
  });

  it("unwinds entries a reload left behind", () => {
    const history = fakeHistory();
    new BackNavigation(history).sync([{ key: "settings", close: vi.fn() }]);
    expect(history.index).toBe(1);

    for (let reload = 0; reload < 2; reload++) {
      const navigation = new BackNavigation(history);
      navigation.sync([]);
      history.deliver(navigation);
      expect(history.index).toBe(0);
      const close = vi.fn();
      navigation.sync([{ key: "settings", close }]);
      expect(history.entries).toHaveLength(2);
      history.go(-1);
      history.deliver(navigation);
      expect(close).toHaveBeenCalledOnce();
      navigation.sync([]);
      navigation.sync([{ key: "settings", close }]);
      expect(history.index).toBe(1);
    }
  });

  it("undoes a forward step instead of treating it as Back", () => {
    const history = fakeHistory();
    const navigation = new BackNavigation(history);
    const closeChat = vi.fn();
    const closeSettings = vi.fn();
    navigation.sync([{ key: "chat:second", close: closeChat }, { key: "settings", close: closeSettings }]);
    history.go(-1);
    history.deliver(navigation);
    expect(closeSettings).toHaveBeenCalledOnce();
    navigation.sync([{ key: "chat:second", close: closeChat }]);

    history.go(1);
    history.deliver(navigation);
    expect(history.index).toBe(1);
    expect(closeChat).not.toHaveBeenCalled();
    history.go(-1);
    history.deliver(navigation);
    expect(closeChat).toHaveBeenCalledOnce();
  });

  it("changes the first entry before it pushes the rest again, also with a rewind in flight", () => {
    const history = fakeHistory();
    const navigation = new BackNavigation(history);
    const [chat, drawer, other] = ["chat:a", "drawer", "chat:b"].map((key) => ({ key, close: vi.fn() }));
    const changedAt: number[] = [];
    const change = () => void changedAt.push(history.index);
    navigation.onFirstEntry(change);
    expect(changedAt).toEqual([0]);

    navigation.sync([chat, drawer]);
    navigation.onFirstEntry(change);
    navigation.sync([other]);
    history.deliver(navigation);
    expect(changedAt).toEqual([0, 0]);
    expect(history.entries).toEqual([null, { orbitBack: "chat:b", depth: 1 }]);

    navigation.sync([other, chat, drawer]);
    navigation.sync([other, chat]);
    navigation.onFirstEntry(change);
    history.deliver(navigation);
    expect(changedAt).toEqual([0, 0, 0]);
    expect(history.index).toBe(2);
    for (const layer of [chat, drawer, other]) expect(layer.close).not.toHaveBeenCalled();
  });

  it("rewinds to the first entry before leaving", () => {
    const history = fakeHistory();
    const navigation = new BackNavigation(history);
    const close = vi.fn();
    navigation.sync([{ key: "chat:second", close }, { key: "settings", close }]);
    const go = vi.fn();
    navigation.leave(go);
    expect(go).not.toHaveBeenCalled();
    history.deliver(navigation);
    expect(history.index).toBe(0);
    expect(go).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    navigation.sync([{ key: "chat:second", close }]);
    expect(history.entries).toHaveLength(3);
    expect(history.index).toBe(0);
  });

  it("leaves at once from the first entry", () => {
    const history = { pushState: vi.fn(), go: vi.fn() };
    const navigation = new BackNavigation(history);
    const go = vi.fn();
    navigation.leave(go);
    expect(go).toHaveBeenCalledOnce();
    expect(history.go).not.toHaveBeenCalled();
    navigation.sync([{ key: "settings", close: vi.fn() }]);
    expect(history.pushState).not.toHaveBeenCalled();
  });

  it("leaves once a rewind already in flight lands", () => {
    const history = fakeHistory();
    new BackNavigation(history).sync([{ key: "settings", close: vi.fn() }]);
    const navigation = new BackNavigation(history);
    const go = vi.fn();
    navigation.leave(go);
    expect(go).not.toHaveBeenCalled();
    history.deliver(navigation);
    expect(history.index).toBe(0);
    expect(go).toHaveBeenCalledOnce();
  });

  it("rewinds the rest after a retreat in flight before leaving", () => {
    const history = fakeHistory();
    const navigation = new BackNavigation(history);
    const close = vi.fn();
    navigation.sync([{ key: "chat:a", close }, { key: "chat:b", close }, { key: "settings", close }]);
    navigation.sync([{ key: "chat:a", close }]);
    const go = vi.fn();
    navigation.leave(go);
    history.deliver(navigation);
    expect(history.index).toBe(0);
    expect(go).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it("starts one rewind for repeated leaves and runs the latest", () => {
    const history = { pushState: vi.fn(), go: vi.fn(), state: {} };
    const navigation = new BackNavigation(history);
    history.state = { depth: 2 };
    const first = vi.fn();
    const second = vi.fn();
    navigation.leave(first);
    navigation.leave(second);
    expect(history.go).toHaveBeenCalledOnce();
    history.state = {};
    navigation.pop(0);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });

  // a phone can drop a rewind (a Back press cancels it) or deliver it after a later Back;
  // pushes wait behind rewinds still in flight, as a browser orders them
  function droppingHistory() {
    const entries: unknown[] = [null];
    const queued: (number | { state: unknown })[] = [];
    const push = (state: unknown) => {
      entries.splice(history.index + 1);
      entries.push(state);
      history.index++;
    };
    const history = {
      index: 0,
      drop: false,
      left: false,
      get state() {
        return entries[history.index];
      },
      pushState: (state: unknown) => {
        if (queued.length) queued.push({ state });
        else push(state);
      },
      go: (delta: number) => {
        if (!history.drop) queued.push(delta);
      },
      land: (navigation: BackNavigation) => {
        while (queued.length) {
          const step = queued.shift()!;
          if (typeof step !== "number") {
            push(step.state);
            continue;
          }
          const target = history.index + step;
          // below our first entry is the site visited before the app
          if (target < 0) {
            history.left = true;
            return;
          }
          if (target >= entries.length) continue;
          history.index = target;
          navigation.pop(backDepth(entries[target]));
        }
      },
      back: (navigation: BackNavigation) => {
        history.index--;
        navigation.pop(backDepth(entries[history.index]));
      },
    };
    return history;
  }

  function restoreThenOpenTrash(history: ReturnType<typeof droppingHistory>) {
    const navigation = new BackNavigation(history);
    const chat = { key: "chat:a", close: vi.fn() };
    const drawer = { key: "drawer", close: vi.fn() };
    const restored = { key: "chat:restored", close: vi.fn() };
    const trash = { key: "sidebar:trash", close: vi.fn() };
    navigation.sync([chat, drawer, { key: "sidebar:archived", close: vi.fn() }]);
    // restoring selects the bot, so its chat goes in under the drawer and the sheet
    navigation.sync([chat, restored, drawer, { key: "sidebar:archived", close: vi.fn() }]);
    navigation.sync([chat, restored, drawer]);
    navigation.sync([chat, restored, drawer, trash]);
    return { navigation, chat, drawer, restored, trash };
  }

  it("closes the open sheet on Back after a rewind that never landed", () => {
    const history = droppingHistory();
    history.drop = true;
    const { navigation, chat, drawer, restored, trash } = restoreThenOpenTrash(history);
    history.drop = false;

    history.back(navigation);
    expect(trash.close).toHaveBeenCalledOnce();
    history.land(navigation);
    navigation.sync([chat, restored, drawer]);
    history.land(navigation);
    history.back(navigation);
    expect(drawer.close).toHaveBeenCalledOnce();
    expect(restored.close).not.toHaveBeenCalled();
  });

  it("closes the open sheet on Back when the rewind lands after it", () => {
    const history = droppingHistory();
    const { navigation, trash } = restoreThenOpenTrash(history);

    history.back(navigation);
    expect(trash.close).toHaveBeenCalledOnce();
  });

  it("stays in the app when Back comes before the rewind lands", () => {
    const history = droppingHistory();
    const { navigation, chat, drawer, restored, trash } = restoreThenOpenTrash(history);

    history.back(navigation);
    navigation.sync([chat, restored, drawer]);
    history.land(navigation);
    expect(history.left).toBe(false);
    expect(history.index).toBe(3);
    expect(trash.close).toHaveBeenCalledOnce();
    expect(drawer.close).not.toHaveBeenCalled();
    expect(restored.close).not.toHaveBeenCalled();
    expect(chat.close).not.toHaveBeenCalled();

    history.back(navigation);
    expect(drawer.close).toHaveBeenCalledOnce();
    expect(restored.close).not.toHaveBeenCalled();
  });

  it("keeps Back on a new sheet after a rewind that could not land below the first entry", () => {
    const history = droppingHistory();
    const navigation = new BackNavigation(history);
    const drawer = { key: "drawer", close: vi.fn() };
    const restored = { key: "chat:restored", close: vi.fn() };
    const trash = { key: "sidebar:trash", close: vi.fn() };
    navigation.sync([drawer, { key: "sidebar:archived", close: vi.fn() }]);
    history.drop = true;
    navigation.sync([restored, drawer, { key: "sidebar:archived", close: vi.fn() }]);
    navigation.sync([restored, drawer]);
    history.drop = false;

    history.back(navigation);
    expect(drawer.close).toHaveBeenCalledOnce();
    navigation.sync([restored]);
    history.land(navigation);
    navigation.sync([restored, drawer, trash]);
    expect(history.index).toBe(3);

    history.back(navigation);
    expect(trash.close).toHaveBeenCalledOnce();
    expect(drawer.close).toHaveBeenCalledOnce();
    expect(restored.close).not.toHaveBeenCalled();
    expect(history.left).toBe(false);
  });

  it("drops deleted chats from the selection trail", () => {
    const live = new Set(["root", "a", "b", "c"]);
    const exists = (id: string) => live.has(id);
    const trail: string[] = [];
    for (const id of ["a", "b", "c"]) followSelection(trail, "root", id, exists);
    expect(trail).toEqual(["root", "a", "b", "c"]);

    live.delete("b");
    expect(trailTarget(trail, 2, exists)).toBe("a");
    followSelection(trail, "root", "c", exists);
    expect(trail).toEqual(["root", "a", "c"]);
    followSelection(trail, "root", "a", exists);
    expect(trail).toEqual(["root", "a"]);
  });
});
