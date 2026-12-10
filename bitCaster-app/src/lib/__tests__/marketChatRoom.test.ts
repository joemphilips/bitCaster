import { describe, expect, it, vi } from "vitest";
import type {
  MarketChatHub,
  MarketChatMessage,
  MarketChatRoomResponse,
} from "@bitcaster/client-sdk/marketChat";
import { MarketChatRooms, type MarketChatRoomState } from "../marketChatRoom";

function message(n: number): MarketChatMessage {
  const suffix = String(n).padStart(12, "0");
  return {
    messageId: `00000000-0000-4000-8000-${suffix}`,
    clientMessageId: `11111111-0000-4000-8000-${suffix}`,
    authorSubject: "a".repeat(64),
    text: `message ${n}`,
    acceptedAt: `2026-12-05T10:00:0${n}Z`,
    operatorBadge: false,
  };
}

function fakeHub() {
  const handlers = new Set<(payload: unknown) => void>();
  const waiters: Array<{ method: string; resolve: () => void }> = [];
  const hub = {
    invoke: vi.fn<MarketChatHub["invoke"]>(async (method) => {
      for (const waiter of waiters.splice(0)) {
        if (waiter.method === method) waiter.resolve();
        else waiters.push(waiter);
      }
    }),
    on: vi.fn((_method: string, handler: (payload: unknown) => void) => handlers.add(handler)),
    off: vi.fn((_method: string, handler: (payload: unknown) => void) => handlers.delete(handler)),
  };
  const emit = (payload: unknown) => [...handlers].forEach((handler) => handler(payload));
  const calls = (method: string) => hub.invoke.mock.calls.filter(([name]) => name === method);
  /** Resolves at the next invoke of `method`. */
  const invoked = (method: string) =>
    new Promise<void>((resolve) => waiters.push({ method, resolve }));
  return { hub, emit, calls, invoked };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A hub that sends a join only after the connection starts, like the app hub. */
function gatedHub() {
  const fake = fakeHub();
  const sent: string[] = [];
  const connected = deferred();
  fake.hub.invoke.mockImplementation(async (method) => {
    if (method === "JoinMarketChat") await connected.promise;
    sent.push(method);
  });
  return { ...fake, sent, connect: connected.resolve };
}

function roomRead(...messages: MarketChatMessage[]): MarketChatRoomResponse {
  return { conditionId: "condition", messages, pins: [], operatorSubjects: [] };
}

/** A listener and a promise for its next read result or failure. */
function listener() {
  const states: MarketChatRoomState[] = [];
  let waiters: Array<(state: MarketChatRoomState) => void> = [];
  const fn = vi.fn((state: MarketChatRoomState) => {
    states.push(state);
    if (state.view === null && !state.unavailable) return;
    const ready = waiters;
    waiters = [];
    ready.forEach((resolve) => resolve(state));
  });
  const next = () => new Promise<MarketChatRoomState>((resolve) => waiters.push(resolve));
  return { fn, states, next };
}

const texts = (state: MarketChatRoomState | undefined) =>
  state?.view?.messages.map((item) => item.text) ?? [];

describe("MarketChatRooms", () => {
  it("joins a room once for two views and leaves it only after the last view leaves", async () => {
    const { hub, emit, calls, invoked } = fakeHub();
    const client = { getMarketChat: vi.fn(async () => roomRead(message(1))) };
    const rooms = new MarketChatRooms(hub, client);
    const a = listener();
    const b = listener();

    const firstA = a.next();
    const firstB = b.next();
    const leaveA = rooms.follow("condition", a.fn);
    const leaveB = rooms.follow("condition", b.fn);
    expect(texts(await firstA)).toEqual(["message 1"]);
    expect(texts(await firstB)).toEqual(["message 1"]);
    expect(calls("JoinMarketChat")).toEqual([["JoinMarketChat", "condition"]]);
    expect(client.getMarketChat).toHaveBeenCalledTimes(1);

    const aCalls = a.fn.mock.calls.length;
    leaveA();
    expect(calls("LeaveMarketChat")).toEqual([]);
    emit({ conditionId: "condition", messages: [message(2)], hiddenMessageIds: [], pins: null });
    expect(texts(b.states.at(-1))).toEqual(["message 1", "message 2"]);
    expect(a.fn).toHaveBeenCalledTimes(aCalls);

    const left = invoked("LeaveMarketChat");
    leaveB();
    await left;
    expect(calls("LeaveMarketChat")).toEqual([["LeaveMarketChat", "condition"]]);
    expect(hub.off).toHaveBeenCalledTimes(1);
  });

  it("gives a later view the current room at once", async () => {
    const { hub } = fakeHub();
    const rooms = new MarketChatRooms(hub, { getMarketChat: async () => roomRead(message(1)) });
    const a = listener();
    const first = a.next();
    const leaveA = rooms.follow("condition", a.fn);
    await first;
    const b = listener();
    const leaveB = rooms.follow("condition", b.fn);
    expect(texts(b.states[0])).toEqual(["message 1"]);
    leaveA();
    leaveB();
  });

  it("joins again with a new follower after every view left", async () => {
    const { hub, calls } = fakeHub();
    const rooms = new MarketChatRooms(hub, { getMarketChat: async () => roomRead(message(1)) });
    const a = listener();
    const first = a.next();
    rooms.follow("condition", a.fn)();
    const leaveAgain = rooms.follow("condition", a.fn);
    await first;
    expect(calls("JoinMarketChat")).toHaveLength(2);
    expect(calls("LeaveMarketChat")).toHaveLength(1);
    leaveAgain();
  });

  it("joins and reads each followed room again after a hub reconnect", async () => {
    const { hub, calls } = fakeHub();
    const client = {
      getMarketChat: vi
        .fn<() => Promise<MarketChatRoomResponse>>()
        .mockResolvedValueOnce(roomRead(message(1)))
        .mockResolvedValueOnce(roomRead(message(1), message(2))),
    };
    const rooms = new MarketChatRooms(hub, client);
    const a = listener();
    const first = a.next();
    const leave = rooms.follow("condition", a.fn);
    await first;

    const reread = a.next();
    rooms.reconnect();
    expect(texts(await reread)).toEqual(["message 1", "message 2"]);
    expect(calls("JoinMarketChat")).toHaveLength(2);
    leave();
  });

  it("orders a mount, an unmount, and a mount in one tick behind a late hub start", async () => {
    const { hub, sent, connect } = gatedHub();
    const rooms = new MarketChatRooms(hub, { getMarketChat: async () => roomRead(message(1)) });
    const leaveA = rooms.follow("condition", listener().fn);
    leaveA();
    const b = listener();
    const ready = b.next();
    const leaveB = rooms.follow("condition", b.fn);
    expect(sent).toEqual([]);

    connect();
    expect(texts(await ready)).toEqual(["message 1"]);
    expect(sent).toEqual(["JoinMarketChat", "LeaveMarketChat", "JoinMarketChat"]);
    leaveB();
  });

  it("sends the leave of an unmounted view only after its late join settles", async () => {
    const { hub, emit, calls } = fakeHub();
    const join = deferred();
    let joinSent!: () => void;
    const joinRequested = new Promise<void>((resolve) => {
      joinSent = resolve;
    });
    hub.invoke.mockImplementationOnce(async () => {
      joinSent();
      await join.promise;
    });
    const rooms = new MarketChatRooms(hub, { getMarketChat: async () => roomRead(message(1)) });
    const a = listener();
    rooms.follow("condition", a.fn)();
    await joinRequested;
    const b = listener();
    const ready = b.next();
    const leaveB = rooms.follow("condition", b.fn);
    // The first join has not settled, so its leave waits for it.
    expect(calls("LeaveMarketChat")).toEqual([]);

    join.resolve();
    expect(texts(await ready)).toEqual(["message 1"]);
    expect(hub.invoke.mock.calls.map(([method]) => method)).toEqual([
      "JoinMarketChat",
      "LeaveMarketChat",
      "JoinMarketChat",
    ]);
    emit({ conditionId: "condition", messages: [message(2)], hiddenMessageIds: [], pins: null });
    expect(texts(b.states.at(-1))).toEqual(["message 1", "message 2"]);
    expect(a.fn).not.toHaveBeenCalled();
    leaveB();
  });

  it("marks the room unavailable when its read fails", async () => {
    const { hub } = fakeHub();
    const rooms = new MarketChatRooms(hub, {
      getMarketChat: async () => {
        throw new Error("503");
      },
    });
    const a = listener();
    const failed = a.next();
    const leave = rooms.follow("condition", a.fn);
    expect(await failed).toEqual({ view: null, unavailable: true });
    leave();
  });
});
