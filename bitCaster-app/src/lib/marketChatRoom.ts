import { useEffect, useState } from "react";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import {
  MarketChatFollower,
  type MarketChatHub,
  type MarketChatRoomView,
} from "@bitcaster/client-sdk/marketChat";
import { marketChatHub, onMarketHubReconnected } from "@/lib/marketHub";

export interface MarketChatRoomState {
  /** Null until the first room read. */
  view: MarketChatRoomView | null;
  /** The last join or room read failed. */
  unavailable: boolean;
}

type Listener = (state: MarketChatRoomState) => void;

interface Room {
  readonly follower: MarketChatFollower;
  readonly listeners: Set<Listener>;
  state: MarketChatRoomState;
}

/**
 * One follower for each room, shared by every view of the room. The server
 * counts no membership, so the room leaves the chat group only when its last
 * view leaves. The hub operations of one room run in order: a leave waits for
 * its join to settle, and a later join waits for that leave. So a late leave
 * cannot remove the join of a newer follower.
 */
export class MarketChatRooms {
  private readonly rooms = new Map<string, Room>();
  private readonly operations = new Map<string, Promise<void>>();

  constructor(
    private readonly hub: MarketChatHub,
    private readonly client: Pick<BitcasterEngineClient, "getMarketChat">,
  ) {}

  follow(conditionId: string, listener: Listener): () => void {
    let room = this.rooms.get(conditionId);
    if (room) {
      listener(room.state);
    } else {
      const created: Room = {
        listeners: new Set(),
        state: { view: null, unavailable: false },
        follower: new MarketChatFollower({
          conditionId,
          hub: this.hub,
          client: this.client,
          onChange: (view) => this.publish(created, { view, unavailable: false }),
        }),
      };
      room = created;
      this.rooms.set(conditionId, room);
      this.watch(
        room,
        this.enqueue(conditionId, () => created.follower.start()),
      );
    }
    room.listeners.add(listener);
    const joined = room;
    return () => {
      if (!joined.listeners.delete(listener) || joined.listeners.size > 0) return;
      this.rooms.delete(conditionId);
      this.enqueue(conditionId, () => joined.follower.leave()).catch((error) => {
        console.warn("[marketChat] LeaveMarketChat failed:", error);
      });
    };
  }

  /** Join and read every followed room again after the hub reconnects. */
  reconnect(): void {
    for (const [conditionId, room] of this.rooms) {
      this.watch(
        room,
        this.enqueue(conditionId, () => room.follower.reconnect()),
      );
    }
  }

  /** Run one hub operation of a room after the earlier ones settle. */
  private enqueue(conditionId: string, operation: () => Promise<void>): Promise<void> {
    const run = (this.operations.get(conditionId) ?? Promise.resolve()).then(operation);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.operations.set(conditionId, settled);
    void settled.then(() => {
      if (this.operations.get(conditionId) === settled) this.operations.delete(conditionId);
    });
    return run;
  }

  private watch(room: Room, work: Promise<void>): void {
    work.catch((error) => {
      console.warn("[marketChat] room read failed:", error);
      this.publish(room, { view: room.state.view, unavailable: true });
    });
  }

  private publish(room: Room, state: MarketChatRoomState): void {
    room.state = state;
    for (const listener of room.listeners) listener(state);
  }
}

let sharedRooms: MarketChatRooms | null = null;

function marketChatRooms(): MarketChatRooms {
  if (sharedRooms === null) {
    const rooms = new MarketChatRooms(
      marketChatHub(),
      new BitcasterEngineClient({ baseUrl: window.location.origin }),
    );
    onMarketHubReconnected(() => rooms.reconnect());
    sharedRooms = rooms;
  }
  return sharedRooms;
}

const NO_ROOM: MarketChatRoomState = { view: null, unavailable: false };

/** Follow one room on the app's shared market hub connection. */
export function useMarketChatRoom(conditionId: string): MarketChatRoomState {
  const [state, setState] = useState({ conditionId, room: NO_ROOM });
  useEffect(
    () => marketChatRooms().follow(conditionId, (room) => setState({ conditionId, room })),
    [conditionId],
  );
  return state.conditionId === conditionId ? state.room : NO_ROOM;
}
