import { renderHook, waitFor } from "@testing-library/react";
import { LogLevel, type ILogger } from "@microsoft/signalr";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  connections,
  configuredLoggers,
  connectedState,
  disconnectedState,
  mockGenerateNip98Header,
} = vi.hoisted(() => ({
  connections: [] as FakeConnection[],
  configuredLoggers: [] as unknown[],
  connectedState: "Connected",
  disconnectedState: "Disconnected",
  mockGenerateNip98Header: vi.fn(),
}));

type FakeConnection = {
  state: string;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  invoke: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  onclose: ReturnType<typeof vi.fn>;
  onreconnecting: ReturnType<typeof vi.fn>;
  onreconnected: ReturnType<typeof vi.fn>;
};

vi.mock("@microsoft/signalr", async () => ({
  LogLevel: (await vi.importActual<typeof import("@microsoft/signalr")>("@microsoft/signalr"))
    .LogLevel,
  HubConnectionState: { Connected: connectedState, Disconnected: disconnectedState },
  HttpTransportType: { WebSockets: 1 },
  HubConnectionBuilder: class {
    withUrl() {
      return this;
    }
    configureLogging(logger: unknown) {
      configuredLoggers.push(logger);
      return this;
    }
    withAutomaticReconnect() {
      return this;
    }
    build() {
      const connection = connections.shift();
      if (!connection) throw new Error("missing fake SignalR connection");
      return connection;
    }
  },
}));

vi.mock("@/lib/markets", () => ({ generateNip98Header: mockGenerateNip98Header }));

import { generateOrderHubAccessToken, useOrderHub } from "../useOrderHub";

function makeConnection(): FakeConnection {
  const connection: FakeConnection = {
    state: disconnectedState,
    start: vi.fn().mockImplementation(async () => {
      connection.state = connectedState;
    }),
    stop: vi.fn().mockResolvedValue(undefined),
    invoke: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    onclose: vi.fn(),
    onreconnecting: vi.fn(),
    onreconnected: vi.fn(),
  };
  return connection;
}

beforeEach(() => {
  vi.clearAllMocks();
  connections.length = 0;
  configuredLoggers.length = 0;
  mockGenerateNip98Header.mockResolvedValue("Nostr signed-token");
});

describe("useOrderHub", () => {
  it("uses the order hub route and joins an owned order", async () => {
    const connection = makeConnection();
    connections.push(connection);
    const { result } = renderHook(() => useOrderHub(true, {}));

    await waitFor(() => expect(connection.state).toBe(connectedState));
    await result.current.joinOrder("condition-YES", "order-1");

    expect(connection.invoke).toHaveBeenCalledWith("JoinOrder", "condition-YES", "order-1");
  });

  it("retries an initial connection failure", async () => {
    const onConnected = vi.fn();
    const connection = makeConnection();
    connection.start
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockImplementationOnce(async () => {
        connection.state = connectedState;
      });
    connections.push(connection);

    renderHook(() => useOrderHub(true, { onConnected }));

    await waitFor(() => expect(connection.start).toHaveBeenCalledTimes(2));
    expect(onConnected).toHaveBeenCalledOnce();
    expect(connection.state).toBe(connectedState);
  });

  it("restarts after automatic reconnect is exhausted", async () => {
    const connection = makeConnection();
    const onReconnected = vi.fn();
    connections.push(connection);
    renderHook(() => useOrderHub(true, { onReconnected }));

    await waitFor(() => expect(connection.start).toHaveBeenCalledOnce());
    connection.state = disconnectedState;
    const onClose = connection.onclose.mock.calls[0]?.[0] as ((error?: Error) => void) | undefined;
    expect(onClose).toBeTypeOf("function");
    onClose?.(new Error("automatic reconnect exhausted"));

    await waitFor(() => expect(connection.start).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onReconnected).toHaveBeenCalledOnce());
  });

  it("logs the WebSocket URL without the access token", async () => {
    const connection = makeConnection();
    connections.push(connection);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    renderHook(() => useOrderHub(true, {}));
    await waitFor(() => expect(connection.start).toHaveBeenCalledOnce());

    // The SignalR WebSocket transport writes this Information message with the token in the URL.
    (configuredLoggers[0] as ILogger).log(
      LogLevel.Information,
      "WebSocket connected to wss://engine.example/hubs/order?id=connection-1&access_token=signed-token.",
    );

    const output = info.mock.calls.flat().join("\n");
    info.mockRestore();
    expect(output).toContain("/hubs/order?id=connection-1&access_token=");
    expect(output).not.toContain("signed-token");
  });

  it("registers only retained order hub callbacks", async () => {
    const connection = makeConnection();
    connections.push(connection);
    renderHook(() => useOrderHub(true, {}));

    await waitFor(() => expect(connection.start).toHaveBeenCalledOnce());
    expect(connection.on).toHaveBeenCalledWith("OrderLifecycleChanged", expect.any(Function));
    expect(connection.on).toHaveBeenCalledWith("SettlementGroupStateChanged", expect.any(Function));
    expect(connection.on).not.toHaveBeenCalledWith("JoinTrade", expect.any(Function));
    expect(connection.on).not.toHaveBeenCalledWith("SendSwapMessage", expect.any(Function));
    expect(connection.on).not.toHaveBeenCalledWith("TradeCreated", expect.any(Function));
    expect(connection.on).not.toHaveBeenCalledWith("SwapMessageReceived", expect.any(Function));
    expect(connection.on).not.toHaveBeenCalledWith("TradeStateChanged", expect.any(Function));
    expect(connection.on).not.toHaveBeenCalledWith("PendingPubkeyRequired", expect.any(Function));
  });

  it("returns the raw NIP-98 token for the SignalR transport", async () => {
    await expect(generateOrderHubAccessToken("https://example.com/hubs/order")).resolves.toBe(
      "signed-token",
    );
    expect(mockGenerateNip98Header).toHaveBeenCalledWith("https://example.com/hubs/order", "GET");
  });
});

it("decodes display loss strictly and replaces the authenticated connection on scope change", async () => {
  const first = makeConnection(),
    second = makeConnection();
  connections.push(first, second);
  const onResyncRequired = vi.fn(),
    onError = vi.fn();
  const view = renderHook(({ scope }) => useOrderHub(true, { onResyncRequired, onError }, scope), {
    initialProps: { scope: "wallet-a" },
  });
  await waitFor(() => expect(first.state).toBe(connectedState));
  const receive = first.on.mock.calls.find(([name]) => name === "ResyncRequired")![1];
  receive({ token: "a".repeat(32) });
  expect(onResyncRequired).toHaveBeenCalledWith("a".repeat(32));
  receive({ token: "bad" });
  expect(onResyncRequired).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalled();
  view.rerender({ scope: "wallet-b" });
  await waitFor(() => expect(second.state).toBe(connectedState));
  expect(first.stop).toHaveBeenCalledTimes(1);
  receive({ token: "b".repeat(32) });
  expect(onResyncRequired).toHaveBeenCalledTimes(1);
  view.unmount();
});
