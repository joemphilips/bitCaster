import { installCreatorDocumentLocks, seedCreatorMarkets } from "@/test/creatorDocumentLocks";
import {
  creatorMarketFixture,
  creatorOracleMetadata,
  fixtureOraclePrivateKey as privateKey,
} from "@/test/creatorOracleFixture";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NDK, { NDKEvent, type NDKRelay } from "@nostr-dev-kit/ndk";
import { nip19 } from "nostr-tools";
import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { FakeRelayWebSocket as Socket } from "@/test/fakeRelayWebSocket";
import { useSettingsStore } from "@/stores/settings";
import { useActivityLogStore } from "@/stores/activity-log";
import { useCreatorMarketsStore, type StoredCreatorMarket } from "@/stores/creatorMarkets";
import { useCreatorSync } from "@/stores/useCreatorSync";
import { useActivityLogSync } from "@/stores/useActivityLogSync";
import * as creatorMirror from "../nip78CreatorMarkets";
import * as oracleAttestation from "../oracleAttestation";
import { fetchNip78ActivityLog, publishNip78ActivityLog } from "../nip78ActivityLog";
import { RELAY_SYNC_READ_TIMEOUT_MS } from "../nostr";
import { RELAY_SYNC_RETRY_DELAYS_MS } from "../relaySyncRetry";

const { creatorMarketsOf, fetchNip78CreatorMarkets, publishNip78CreatorMarkets } = creatorMirror;
const privateKeyHex = "11".repeat(32);
const publicKey = getPublicKey(privateKey);
const custom = "wss://custom.example/Path?B=2&A=Case";
const adapters = [
  {
    name: "creator markets",
    fetch: (signal?: AbortSignal) => fetchNip78CreatorMarkets(publicKey, { signal }),
    publish: (signal?: AbortSignal) => publishNip78CreatorMarkets(privateKeyHex, [], { signal }),
    hook: useCreatorSync,
  },
  {
    name: "private activity",
    fetch: (signal?: AbortSignal) => fetchNip78ActivityLog(publicKey, privateKeyHex, { signal }),
    publish: (signal?: AbortSignal) => publishNip78ActivityLog(privateKeyHex, [], { signal }),
    hook: useActivityLogSync,
  },
];
const { binding, announcementHex } = creatorOracleMetadata;
function signedMarket(conditionId: string, announcementEventJson: string): StoredCreatorMarket {
  return {
    ...creatorMarketFixture(conditionId),
    oracle: {
      type: "self",
      eventId: binding.oracleEventId,
      outcomes: [...binding.outcomes],
      announcementHex,
      announcementEventId: JSON.parse(announcementEventJson).id,
      announcementEventJson,
    },
  };
}
const creatorFixture = signedMarket(binding.conditionId, binding.announcementEventJson);
const otherKey = new Uint8Array(32).fill(34);
const otherMarket = signedMarket(
  "a".repeat(64),
  JSON.stringify(finalizeEvent(JSON.parse(binding.announcementEventJson), otherKey)),
);
// Local state that a sync would seed. The activity log seeds even an empty list.
const partialReadAdapters = [
  {
    name: "creator markets",
    hook: useCreatorSync,
    seedLocal: () => seedCreatorMarkets({ markets: [creatorFixture] }),
    tag: "bitcaster:creator-markets",
    history: (date: string) => ({ markets: [{ ...creatorFixture, createdAt: date }] }),
    latest: () => useCreatorMarketsStore.getState().markets[0]?.createdAt,
  },
  {
    name: "private activity",
    hook: useActivityLogSync,
    seedLocal: async () => {},
    tag: "bitcaster:activity-log",
    history: (date: string) => ({
      items: [
        {
          id: "deposit",
          type: "deposit",
          amountSubunits: 1000,
          baseAsset: "sat",
          status: "completed",
          txId: null,
          lightningInvoice: null,
          date,
        },
      ],
    }),
    latest: () => useActivityLogStore.getState().items[0]?.date,
  },
];
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
beforeEach(async () => {
  installCreatorDocumentLocks();
  // Check Nostr signatures here. DLC verification has its own tests.
  vi.spyOn(oracleAttestation, "retainedOracleAuthority").mockResolvedValue({
    announcementEventId: creatorFixture.oracle!.announcementEventId!,
    outcomes: [...binding.outcomes],
    threshold: 1,
    oracles: [],
  });
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network I/O is not permitted")));
  Socket.instances.length = 0;
  useSettingsStore.setState({
    nostrSignerMode: "nsec",
    signerSource: "user-nsec",
    nsecSecret: nip19.nsecEncode(privateKey),
    relays: [{ url: custom, connectionStatus: "disconnected" }],
  });
  await seedCreatorMarkets({ markets: [] });
  useActivityLogStore.setState({ items: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("creator market ownership", () => {
  it("keeps only verified announcements signed by the requested ID", () => {
    const invalid = (announcementEventJson: string) => ({
      ...creatorFixture,
      oracle: { ...creatorFixture.oracle!, announcementEventJson },
    });
    const tampered = JSON.stringify({ ...JSON.parse(binding.announcementEventJson), content: "" });
    const other = { ...otherMarket, oracle: { ...otherMarket.oracle!, oraclePubkey: publicKey } };
    const rows = [other, creatorMarketFixture(), invalid("{"), invalid(tampered), creatorFixture];
    expect(creatorMarketsOf(rows, publicKey)).toEqual([creatorFixture]);
    expect(creatorMarketsOf(rows, getPublicKey(otherKey))).toEqual([other]);
  });

  it("signs only the private key owner's markets even with a mixed input", async () => {
    const published: NDKEvent[] = [];
    vi.spyOn(NDKEvent.prototype, "publishReplaceable").mockImplementation(async function (
      this: NDKEvent,
    ) {
      await this.sign();
      published.push(this);
      return new Set<NDKRelay>();
    });
    const pending = publishNip78CreatorMarkets(privateKeyHex, [otherMarket, creatorFixture]);
    await flush();
    Socket.instances[0]!.open();
    await pending;
    expect(published).toHaveLength(1);
    const event = published[0]!;
    expect(verifyEvent(event.rawEvent())).toBe(true);
    expect(event.pubkey).toBe(publicKey);
    expect(JSON.parse(event.content)).toEqual({ markets: [creatorFixture] });
  });

  async function sync(local: StoredCreatorMarket[], remote: StoredCreatorMarket[] | null) {
    await seedCreatorMarkets({ markets: local });
    const fetch = vi.spyOn(creatorMirror, "fetchNip78CreatorMarkets").mockResolvedValue(remote);
    const publish = vi
      .spyOn(creatorMirror, "publishNip78CreatorMarkets")
      .mockResolvedValue(undefined);
    renderHook(useCreatorSync);
    await act(flush);
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(fetch).toHaveBeenCalledWith(publicKey, expect.anything());
    return publish;
  }

  it("does not seed an empty relay with another ID's local market", async () => {
    const publish = await sync([otherMarket], null);
    expect(publish).not.toHaveBeenCalled();
    expect(useCreatorMarketsStore.getState().markets).toEqual([otherMarket]);
  });

  it("seeds only the current ID's market from a mixed local list", async () => {
    const publish = await sync([otherMarket, creatorFixture], null);
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      privateKeyHex,
      [creatorFixture],
      expect.anything(),
    );
    expect(useCreatorMarketsStore.getState().markets).toContainEqual(otherMarket);
  });

  it("merges only the current ID's market and replaces a mixed relay event once", async () => {
    const publish = await sync([], [otherMarket, creatorFixture]);
    expect(useCreatorMarketsStore.getState().markets).toEqual([creatorFixture]);
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      privateKeyHex,
      [creatorFixture],
      expect.anything(),
    );
  });

  it("leaves a matching relay list alone despite another ID's local row", async () => {
    const publish = await sync([otherMarket], [creatorFixture]);
    expect(publish).not.toHaveBeenCalled();
    expect(useCreatorMarketsStore.getState().markets).toContainEqual(otherMarket);
  });

  it("keeps the first ID's market out of the list of an ID that logs in later in this browser", async () => {
    const publish = await sync([creatorFixture], [creatorFixture]);
    expect(publish).not.toHaveBeenCalled();

    // The other ID has no list on the relays yet.
    vi.mocked(creatorMirror.fetchNip78CreatorMarkets).mockResolvedValue(null);
    await act(async () => useSettingsStore.setState({ nsecSecret: nip19.nsecEncode(otherKey) }));
    await act(flush);
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(creatorMirror.fetchNip78CreatorMarkets).toHaveBeenLastCalledWith(
      getPublicKey(otherKey),
      expect.anything(),
    );
    expect(publish).not.toHaveBeenCalled();

    await act(() => useCreatorMarketsStore.getState().addCreatedMarket(otherMarket));
    await act(async () => vi.advanceTimersByTimeAsync(800));

    expect(publish).toHaveBeenCalledExactlyOnceWith(
      "22".repeat(32),
      [otherMarket],
      expect.anything(),
    );
    expect(useCreatorMarketsStore.getState().markets).toContainEqual(creatorFixture);
  });

  it("debounces new markets of the current ID and ignores additions by another ID", async () => {
    const publish = await sync([], [creatorFixture]);
    expect(publish).not.toHaveBeenCalled();
    const { addCreatedMarket } = useCreatorMarketsStore.getState();
    await act(() => addCreatedMarket(otherMarket));
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(publish).not.toHaveBeenCalled();
    const next = { ...creatorFixture, conditionId: "b".repeat(64) };
    await act(() => addCreatedMarket(next));
    await act(async () => vi.advanceTimersByTimeAsync(799));
    expect(publish).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      privateKeyHex,
      [next, creatorFixture],
      expect.anything(),
    );
  });
});

describe.each(adapters)("actual $name relay owner", ({ fetch, publish, hook }) => {
  it("uses only the selected custom URL and terminally disposes after fetch", async () => {
    const timersBefore = vi.getTimerCount();
    vi.spyOn(NDK.prototype, "fetchEvent").mockResolvedValue(null);
    const pending = fetch();
    expect(Socket.instances.map(({ url }) => url)).toEqual([custom]);
    Socket.instances[0]!.open();
    await pending;
    expect(Socket.instances[0]!.closeCount).toBe(1);
    // Full app imports also queue non-relay jobs. All relay timers must be removed.
    expect(vi.getTimerCount()).toBe(timersBefore);
  });

  it("makes no connection, fetch, or publication for an explicit empty selection", async () => {
    useSettingsStore.setState({ relays: [] });
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const interval = vi.spyOn(globalThis, "setInterval");
    const fetchEvent = vi.spyOn(NDK.prototype, "fetchEvent");
    const publishEvent = vi.spyOn(NDKEvent.prototype, "publishReplaceable");
    await fetch();
    await publish();
    expect(timeout).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
    renderHook(hook);
    await flush();
    expect(Socket.instances).toHaveLength(0);
    expect(fetchEvent).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it.each(["fetch", "publish"])(
    "cancels %s before readiness and ignores a late open",
    async (operation) => {
      const controller = new AbortController();
      const fetchEvent = vi.spyOn(NDK.prototype, "fetchEvent");
      const publishEvent = vi.spyOn(NDKEvent.prototype, "publishReplaceable");
      const pending = operation === "fetch" ? fetch(controller.signal) : publish(controller.signal);
      const refusal = expect(pending).rejects.toThrow("request aborted");
      const socket = Socket.instances[0]!;
      const lateOpen = socket.onopen;
      controller.abort();
      expect(socket.closeCount).toBe(1);
      await refusal;
      lateOpen?.(new Event("open"));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(Socket.instances).toHaveLength(1);
      expect(fetchEvent).not.toHaveBeenCalled();
      expect(publishEvent).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["fetch", "publish"])(
    "cancels pending %s after readiness and disposes its socket",
    async (operation) => {
      const controller = new AbortController();
      const stalled = new Promise<null>(() => {});
      const fetchEvent = vi.spyOn(NDK.prototype, "fetchEvent").mockReturnValue(stalled);
      const publishEvent = vi
        .spyOn(NDKEvent.prototype, "publishReplaceable")
        .mockReturnValue(new Promise(() => {}));
      const pending = operation === "fetch" ? fetch(controller.signal) : publish(controller.signal);
      const refusal = expect(pending).rejects.toThrow("request aborted");
      Socket.instances[0]!.open();
      await flush();
      expect(operation === "fetch" ? fetchEvent : publishEvent).toHaveBeenCalledOnce();
      controller.abort();
      await refusal;
      expect(Socket.instances[0]!.closeCount).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["opt out", "unmount"])(
    "cancels live synchronization during connection on %s",
    async (action) => {
      const subscribe = vi.spyOn(NDK.prototype, "subscribe");
      const view = renderHook(hook);
      expect(Socket.instances.map(({ url }) => url)).toEqual([custom]);
      const socket = Socket.instances[0]!;
      const lateOpen = socket.onopen;
      act(() => {
        if (action === "opt out") useSettingsStore.setState({ relays: [] });
        else view.unmount();
      });
      expect(socket.closeCount).toBe(1);
      await act(async () => {
        await flush();
        lateOpen?.(new Event("open"));
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(subscribe).not.toHaveBeenCalled();
      expect(Socket.instances).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("cancels the real pending fetch subscription when current settings become empty", async () => {
    const subscribe = vi.spyOn(NDK.prototype, "subscribe");
    renderHook(hook);
    Socket.instances[0]!.open();
    await act(flush);
    expect(subscribe).toHaveBeenCalledOnce();
    const subscription = subscribe.mock.results[0]!.value;
    const stop = vi.spyOn(subscription, "stop");
    act(() => useSettingsStore.setState({ relays: [] }));
    expect(stop).toHaveBeenCalled();
    expect(Socket.instances[0]!.closeCount).toBe(1);
    await act(async () => {
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(Socket.instances).toHaveLength(1);
  });

  it("cancels live pending publication when current settings become empty", async () => {
    await seedCreatorMarkets({ markets: [creatorFixture] });
    vi.spyOn(NDK.prototype, "fetchEvent").mockResolvedValue(null);
    const publishEvent = vi
      .spyOn(NDKEvent.prototype, "publishReplaceable")
      .mockReturnValue(new Promise(() => {}));
    renderHook(hook);
    Socket.instances[0]!.open();
    await act(flush);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(Socket.instances.map(({ url }) => url)).toEqual([custom, custom]);
    Socket.instances[1]!.open();
    await act(flush);
    expect(publishEvent).toHaveBeenCalledOnce();
    act(() => useSettingsStore.setState({ relays: [] }));
    expect(Socket.instances[1]!.closeCount).toBe(1);
    await act(async () => {
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(Socket.instances).toHaveLength(2);
    expect(publishEvent).toHaveBeenCalledOnce();
  });
});

describe.each(partialReadAdapters)("partial $name relay read", (adapter) => {
  const { hook, seedLocal, tag, history, latest } = adapter;
  const fast = "wss://fast.example";
  const slow = "wss://slow.example";
  beforeEach(() => {
    useSettingsStore.setState({
      relays: [
        { url: fast, connectionStatus: "disconnected" },
        { url: slow, connectionStatus: "disconnected" },
      ],
    });
  });

  it("waits for the newer history on a slow relay even when the fast relay has a record", async () => {
    const newer = "2026-10-04T00:00:00Z";
    const record = (date: string, created_at: number) => {
      const content = JSON.stringify(history(date));
      const event = { kind: 30078, tags: [["d", tag]], content, created_at };
      return new NDKEvent(undefined, finalizeEvent(event, privateKey));
    };
    // A later publication on the fast relay contains an older row.
    const older = record("2026-10-03T00:00:00Z", 102);
    vi.spyOn(NDK.prototype, "fetchEvent")
      .mockResolvedValueOnce(older)
      .mockResolvedValueOnce(older)
      .mockResolvedValueOnce(record(newer, 101));
    const publish = vi.spyOn(NDKEvent.prototype, "publishReplaceable").mockResolvedValue(new Set());
    renderHook(hook);
    Socket.instances[0]!.open();
    await act(async () => vi.advanceTimersByTimeAsync(RELAY_SYNC_READ_TIMEOUT_MS));
    expect(latest()).toBeUndefined();
    expect(Socket.instances).toHaveLength(2);
    await act(async () => vi.advanceTimersByTimeAsync(RELAY_SYNC_RETRY_DELAYS_MS[0]));
    Socket.instances[2]!.open();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(latest()).toBeUndefined();
    Socket.instances[3]!.open();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(latest()).toBe(newer);
    expect(publish).not.toHaveBeenCalled();
    expect(Socket.instances).toHaveLength(4);
  });

  it("does not seed or publish when an unconnected relay can hold the newer record", async () => {
    await seedLocal();
    // The fast relay is empty. The slow relay holds the newer record, but NDK
    // sends the read only to the relays that connected.
    const fetchEvent = vi.spyOn(NDK.prototype, "fetchEvent").mockResolvedValue(null);
    const publish = vi.spyOn(NDKEvent.prototype, "publishReplaceable").mockResolvedValue(new Set());
    renderHook(hook);
    expect(Socket.instances.map(({ url }) => url)).toEqual([fast, slow]);
    Socket.instances[0]!.open();
    // Pass the bounded connection wait, then any seed, publication debounce,
    // and publication connection wait. Each step lets React apply its effects.
    // The total stays before a later read retry.
    for (const ms of [RELAY_SYNC_READ_TIMEOUT_MS, 800, 4_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }
    expect(fetchEvent).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(Socket.instances).toHaveLength(2);
  });

  it("retries the unknown read and seeds only after every relay connects", async () => {
    await seedLocal();
    const fetchEvent = vi.spyOn(NDK.prototype, "fetchEvent").mockResolvedValue(null);
    const publish = vi.spyOn(NDKEvent.prototype, "publishReplaceable").mockResolvedValue(new Set());
    const openPending = () => {
      for (const socket of Socket.instances)
        if (socket.readyState === Socket.CONNECTING) socket.open();
    };
    renderHook(hook);
    Socket.instances[0]!.open();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELAY_SYNC_READ_TIMEOUT_MS);
    });
    expect(fetchEvent).toHaveBeenCalledOnce();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RELAY_SYNC_RETRY_DELAYS_MS[0]);
    });
    expect(Socket.instances.map(({ url }) => url)).toEqual([fast, slow, fast, slow]);
    // Both relays now answer, and neither holds a record.
    openPending();
    for (let step = 0; step < 3; step++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      openPending();
    }
    await act(flush);
    expect(fetchEvent).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledOnce();
  });

  it("stops reading after its bounded retries", async () => {
    await seedLocal();
    const fetchEvent = vi.spyOn(NDK.prototype, "fetchEvent").mockResolvedValue(null);
    const publish = vi.spyOn(NDKEvent.prototype, "publishReplaceable");
    renderHook(hook);
    for (const delayMs of [0, ...RELAY_SYNC_RETRY_DELAYS_MS]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delayMs);
      });
      Socket.instances.at(-2)!.open();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RELAY_SYNC_READ_TIMEOUT_MS);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(fetchEvent).toHaveBeenCalledTimes(1 + RELAY_SYNC_RETRY_DELAYS_MS.length);
    expect(publish).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
