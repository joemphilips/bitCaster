import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import { MarketChatSendFailed, type MarketChatMessage } from "@bitcaster/client-sdk/marketChat";
import {
  BrowserParticipationScoreAssetUnavailableError,
  BrowserParticipationScoreInsufficientBalanceError,
} from "@/lib/browserParticipationScoreDelivery";
import { useWalletStore } from "@/stores/wallet";
import type { Comment } from "@/types/market-detail";
import { defaultProfileIconSource } from "@/test/defaultProfileIcon";
import { MarketChatPanel } from "../MarketChatPanel";
import type { SuperChatOutcomes } from "../commentTradePresentation";

const mocks = vi.hoisted(() => ({
  batchHandlers: new Set<(payload: unknown) => void>(),
  hubInvoke: vi.fn(async (..._args: unknown[]) => undefined as unknown),
  sends: [] as Promise<unknown>[],
  getParticipationScore: vi.fn(),
  executeDelivery: vi.fn(),
  claimPointer: vi.fn(),
  reconcileDelivery: vi.fn(),
  pointer: null as null | { deliveryId: string; purchaseEpoch: number; revision: number },
  overlayRenders: 0,
}));

// Keep each send promise, so a test can prove that the send settles.
vi.mock("@bitcaster/client-sdk/marketChat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@bitcaster/client-sdk/marketChat")>();
  return {
    ...actual,
    sendMarketChatMessageWithScorePurchase: (
      ...args: Parameters<typeof actual.sendMarketChatMessageWithScorePurchase>
    ) => {
      const sent = actual.sendMarketChatMessageWithScorePurchase(...args);
      mocks.sends.push(sent);
      return sent;
    },
  };
});

vi.mock("@/lib/marketHub", () => ({
  marketChatHub: () => ({
    invoke: mocks.hubInvoke,
    on: (_method: string, handler: (payload: unknown) => void) => mocks.batchHandlers.add(handler),
    off: (_method: string, handler: (payload: unknown) => void) =>
      mocks.batchHandlers.delete(handler),
  }),
  onMarketHubReconnected: () => () => {},
}));
vi.mock("@/lib/nostr", () => ({ fetchPublicNostrProfile: vi.fn() }));
vi.mock("@/lib/markets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/markets")>()),
  createAuthenticatedBrowserEngineClient: () =>
    new BitcasterEngineClient({
      baseUrl: window.location.origin,
      authorization: () => "Nostr test",
    }),
  getParticipationScore: mocks.getParticipationScore,
}));
// The real Score preflight and the SDK planner size the purchase. Only the
// wallet persistence and the delivery below them are fakes.
vi.mock("@/lib/browserParticipationScoreDelivery", () => {
  class BrowserParticipationScoreInsufficientBalanceError extends Error {
    readonly recoveryStatus = "insufficient" as const;
    constructor(readonly balanceMsat: number | null) {
      super("insufficient");
    }
  }
  class BrowserParticipationScoreAssetUnavailableError extends Error {
    readonly recoveryStatus = "unavailable" as const;
    constructor(readonly balanceMsat: number | null) {
      super("unavailable");
    }
  }
  return {
    BrowserParticipationScoreInsufficientBalanceError,
    BrowserParticipationScoreAssetUnavailableError,
    executeBrowserParticipationScoreDelivery: mocks.executeDelivery,
    // Enough spare for the order form's 20 Score buffer.
    readBrowserParticipationScorePayableScore: async () => 10_000,
    reconcileBrowserParticipationScoreDeliveryIfPresent: mocks.reconcileDelivery,
  };
});
// One stored pointer, like the browser database.
vi.mock("@/lib/browserParticipationScoreDeliveryPointer", () => ({
  readBrowserParticipationScoreDeliveryPointer: async () => mocks.pointer,
  claimBrowserParticipationScoreDeliveryPointer: mocks.claimPointer,
  clearBrowserParticipationScoreDeliveryPointer: async () => {
    mocks.pointer = null;
  },
}));
vi.mock("@/lib/cashu", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cashu")>()),
  captureBrowserMintPersistenceContext: () => ({
    seed: new Uint8Array(64),
    requireCapturedProfile: () => {},
  }),
}));
vi.mock("@/lib/identityOps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/identityOps")>()),
  resolveCreatorPubkey: () => "subject-1",
}));
vi.mock("@/components/market-detail/TopUpOverlay", () => ({
  TopUpOverlay: (props: { deficit: number; onSuccess: () => void; onCancel: () => void }) => {
    mocks.overlayRenders++;
    return (
      <div role="dialog" aria-label="Top Up Wallet">
        <span data-testid="top-up-deficit">{props.deficit}</span>
        <button onClick={props.onSuccess}>Simulate top-up success</button>
        <button onClick={props.onCancel}>Cancel top-up</button>
      </div>
    );
  },
}));

const CONDITION = "c".repeat(64);
const AUTHOR = "a".repeat(64);
const OPERATOR = "b".repeat(64);

function message(n: number, overrides: Partial<MarketChatMessage> = {}): MarketChatMessage {
  const suffix = String(n).padStart(12, "0");
  return {
    messageId: `00000000-0000-4000-8000-${suffix}`,
    clientMessageId: `11111111-0000-4000-8000-${suffix}`,
    authorSubject: AUTHOR,
    text: `message ${n}`,
    acceptedAt: `2026-12-05T10:00:0${n}Z`,
    operatorBadge: false,
    ...overrides,
  };
}

function superChat(
  id: string,
  overrides: Partial<Comment> & {
    side?: "Buy" | "Sell";
    outcomeId?: string;
    tokenSide?: "Outcome" | "Complement";
    executedAt?: string;
  } = {},
): Comment {
  const {
    side = "Buy",
    outcomeId = "Yes",
    tokenSide = "Outcome",
    executedAt = "2026-12-05T10:00:02Z",
    ...rest
  } = overrides;
  return {
    id,
    userId: AUTHOR,
    userDisplayName: "aaaaaaaa…aaaaaaaa",
    content: `super ${id}`,
    timestamp: "2026-12-05T09:59:00Z",
    trade: {
      fillId: "22222222-0000-4000-8000-000000000001",
      outcomeId,
      executedAt,
      price: 600,
      priceDenominator: 1000,
      faceAmountSubunits: 1000,
      authorTrade: { side, outcomeId, tokenSide },
    } as Comment["trade"],
    tradeValueSubunits: 50_000,
    likeCount: 0,
    isLiked: false,
    ...rest,
  };
}

const YES_NO: SuperChatOutcomes = { categorical: false, outcomes: [] };

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
const problem = (status: number, code: string, extra: object = {}, headers = {}) =>
  json({ type: `/errors/${code}`, status, code, ...extra }, { status, headers });

let room: { messages: MarketChatMessage[]; pins: MarketChatMessage[] };
let sendResponses: Array<() => Response>;
let sentBodies: Array<{ clientMessageId: string; text: string }>;

beforeEach(() => {
  room = { messages: [], pins: [] };
  sendResponses = [];
  sentBodies = [];
  mocks.sends = [];
  mocks.overlayRenders = 0;
  useWalletStore.setState({ activeMintUrl: "https://mint.example" });
  mocks.getParticipationScore.mockResolvedValue({
    pubkey: AUTHOR,
    balance: 3,
    purchasedTotal: 0,
    consumedTotal: 0,
    enabled: true,
  });
  mocks.pointer = null;
  mocks.reconcileDelivery.mockResolvedValue(null);
  mocks.claimPointer.mockImplementation(
    async (input: { deliveryId: string; purchaseEpoch: number }) => {
      mocks.pointer ??= {
        deliveryId: input.deliveryId,
        purchaseEpoch: input.purchaseEpoch,
        revision: 0,
      };
      return mocks.pointer;
    },
  );
  mocks.executeDelivery.mockImplementation(
    async (input: { deliveryId: string; requestedAmount: string }) => ({
      progress: "credited",
      transfer: { transferId: input.deliveryId, requestedAmount: input.requestedAmount },
      delivery: {
        result: {
          creditedAmount: input.requestedAmount,
          businessEventAt: "2026-12-05T10:00:00Z",
        },
      },
    }),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path === `/api/v1/markets/${CONDITION}/chat` && (init?.method ?? "GET") === "GET")
        return json({ conditionId: CONDITION, ...room });
      if (path === `/api/v1/markets/${CONDITION}/chat/messages` && init?.method === "POST") {
        sentBodies.push(JSON.parse(String(init.body)));
        const next = sendResponses.shift();
        if (!next) throw new Error("unexpected send");
        return next();
      }
      throw new Error(`unexpected request ${path}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.batchHandlers.clear();
  mocks.hubInvoke.mockReset();
  mocks.getParticipationScore.mockReset();
  mocks.claimPointer.mockReset();
  mocks.reconcileDelivery.mockReset();
  mocks.executeDelivery.mockReset();
});

function accepted(text: string) {
  return () =>
    json(message(9, { clientMessageId: sentBodies.at(-1)!.clientMessageId, text }), {
      status: 201,
    });
}

function renderPanel(props: Partial<Parameters<typeof MarketChatPanel>[0]> = {}, language = "en") {
  const onWalletRequired = vi.fn();
  const view = render(
    <I18nextProvider i18n={language === "en" ? i18n : i18n.cloneInstance({ lng: language })}>
      <MemoryRouter>
        <MarketChatPanel
          conditionId={CONDITION}
          superChats={[]}
          outcomes={YES_NO}
          walletReady
          onWalletRequired={onWalletRequired}
          {...props}
        />
      </MemoryRouter>
    </I18nextProvider>,
  );
  return { ...view, onWalletRequired };
}

const entryTexts = () =>
  within(screen.getByRole("log"))
    .queryAllByTestId(/^market-chat-(message|super-chat)$/)
    .map((entry) => entry.querySelector("[data-user-content]")?.textContent);

function type(text: string) {
  fireEvent.change(screen.getByRole("textbox", { name: "Chat message" }), {
    target: { value: text },
  });
}

const sendButton = () => screen.getByRole("button", { name: "Send" });
const composer = () => screen.getByRole("textbox", { name: "Chat message" });
const scoreRequired = () =>
  problem(402, "market-chat-score-required", { minimumScore: 10, balance: 3 });

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

describe("MarketChatPanel timeline", () => {
  it("merges super chats and messages by server time with pins on top and the operator badge", async () => {
    room = {
      messages: [message(1), message(3, { authorSubject: OPERATOR, operatorBadge: true })],
      pins: [message(1)],
    };
    renderPanel({ superChats: [superChat("s1")] });

    await waitFor(() => expect(entryTexts()).toEqual(["message 1", "super s1", "message 3"]));
    const pins = screen.getByRole("list", { name: "Pinned messages" });
    expect(within(pins).getByText("message 1")).toBeVisible();
    const operatorRow = screen
      .getByText("message 3")
      .closest("[data-testid='market-chat-message']");
    expect(within(operatorRow as HTMLElement).getByText("Operator")).toBeVisible();
    const authorRow = screen
      .getAllByText("message 1")
      .at(-1)!
      .closest("[data-testid='market-chat-message']");
    expect(within(authorRow as HTMLElement).queryByText("Operator")).not.toBeInTheDocument();
    expect(
      within(authorRow as HTMLElement).getByRole("img", {
        name: "aaaaaaaa…aaaaaaaa",
        hidden: true,
      }),
    ).toHaveAttribute("src", defaultProfileIconSource(AUTHOR));
    expect(mocks.hubInvoke).toHaveBeenCalledWith("JoinMarketChat", CONDITION);
  });

  it("applies a live batch, and a hide removes the message from the timeline and the pins", async () => {
    room = { messages: [message(1), message(2)], pins: [message(1)] };
    renderPanel();
    await waitFor(() => expect(entryTexts()).toEqual(["message 1", "message 2"]));

    act(() =>
      mocks.batchHandlers.forEach((handler) =>
        handler({
          conditionId: CONDITION,
          messages: [message(3)],
          hiddenMessageIds: [message(1).messageId],
          pins: null,
        }),
      ),
    );

    expect(entryTexts()).toEqual(["message 2", "message 3"]);
    expect(screen.queryByRole("list", { name: "Pinned messages" })).not.toBeInTheDocument();
  });

  it("leaves the chat group when the panel unmounts", async () => {
    const joined = deferred();
    const left = deferred();
    mocks.hubInvoke.mockImplementation(async (method) => {
      if (method === "JoinMarketChat") joined.resolve();
      if (method === "LeaveMarketChat") left.resolve();
    });
    const { unmount } = renderPanel();
    await joined.promise;
    unmount();
    await left.promise;
    expect(mocks.hubInvoke).toHaveBeenLastCalledWith("LeaveMarketChat", CONDITION);
  });
});

describe("MarketChatPanel super chats", () => {
  it.each([
    [5_000, 1, "5 sats"],
    [50_000, 2, "50 sats"],
    [500_000, 3, "500 sats"],
    [5_000_000, 4, "5,000 sats"],
    [50_000_000, 5, "50,000 sats"],
  ])("shows %i msat with intensity tier %i", async (amount, tier, text) => {
    renderPanel({ superChats: [superChat("s", { tradeValueSubunits: amount })] });
    const row = await screen.findByTestId("market-chat-super-chat");
    expect(row).toHaveAttribute("data-super-chat-tier", String(tier));
    expect(within(row).getByTestId("super-chat-amount")).toHaveTextContent(text);
  });

  it("shows no amount and no tier for a super chat with no amount", async () => {
    renderPanel({ superChats: [superChat("s", { tradeValueSubunits: null })] });
    const row = await screen.findByTestId("market-chat-super-chat");
    expect(row).not.toHaveAttribute("data-super-chat-tier");
    expect(row).not.toHaveTextContent("sats");
  });

  it("colors a Buy of YES, a Sell of NO, and a categorical outcome, with the side's trend icon", async () => {
    renderPanel({
      superChats: [
        superChat("yes-buy", { executedAt: "2026-12-05T10:00:01Z" }),
        superChat("no-sell", {
          side: "Sell",
          outcomeId: "Yes",
          tokenSide: "Complement",
          executedAt: "2026-12-05T10:00:02Z",
        }),
      ],
    });
    const [yes, no] = await screen.findAllByTestId("market-chat-super-chat");
    expect(yes).toHaveStyle({ borderLeftColor: "#10B981" });
    expect(within(yes).getByTestId("super-chat-direction")).toHaveAttribute("data-direction", "up");
    expect(within(yes).getByLabelText("Buy")).toBeInTheDocument();
    expect(no).toHaveStyle({ borderLeftColor: "#EF4444" });
    expect(within(no).getByTestId("super-chat-direction")).toHaveAttribute(
      "data-direction",
      "down",
    );
    expect(within(no).getByLabelText("Sell")).toBeInTheDocument();
    cleanup();

    renderPanel({
      superChats: [superChat("alice", { outcomeId: "alice-route" })],
      outcomes: {
        categorical: true,
        outcomes: [{ id: "alice-route", label: "Alice", color: "#4E79A7" }],
      },
    });
    expect(await screen.findByTestId("market-chat-super-chat")).toHaveStyle({
      borderLeftColor: "#4E79A7",
    });
  });
});

describe("MarketChatPanel composer", () => {
  it("refuses more than 280 characters before sending and counts code points", async () => {
    renderPanel();
    type("x".repeat(281));
    const input = screen.getByRole("textbox", { name: "Chat message" });
    const error = screen.getByRole("alert");
    expect(error).toHaveTextContent("280");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("aria-describedby", error.id);
    expect(sendButton()).toBeDisabled();

    // 280 emoji are 560 UTF-16 code units but 280 characters.
    type("😀".repeat(280));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "false");
    expect(sendButton()).toBeEnabled();

    type("a\tb");
    expect(screen.getByRole("alert")).toHaveTextContent("This message cannot be sent.");
    expect(sendButton()).toBeDisabled();
  });

  it("sends a message and clears the draft", async () => {
    renderPanel();
    sendResponses.push(accepted("hello"));
    type("hello");
    fireEvent.click(sendButton());
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue(""),
    );
    expect(sentBodies).toEqual([{ clientMessageId: expect.any(String), text: "hello" }]);
    expect(mocks.executeDelivery).not.toHaveBeenCalled();
  });

  it("buys exactly the missing Score once on a 402, then resends the same message", async () => {
    renderPanel();
    sendResponses.push(scoreRequired, accepted("hello"));
    type("hello");
    fireEvent.click(sendButton());

    await act(async () => {
      await mocks.sends[0];
    });
    expect(composer()).toHaveValue("");
    // The minimum is 10 and the balance is 3. The wallet could pay the 20 Score buffer.
    expect(mocks.executeDelivery).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ mintUrl: "https://mint.example", requestedAmount: "7000" }),
    );
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]).toEqual(sentBodies[0]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sends and buys once when the form is submitted twice before it renders again", async () => {
    renderPanel();
    sendResponses.push(scoreRequired, accepted("hello"));
    type("hello");
    const form = composer().closest("form")!;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(mocks.sends).toHaveLength(1);

    await act(async () => {
      await mocks.sends[0];
    });
    expect(composer()).toHaveValue("");
    expect(sentBodies).toHaveLength(2);
    expect(mocks.executeDelivery).toHaveBeenCalledOnce();
  });

  it("never buys again for a retry of a draft that bought Score and failed to resend", async () => {
    renderPanel();
    // The resend fails. Then other spending takes the Score, so the retry meets a 402 again.
    sendResponses.push(scoreRequired, () => problem(503, "service-unavailable"), scoreRequired);
    type("hello");
    fireEvent.click(sendButton());
    await act(async () => {
      await expect(mocks.sends[0]).rejects.toBeInstanceOf(MarketChatSendFailed);
    });
    expect(screen.getByTestId("market-chat-send-error")).toHaveTextContent(
      "The message was not sent.",
    );

    fireEvent.click(sendButton());
    await act(async () => {
      await expect(mocks.sends[1]).rejects.toBeInstanceOf(MarketChatSendFailed);
    });
    expect(screen.getByTestId("market-chat-send-error")).toHaveTextContent(
      "Your Score is still below the chat minimum. The message was not sent.",
    );
    expect(mocks.executeDelivery).toHaveBeenCalledOnce();
    expect(sentBodies).toHaveLength(3);
    expect(new Set(sentBodies.map((body) => body.clientMessageId)).size).toBe(1);
    expect(composer()).toHaveValue("hello");
  });

  it("finishes a spent payment whose status read failed on the retry, then resends without paying again", async () => {
    renderPanel();
    sendResponses.push(scoreRequired, scoreRequired, accepted("hello"));
    // The proofs are spent and the token is stored, then the status read fails.
    mocks.executeDelivery.mockRejectedValueOnce(new TypeError("delivery status read failed"));
    type("hello");
    fireEvent.click(sendButton());
    await act(async () => {
      await expect(mocks.sends[0]).rejects.toBeInstanceOf(MarketChatSendFailed);
    });
    expect(screen.getByTestId("market-chat-send-error")).toHaveTextContent(
      "The Score purchase did not finish.",
    );
    const paymentId = mocks.pointer?.deliveryId;

    mocks.reconcileDelivery.mockResolvedValueOnce({ progress: "credited" });
    mocks.getParticipationScore.mockResolvedValue({
      pubkey: AUTHOR,
      balance: 10,
      purchasedTotal: 7,
      consumedTotal: 0,
      enabled: true,
    });
    fireEvent.click(sendButton());
    await act(async () => {
      await mocks.sends[1];
    });

    expect(composer()).toHaveValue("");
    expect(mocks.reconcileDelivery).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deliveryId: paymentId }),
    );
    expect(mocks.claimPointer).toHaveBeenCalledOnce();
    expect(mocks.executeDelivery).toHaveBeenCalledOnce();
    expect(sentBodies).toHaveLength(3);
    expect(new Set(sentBodies.map((body) => body.clientMessageId)).size).toBe(1);
  });

  it("starts no payment when the panel unmounts during the purchase, and the send settles", async () => {
    const scoreRead = deferred<object>();
    const scoreRequested = deferred();
    mocks.getParticipationScore.mockImplementation(() => {
      scoreRequested.resolve();
      return scoreRead.promise;
    });
    const { unmount } = renderPanel();
    sendResponses.push(scoreRequired);
    type("hello");
    fireEvent.click(sendButton());
    await scoreRequested.promise;

    unmount();
    scoreRead.resolve({
      pubkey: AUTHOR,
      balance: 3,
      purchasedTotal: 0,
      consumedTotal: 0,
      enabled: true,
    });

    await expect(mocks.sends[0]).rejects.toBeInstanceOf(MarketChatSendFailed);
    expect(mocks.claimPointer).not.toHaveBeenCalled();
    expect(mocks.executeDelivery).not.toHaveBeenCalled();
  });

  it("opens no top-up when the panel unmounts before it would open, and the send settles", async () => {
    const delivery = deferred<never>();
    const deliveryStarted = deferred();
    mocks.executeDelivery.mockImplementation(() => {
      deliveryStarted.resolve();
      return delivery.promise;
    });
    const { unmount } = renderPanel();
    sendResponses.push(scoreRequired);
    type("hello");
    fireEvent.click(sendButton());
    await deliveryStarted.promise;

    unmount();
    delivery.reject(new BrowserParticipationScoreInsufficientBalanceError(2_000));

    await expect(mocks.sends[0]).rejects.toBeInstanceOf(MarketChatSendFailed);
    expect(mocks.overlayRenders).toBe(0);
    expect(mocks.executeDelivery).toHaveBeenCalledOnce();
  });

  it("starts no payment when the panel unmounts while the top-up is open", async () => {
    mocks.executeDelivery.mockRejectedValueOnce(
      new BrowserParticipationScoreInsufficientBalanceError(2_000),
    );
    const { unmount } = renderPanel();
    sendResponses.push(scoreRequired);
    type("hello");
    fireEvent.click(sendButton());
    await screen.findByRole("dialog", { name: "Top Up Wallet" });

    unmount();

    await expect(mocks.sends[0]).rejects.toBeInstanceOf(MarketChatSendFailed);
    // The only delivery found the wallet short before it selected any proof.
    expect(mocks.executeDelivery).toHaveBeenCalledOnce();
  });

  it("shows the rate-limit wait after the purchase, and an unmount ends the wait", async () => {
    const { unmount } = renderPanel();
    sendResponses.push(scoreRequired, () =>
      problem(429, "market-chat-rate-limited", {}, { "retry-after": "3" }),
    );
    type("hello");
    fireEvent.click(sendButton());

    expect(await screen.findByRole("status")).toHaveTextContent("You can send again in 3 seconds.");
    expect(sendButton()).toBeDisabled();
    unmount();

    await expect(mocks.sends[0]).rejects.toBeInstanceOf(MarketChatSendFailed);
    expect(sentBodies).toHaveLength(2);
  });

  it("opens the Score top-up only when the wallet cannot pay, then buys and resends", async () => {
    renderPanel();
    sendResponses.push(scoreRequired, accepted("hello"));
    mocks.executeDelivery.mockRejectedValueOnce(
      new BrowserParticipationScoreInsufficientBalanceError(2_000),
    );
    type("hello");
    fireEvent.click(sendButton());

    const overlay = await screen.findByRole("dialog", { name: "Top Up Wallet" });
    expect(within(overlay).getByTestId("top-up-deficit")).toHaveTextContent("5000");
    expect(sentBodies).toHaveLength(1);
    fireEvent.click(within(overlay).getByText("Simulate top-up success"));

    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(mocks.executeDelivery).toHaveBeenCalledTimes(2);
    expect(mocks.executeDelivery).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestedAmount: "7000" }),
    );
    expect(sentBodies).toHaveLength(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("stops with an error on a second 402, buys nothing more, and keeps the draft", async () => {
    renderPanel();
    sendResponses.push(scoreRequired, scoreRequired);
    type("hello");
    fireEvent.click(sendButton());

    expect(await screen.findByTestId("market-chat-send-error")).toHaveTextContent(
      "Your Score is still below the chat minimum. The message was not sent.",
    );
    expect(mocks.executeDelivery).toHaveBeenCalledOnce();
    expect(sentBodies).toHaveLength(2);
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("hello");
  });

  it("keeps the draft after a failed send and retries it with the same message ID", async () => {
    renderPanel();
    sendResponses.push(() => problem(503, "service-unavailable"), accepted("hello"));
    type("hello");
    fireEvent.click(sendButton());

    expect(await screen.findByTestId("market-chat-send-error")).toHaveTextContent(
      "The message was not sent.",
    );
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("hello");
    fireEvent.click(sendButton());
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue(""),
    );
    expect(sentBodies[1]).toEqual(sentBodies[0]);
    expect(screen.queryByTestId("market-chat-send-error")).not.toBeInTheDocument();
  });

  it("states that the purchase failed when the top-up is cancelled", async () => {
    renderPanel();
    sendResponses.push(scoreRequired);
    mocks.executeDelivery.mockRejectedValueOnce(
      new BrowserParticipationScoreAssetUnavailableError(null),
    );
    type("hello");
    fireEvent.click(sendButton());
    const overlay = await screen.findByRole("dialog", { name: "Top Up Wallet" });
    expect(within(overlay).getByTestId("top-up-deficit")).toHaveTextContent("7000");
    fireEvent.click(within(overlay).getByText("Cancel top-up"));

    expect(await screen.findByTestId("market-chat-send-error")).toHaveTextContent(
      "The Score purchase did not finish. The message was not sent.",
    );
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("hello");
    expect(sentBodies).toHaveLength(1);
  });

  it.each([
    [
      () => problem(429, "market-chat-rate-limited", {}, { "retry-after": "3" }),
      "You can send again in 3 seconds.",
    ],
    [() => problem(403, "market-chat-muted"), "You cannot send chat messages."],
    [() => problem(400, "market-chat-invalid-request"), "This message cannot be sent."],
  ])("shows a short refusal message", async (response, text) => {
    renderPanel();
    sendResponses.push(response);
    type("hello");
    fireEvent.click(sendButton());
    expect(await screen.findByTestId("market-chat-send-error")).toHaveTextContent(text);
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("hello");
  });

  it("asks a user with no wallet to set one up first and sends nothing", async () => {
    const { onWalletRequired } = renderPanel({ walletReady: false });
    type("hello");
    fireEvent.click(sendButton());
    await waitFor(() => expect(onWalletRequired).toHaveBeenCalledTimes(1));
    expect(sentBodies).toEqual([]);
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("hello");
  });

  it("labels the composer in Japanese", async () => {
    renderPanel({}, "ja");
    expect(screen.getByRole("textbox", { name: "チャットメッセージ" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "送信" })).toBeInTheDocument();
  });
});
