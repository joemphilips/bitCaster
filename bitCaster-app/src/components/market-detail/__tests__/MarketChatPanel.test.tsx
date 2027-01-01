import { accountKey, incompleteAccounts, storeBrowserAccount } from "@/test/secretWriterTabs";
import { accountReady, useLoginDialogStore } from "@/stores/loginDialog";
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
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { ToastContainer } from "@/components/ui/Toast";
import type { Comment } from "@/types/market-detail";
import { MarketChatPanel } from "../MarketChatPanel";
import { ChatShown } from "../chatShown";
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
vi.mock("@/lib/nostr", () => ({
  fetchPublicNostrProfile: vi.fn(),
  hasInstalledNostrSigner: () => true,
}));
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
    userDisplayName: "npub14242424...4qamrcaj",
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
let operatorSubjects: string[];
let sendResponses: Array<() => Response>;
let sentBodies: Array<{ clientMessageId: string; text: string }>;
let moderations: string[];
let moderationResponses: Array<() => Response>;

beforeEach(() => {
  room = { messages: [], pins: [] };
  operatorSubjects = [];
  sendResponses = [];
  sentBodies = [];
  moderations = [];
  moderationResponses = [];
  signIn(accountKey);
  mocks.sends = [];
  mocks.overlayRenders = 0;
  useWalletStore.setState({ activeMintUrl: DEFAULT_MINT_URL });
  storeBrowserAccount({ mode: "nip07", pairedPubkey: accountKey });
  mocks.getParticipationScore.mockResolvedValue({
    pubkey: accountKey,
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
        return json({ conditionId: CONDITION, ...room, operatorSubjects });
      if (path === `/api/v1/markets/${CONDITION}/chat/messages` && init?.method === "POST") {
        sentBodies.push(JSON.parse(String(init.body)));
        const next = sendResponses.shift();
        if (!next) throw new Error("unexpected send");
        return next();
      }
      if (/\/(hide|pins\/[^/]+|market-chat\/mutes)$/.test(path)) {
        const body = typeof init?.body === "string" ? ` ${init.body}` : "";
        const auth = new Headers(init?.headers).get("authorization");
        moderations.push(`${init?.method} ${path}${body} (${auth})`);
        return moderationResponses.shift()?.() ?? new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request ${path}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useToastStore.setState({ toasts: [] });
  mocks.batchHandlers.clear();
  mocks.hubInvoke.mockReset();
  mocks.getParticipationScore.mockReset();
  mocks.claimPointer.mockReset();
  mocks.reconcileDelivery.mockReset();
  mocks.executeDelivery.mockReset();
});

/** A NIP-07 signer with no relay profile, or no signer for null. */
function signIn(key: string | null) {
  useSettingsStore.setState({
    nostrSignerMode: key === null ? "none" : "nip07",
    signerSource: key === null ? "none" : "nip07",
    signerConnectionStatus: key === null ? "disconnected" : "connected",
    signerPublicKey: key,
    nostrProfile: null,
  });
}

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
          walletReady={() => true}
          onWalletRequired={onWalletRequired}
          {...props}
        />
        <ToastContainer />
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
// The order form's Score shortfall dialog opens before the wallet top-up.
const SCORE_TITLE = "Top up the prepaid fee";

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
    // The row is off screen, so its profile read has not started. The avatar
    // is the neutral placeholder, linked like the name.
    const nameLink = within(authorRow as HTMLElement).getByRole("link", {
      name: "npub14242424...4qamrcaj",
    });
    expect(
      within(authorRow as HTMLElement)
        .getByTestId("profile-placeholder")
        .closest("a"),
    ).toHaveAttribute("href", nameLink.getAttribute("href"));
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

  it("colors a Buy of YES and a Sell of NO, and names each with a different direction badge", async () => {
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
    const bought = within(yes).getByTestId("super-chat-direction");
    const author = within(yes).getByRole("link", { name: /^npub/ });
    expect(author.parentElement).not.toHaveClass("flex-wrap");
    expect(author.parentElement).toContainElement(bought);
    expect(bought).toHaveAttribute("data-direction", "up");
    expect(bought).toHaveTextContent(/^Bought YES$/);
    expect(no).toHaveStyle({ borderLeftColor: "#EF4444" });
    const sold = within(no).getByTestId("super-chat-direction");
    expect(sold).toHaveAttribute("data-direction", "down");
    expect(sold).toHaveTextContent(/^Sold NO$/);
    // Buy and Sell must not look alike: each direction has its own badge colors.
    expect(bought.className).not.toEqual(sold.className);
    // The badge ends the author line.
    expect(bought.parentElement?.lastElementChild).toBe(bought);
  });

  it("names a categorical outcome and its complement in English and Japanese", async () => {
    const outcomes: SuperChatOutcomes = {
      categorical: true,
      outcomes: [{ id: "alice-route", label: "Alice", color: "#4E79A7" }],
    };
    const chats = [
      superChat("alice", { outcomeId: "alice-route", executedAt: "2026-12-05T10:00:01Z" }),
      superChat("not-alice", {
        side: "Sell",
        outcomeId: "alice-route",
        tokenSide: "Complement",
        executedAt: "2026-12-05T10:00:02Z",
      }),
    ];
    renderPanel({ superChats: chats, outcomes });
    const [alice, notAlice] = await screen.findAllByTestId("market-chat-super-chat");
    expect(alice).toHaveStyle({ borderLeftColor: "#4E79A7" });
    expect(within(alice).getByTestId("super-chat-direction")).toHaveTextContent(/^Bought Alice$/);
    expect(within(notAlice).getByTestId("super-chat-direction")).toHaveTextContent(
      /^Sold Not Alice$/,
    );
    cleanup();

    renderPanel({ superChats: chats, outcomes }, "ja");
    const [aliceJa, notAliceJa] = await screen.findAllByTestId("market-chat-super-chat");
    expect(within(aliceJa).getByTestId("super-chat-direction")).toHaveTextContent(/^Aliceを購入$/);
    expect(within(notAliceJa).getByTestId("super-chat-direction")).toHaveTextContent(
      /^Alice以外を売却$/,
    );
  });

  it("shows the verb without an outcome that the market does not list, and no badge without a side", async () => {
    renderPanel({
      superChats: [
        superChat("unknown", { outcomeId: "gone-route", executedAt: "2026-12-05T10:00:01Z" }),
        { ...superChat("no-side"), trade: null, timestamp: "2026-12-05T10:00:02Z" },
      ],
    });
    const [unknown, noSide] = await screen.findAllByTestId("market-chat-super-chat");
    expect(within(unknown).getByTestId("super-chat-direction")).toHaveTextContent(/^Bought$/);
    expect(within(noSide).queryByTestId("super-chat-direction")).not.toBeInTheDocument();
  });
});

describe("MarketChatPanel operator moderation", () => {
  const ROOM = `/api/v1/markets/${CONDITION}`;
  const logRow = (text: string) =>
    within(screen.getByRole("log"))
      .getByText(text)
      .closest("[data-testid^='market-chat-']") as HTMLElement;
  /** Open the menu of a row and list the names of its buttons. */
  const menuItems = (row: HTMLElement) => {
    fireEvent.click(within(row).getByRole("button", { name: "Moderate" }));
    return within(row)
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent);
  };
  /** Choose an action, then wait until its request settles and the menu closes. */
  async function moderate(row: HTMLElement, action: string) {
    if (!within(row).queryByRole("button", { name: action })) menuItems(row);
    fireEvent.click(within(row).getByRole("button", { name: action }));
    await waitFor(() =>
      expect(within(row).queryByRole("button", { name: action })).not.toBeInTheDocument(),
    );
  }

  async function renderRoom() {
    room = { messages: [message(1), message(2)], pins: [message(2)] };
    renderPanel({ superChats: [superChat("s1", { executedAt: "2026-12-05T10:00:05Z" })] });
    await waitFor(() => expect(entryTexts()).toEqual(["message 1", "message 2", "super s1"]));
  }

  it("shows no control to a subject outside the operator list or to a signed-out user", async () => {
    operatorSubjects = [OPERATOR];
    await renderRoom();
    expect(screen.queryByRole("button", { name: "Moderate" })).not.toBeInTheDocument();
    cleanup();

    signIn(null);
    await renderRoom();
    expect(screen.queryByRole("button", { name: "Moderate" })).not.toBeInTheDocument();
  });

  it("hides, pins, and unpins chat messages by message ID as the current pin state selects", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    await renderRoom();
    expect(menuItems(logRow("message 1"))).toEqual(["Moderate", "Hide", "Pin", "Mute"]);
    expect(menuItems(logRow("message 2"))).toEqual(["Moderate", "Hide", "Unpin", "Mute"]);
    const pins = screen.getByRole("list", { name: "Pinned messages" });
    expect(menuItems(within(pins).getByRole("listitem"))).toEqual([
      "Moderate",
      "Hide",
      "Unpin",
      "Mute",
    ]);

    await moderate(logRow("message 1"), "Pin");
    await moderate(logRow("message 2"), "Unpin");
    await moderate(logRow("message 1"), "Hide");
    expect(moderations).toEqual([
      `PUT ${ROOM}/chat/pins/${message(1).messageId} (Nostr test)`,
      `DELETE ${ROOM}/chat/pins/${message(2).messageId} (Nostr test)`,
      `POST ${ROOM}/chat/messages/${message(1).messageId}/hide (Nostr test)`,
    ]);
  });

  it("offers no mute on a message of the signed-in operator", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    room = { messages: [message(1, { authorSubject: OPERATOR, operatorBadge: true })], pins: [] };
    renderPanel();
    const row = await screen.findByTestId("market-chat-message");
    expect(menuItems(row)).toEqual(["Moderate", "Hide", "Pin"]);
  });

  it("sends one request for a double click before the menu renders again", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    await renderRoom();
    const row = logRow("message 1");
    menuItems(row);
    const hide = within(row).getByRole("button", { name: "Hide" });
    act(() => {
      fireEvent.click(hide);
      fireEvent.click(hide);
    });
    await waitFor(() =>
      expect(within(row).queryByRole("button", { name: "Hide" })).not.toBeInTheDocument(),
    );
    expect(moderations).toEqual([
      `POST ${ROOM}/chat/messages/${message(1).messageId}/hide (Nostr test)`,
    ]);
  });

  it("hides a super chat as a comment, with hide as its only action", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    await renderRoom();
    expect(menuItems(logRow("super s1"))).toEqual(["Moderate", "Hide"]);
    await moderate(logRow("super s1"), "Hide");
    expect(moderations).toEqual([`POST ${ROOM}/comments/s1/hide (Nostr test)`]);
  });

  it("mutes the author only after one confirmation", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    await renderRoom();
    const row = logRow("message 1");
    menuItems(row);
    fireEvent.click(within(row).getByRole("button", { name: "Mute" }));
    expect(within(row).getByText("Mute this author in every chat?")).toBeVisible();
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    expect(within(row).queryByText("Mute this author in every chat?")).not.toBeInTheDocument();
    expect(moderations).toEqual([]);

    menuItems(row);
    fireEvent.click(within(row).getByRole("button", { name: "Mute" }));
    await moderate(row, "Mute");
    const body = JSON.stringify({ subject: AUTHOR, muted: true });
    expect(moderations).toEqual([`POST /api/v1/market-chat/mutes ${body} (Nostr test)`]);
  });

  it("shows a short refusal for 403 and 409 and changes nothing", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    moderationResponses = [
      () => problem(403, "market-chat-operator-required"),
      () => problem(409, "market-chat-stale-mutation"),
      () => problem(409, "market-chat-pin-limit"),
    ];
    await renderRoom();
    await moderate(logRow("message 1"), "Hide");
    expect(await screen.findByText("Only an operator can do this.")).toBeVisible();
    await moderate(logRow("message 1"), "Pin");
    expect(await screen.findByText("Another change came first. Try again.")).toBeVisible();
    await moderate(logRow("message 1"), "Pin");
    expect(await screen.findByText("The chat has 8 pins. Unpin one first.")).toBeVisible();
    expect(entryTexts()).toEqual(["message 1", "message 2", "super s1"]);
  });

  it("shows the general failure, not the stale text, for a 404", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    moderationResponses = [() => problem(404, "market-chat-message-not-found")];
    await renderRoom();
    await moderate(logRow("message 1"), "Hide");
    expect(await screen.findByText("The action did not complete.")).toBeVisible();
    expect(screen.queryByText("Another change came first. Try again.")).not.toBeInTheDocument();
  });

  it("labels the operator menu in Japanese", async () => {
    operatorSubjects = [OPERATOR];
    signIn(OPERATOR);
    room = { messages: [message(1)], pins: [] };
    renderPanel({}, "ja");
    const row = await screen.findByTestId("market-chat-message");
    fireEvent.click(within(row).getByRole("button", { name: "管理" }));
    expect(within(row).getByRole("button", { name: "非表示" })).toBeVisible();
    expect(within(row).getByRole("button", { name: "ピン留め" })).toBeVisible();
    expect(within(row).getByRole("button", { name: "ミュート" })).toBeVisible();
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
      expect.objectContaining({ mintUrl: DEFAULT_MINT_URL, requestedAmount: "7000" }),
    );
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]).toEqual(sentBodies[0]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("pays no Score with the ecash of another mint and names the mint to select", async () => {
    useWalletStore.setState({ activeMintUrl: "https://old-mint.example" });
    renderPanel();
    sendResponses.push(scoreRequired);
    type("hello");
    fireEvent.click(sendButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(new URL(DEFAULT_MINT_URL).host);
    expect(composer()).toHaveValue("hello");
    expect(mocks.claimPointer).not.toHaveBeenCalled();
    expect(mocks.executeDelivery).not.toHaveBeenCalled();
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
      "Your prepaid fee balance is below the chat minimum. The message was not sent.",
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
      "The prepaid fee payment did not finish.",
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

  it("opens the Score shortfall of a hidden chat only when the chat shows again", async () => {
    const delivery = deferred<never>();
    const deliveryStarted = deferred();
    mocks.executeDelivery.mockImplementationOnce(() => {
      deliveryStarted.resolve();
      return delivery.promise;
    });
    const panel = (shown: boolean) => (
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>
          <ChatShown.Provider value={shown}>
            <MarketChatPanel
              conditionId={CONDITION}
              superChats={[]}
              outcomes={YES_NO}
              walletReady={() => true}
              onWalletRequired={vi.fn()}
            />
          </ChatShown.Provider>
        </MemoryRouter>
      </I18nextProvider>
    );
    const opened = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    const { rerender } = render(panel(true));
    sendResponses.push(scoreRequired, accepted("hello"));
    type("hello");
    fireEvent.click(sendButton());
    await deliveryStarted.promise;

    // The reader looks at another tab of a phone. Then the wallet is found short.
    rerender(panel(false));
    delivery.reject(new BrowserParticipationScoreInsufficientBalanceError(2_000));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    // A dialog in the hidden chat would block the page without a visible box.
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opened).not.toHaveBeenCalled();
    expect(composer()).toHaveValue("hello");

    rerender(panel(true));

    const shortfall = await screen.findByRole("dialog", { name: SCORE_TITLE });
    expect(opened).toHaveBeenCalledOnce();
    // The message still waits for its Score.
    expect(sentBodies).toHaveLength(1);
    fireEvent.click(within(shortfall).getByRole("button", { name: "Top Up" }));
    fireEvent.click(await screen.findByText("Simulate top-up success"));
    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(sentBodies).toHaveLength(2);
  });

  it("starts no payment when the panel unmounts while the top-up is open", async () => {
    mocks.executeDelivery.mockRejectedValueOnce(
      new BrowserParticipationScoreInsufficientBalanceError(2_000),
    );
    const { unmount } = renderPanel();
    sendResponses.push(scoreRequired);
    type("hello");
    fireEvent.click(sendButton());
    await screen.findByRole("dialog", { name: SCORE_TITLE });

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

  it("shows the order form's Score shortfall only when the wallet cannot pay, then tops up, buys and resends", async () => {
    renderPanel();
    sendResponses.push(scoreRequired, accepted("hello"));
    mocks.executeDelivery.mockRejectedValueOnce(
      new BrowserParticipationScoreInsufficientBalanceError(2_000),
    );
    type("hello");
    fireEvent.click(sendButton());

    const shortfall = await screen.findByRole("dialog", { name: SCORE_TITLE });
    expect(within(shortfall).getByRole("heading", { name: SCORE_TITLE })).toBeInTheDocument();
    expect(shortfall).toHaveTextContent("The prepaid fee requires 7 sats");
    expect(shortfall).toHaveTextContent("short by 5 sats");
    expect(mocks.overlayRenders).toBe(0);
    fireEvent.click(within(shortfall).getByRole("button", { name: "Top Up" }));
    const overlay = await screen.findByRole("dialog", { name: "Top Up Wallet" });
    expect(screen.queryByRole("dialog", { name: SCORE_TITLE })).not.toBeInTheDocument();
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
      "Your prepaid fee balance is below the chat minimum. The message was not sent.",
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
    const shortfall = await screen.findByRole("dialog", { name: SCORE_TITLE });
    expect(within(shortfall).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    fireEvent.click(within(shortfall).getByRole("button", { name: "Top Up" }));
    const overlay = await screen.findByRole("dialog", { name: "Top Up Wallet" });
    expect(within(overlay).getByTestId("top-up-deficit")).toHaveTextContent("7000");
    fireEvent.click(within(overlay).getByText("Cancel top-up"));

    expect(await screen.findByTestId("market-chat-send-error")).toHaveTextContent(
      "The prepaid fee payment did not finish. The message was not sent.",
    );
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("hello");
    expect(sentBodies).toHaveLength(1);
  });

  it("checks the wallet again on Retry when wallet recovery is unavailable, then buys and resends", async () => {
    renderPanel();
    sendResponses.push(scoreRequired, accepted("hello"));
    mocks.executeDelivery.mockRejectedValueOnce(
      new BrowserParticipationScoreAssetUnavailableError(null),
    );
    type("hello");
    fireEvent.click(sendButton());
    const shortfall = await screen.findByRole("dialog", { name: SCORE_TITLE });
    fireEvent.click(within(shortfall).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(mocks.executeDelivery).toHaveBeenCalledTimes(2);
    expect(mocks.overlayRenders).toBe(0);
    expect(sentBodies).toHaveLength(2);
  });

  it("names the Score shortfall in Japanese", async () => {
    renderPanel({}, "ja");
    sendResponses.push(scoreRequired);
    mocks.executeDelivery.mockRejectedValueOnce(
      new BrowserParticipationScoreInsufficientBalanceError(2_000),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "チャットメッセージ" }), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: "送信" }));

    const title = "前払い手数料をチャージ";
    const shortfall = await screen.findByRole("dialog", { name: title });
    expect(within(shortfall).getByRole("heading", { name: title })).toBeInTheDocument();
    expect(within(shortfall).getByRole("button", { name: "チャージ" })).toBeInTheDocument();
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

  it.each(incompleteAccounts)("keeps chat through %s", async (label, device) => {
    signIn(label === "Reconnect" ? null : accountKey);
    storeBrowserAccount(device);
    const dialog = useLoginDialogStore.getState();
    renderPanel({ walletReady: accountReady, onWalletRequired: dialog.openLogin });
    type("hello");
    fireEvent.click(sendButton());
    await waitFor(() => expect(useLoginDialogStore.getState().isOpen).toBe(true));
    act(() => {
      signIn(accountKey);
      storeBrowserAccount({});
      dialog.closeLogin();
    });
    expect(sentBodies).toEqual([]);
    expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("hello");
  });

  it("labels the composer in Japanese", async () => {
    renderPanel({}, "ja");
    expect(screen.getByRole("textbox", { name: "チャットメッセージ" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "送信" })).toBeInTheDocument();
  });
});
