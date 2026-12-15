import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NDKEvent } from "@nostr-dev-kit/ndk";
import { finalizeEvent } from "nostr-tools/pure";
import { FakeRelayWebSocket } from "@/test/fakeRelayWebSocket";
import { publishRetainedOracleEvent } from "../oracleRelayTransport";

// The oracle relay operation limit. Every relay outcome must settle inside it.
const RELAY_OPERATION_LIMIT_MS = 8_000;
const reachable = "wss://reachable.example";
const stalled = "wss://stalled.example";
const refused = "wss://refused.example";
const announcement = finalizeEvent(
  { kind: 88, created_at: 1_700_000_000, tags: [], content: "announcement" },
  new Uint8Array(32).fill(0x11),
);

/** A reachable relay acknowledges each published event. */
class AcknowledgingRelaySocket extends FakeRelayWebSocket {
  override send(message: string): void {
    super.send(message);
    const [type, event] = JSON.parse(message) as [string, { id: string }];
    if (type === "EVENT" && this.url.startsWith(reachable))
      queueMicrotask(() => this.message(JSON.stringify(["OK", event.id, true, ""])));
  }
}

function sockets(url: string) {
  return FakeRelayWebSocket.instances.filter((socket) => socket.url.startsWith(url));
}

function publishedTo(url: string) {
  return sockets(url).flatMap((socket) =>
    socket.sent.filter((message) => message.startsWith('["EVENT"')),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", AcknowledgingRelaySocket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network I/O is not permitted")));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  FakeRelayWebSocket.instances.length = 0;
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("accepts an acknowledgement three seconds after publication", async () => {
  const pending = publishRetainedOracleEvent([stalled], JSON.stringify(announcement));
  const accepted = pending.catch(() => "refused");
  const socket = sockets(stalled)[0]!;
  socket.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(publishedTo(stalled)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(3_000);
  socket.message(JSON.stringify(["OK", announcement.id, true, ""]));
  expect(await accepted).toBe(announcement.id);
});

it("keeps an acknowledgement when another connected relay stays silent", async () => {
  const pending = publishRetainedOracleEvent([reachable, stalled], JSON.stringify(announcement));
  const accepted = pending.catch(() => "refused");
  sockets(reachable)[0]!.open();
  sockets(stalled)[0]!.open();
  await vi.advanceTimersByTimeAsync(RELAY_OPERATION_LIMIT_MS);
  expect(publishedTo(stalled)).toHaveLength(1);
  expect(await accepted).toBe(announcement.id);
});

it("refuses a connected relay without an acknowledgement at the total deadline", async () => {
  const publish = vi.spyOn(NDKEvent.prototype, "publish");
  const pending = publishRetainedOracleEvent([stalled], JSON.stringify(announcement));
  const settled = vi.fn();
  const result = pending.then(
    () => settled("accepted"),
    () => settled("refused"),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  sockets(stalled)[0]!.open();
  await vi.advanceTimersByTimeAsync(RELAY_OPERATION_LIMIT_MS - 1_001);
  expect(publishedTo(stalled)).toHaveLength(1);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(settled).toHaveBeenCalledWith("refused");
  expect(publish).toHaveBeenCalledWith(undefined, 7_000);
});

it("publishes to the reachable relay while other relays never finish connecting", async () => {
  const pending = publishRetainedOracleEvent(
    [stalled, refused, reachable],
    JSON.stringify(announcement),
  );
  const settled = pending.then(
    (eventId) => ({ eventId }),
    (error: unknown) => ({ error }),
  );
  sockets(reachable)[0]!.open();
  sockets(refused)[0]!.remoteClose();
  await vi.advanceTimersByTimeAsync(RELAY_OPERATION_LIMIT_MS);
  expect(await settled).toEqual({ eventId: announcement.id });
  expect(publishedTo(reachable)).toHaveLength(1);
  expect(publishedTo(stalled)).toEqual([]);
  expect(publishedTo(refused)).toEqual([]);
  expect(FakeRelayWebSocket.instances.every((socket) => socket.closeCount > 0)).toBe(true);
});

it("fails inside the relay operation limit when no relay connects, and a retry also settles", async () => {
  for (const attempt of [1, 2]) {
    const pending = publishRetainedOracleEvent([stalled, refused], JSON.stringify(announcement));
    const settled = pending.then(
      () => "published",
      () => "failed",
    );
    sockets(refused).at(-1)!.remoteClose();
    await vi.advanceTimersByTimeAsync(RELAY_OPERATION_LIMIT_MS);
    expect(await settled, `attempt ${attempt}`).toBe("failed");
    expect(publishedTo(stalled)).toEqual([]);
    expect(FakeRelayWebSocket.instances.every((socket) => socket.closeCount > 0)).toBe(true);
  }
});
