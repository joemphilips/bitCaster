import { storeBrowserAccount } from "@/test/secretWriterTabs";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { MyPage, UserRoute } from "../MyPage";
import { ToastContainer } from "@/components/ui/Toast";
import { getNdk } from "@/lib/nostr";
import { stubContactRelay } from "@/test/pushTestBrowser";
import { useFollowStore } from "@/stores/follows";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";

// No relay answers: the page then shows the key and the stored profile.
vi.mock("@/lib/browserProfileRelay", () => ({
  queryBrowserProfileRelayFilters: vi.fn(async () => {}),
}));
vi.mock("@bitcaster/client-sdk/primalProfileIndexer", () => ({
  readPrimalProfileStats: vi.fn(async () => null),
  readPrimalRecentNotes: vi.fn(async () => []),
}));
vi.mock("@/lib/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nostr")>()),
  fetchPublicNostrProfile: vi.fn(async () => null),
}));
const getMarkets = vi.hoisted(() => vi.fn());
vi.mock("@/lib/markets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/markets")>()),
  getMarkets,
}));
// The funds part has its own tests. Here it counts how often it starts.
const portfolioStarts = vi.hoisted(() => ({ count: 0 }));
vi.mock("../PortfolioPage", () => ({
  PortfolioPage: function PortfolioPage() {
    useEffect(() => {
      portfolioStarts.count += 1;
    }, []);
    return <div data-testid="funds">Funds of this wallet</div>;
  },
}));

const pubkey = getPublicKey(new Uint8Array(32).fill(9));
const npub = nip19.npubEncode(pubkey);
const other = nip19.npubEncode(getPublicKey(new Uint8Array(32).fill(7)));
const SHORT_KEY = `${npub.slice(0, 12)}...${npub.slice(-8)}`;

function logIn() {
  getNdk().signer = new NDKPrivateKeySigner("09".repeat(32));
  storeBrowserAccount({ pairedPubkey: pubkey, mode: "nip07" });
  useSettingsStore.setState({
    signerConnectionStatus: "connected",
    signerPublicKey: pubkey,
    nostrProfile: {
      pubkey,
      avatar: "",
      displayName: "Me",
      nip05: "",
      nip05verified: false,
      bio: "",
    },
  });
}

function Place() {
  const location = useLocation();
  return <output data-testid="place">{location.pathname + location.search}</output>;
}

function renderAt(route: string) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/portfolio" element={<MyPage />} />
        <Route path="/user/:pubkey" element={<UserRoute />} />
        <Route path="/settings" element={<div>Settings list</div>} />
      </Routes>
      <Place />
      <ToastContainer />
    </MemoryRouter>,
  );
}

const follows = (first: Element, second: Element) =>
  !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

beforeEach(async () => {
  portfolioStarts.count = 0;
  stubContactRelay();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ pubkeys: [], eventId: null, createdAt: null })),
  );
  await useFollowStore.getState().load(null);
  useToastStore.setState({ toasts: [] });
  useSettingsStore.setState({
    relays: [{ url: "wss://one.example", connectionStatus: "disconnected" as const }],
    profileIndexerEnabled: true,
    nostrProfile: null,
    nostrProfileFetchStatus: "idle",
    language: "en",
    signerConnectionStatus: "disconnected",
    signerPublicKey: null,
  });
  getMarkets.mockResolvedValue({ markets: [], nextCursor: null, lastSuccessfulRefreshAt: "" });
});

afterEach(() => {
  getNdk().signer = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("My page", () => {
  it("shows a title, the gear and the funds part without an account, and reads no profile", async () => {
    const user = userEvent.setup();
    renderAt("/portfolio");

    expect(screen.getByRole("heading", { level: 1, name: "My page" })).toBeVisible();
    expect(screen.getByTestId("funds")).toBeVisible();
    expect(screen.queryByTestId("profile-header")).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(getMarkets).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByTestId("place")).toHaveTextContent("/settings");
  });

  it("shows the own profile above the funds, and the own markets and notes below them", async () => {
    logIn();
    renderAt("/portfolio");

    const head = screen.getByTestId("profile-header");
    const funds = screen.getByTestId("funds");
    // No relay has a profile, so the name is the one that this browser stored for the key.
    expect(screen.getByRole("heading", { level: 1, name: "Me" })).toBeVisible();
    expect(within(head).getByText(SHORT_KEY)).toBeVisible();
    expect(screen.queryByRole("heading", { name: "My page" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit profile" })).toBeVisible();
    expect(follows(head, funds)).toBe(true);
    const markets = await screen.findByRole("region", { name: "Your markets" });
    expect(follows(funds, markets)).toBe(true);
    expect(follows(markets, screen.getByRole("region", { name: "Notes" }))).toBe(true);
    expect(getMarkets).toHaveBeenCalledWith(expect.objectContaining({ creatorPubkey: pubkey }));
    await waitFor(() => expect(head).toHaveAttribute("aria-busy", "false"));
  });

  it("shows the stored name and text of the own key, without its control characters", async () => {
    logIn();
    useSettingsStore.setState({
      nostrProfile: {
        pubkey,
        avatar: "",
        displayName: "Sato\u202Eshi\n Trader",
        nip05: "",
        nip05verified: false,
        bio: "Line one\nLine two\u202E",
      },
    });
    renderAt("/portfolio");

    expect(screen.getByRole("heading", { level: 1, name: "Satoshi Trader" })).toBeVisible();
    expect(screen.getByTestId("profile-about").textContent).toBe("Line one\nLine two");
    await waitFor(() =>
      expect(screen.getByTestId("profile-header")).toHaveAttribute("aria-busy", "false"),
    );
    // The name stays after the relays answered without a profile.
    expect(screen.getByRole("heading", { level: 1, name: "Satoshi Trader" })).toBeVisible();
  });

  it("names the page with the short key when the stored profile belongs to another key", async () => {
    logIn();
    useSettingsStore.setState({
      nostrProfile: {
        pubkey: "7".repeat(64),
        avatar: "",
        displayName: "Someone else",
        nip05: "",
        nip05verified: false,
        bio: "Another text",
      },
    });
    renderAt("/portfolio");

    expect(screen.getByRole("heading", { level: 1, name: SHORT_KEY })).toBeVisible();
    expect(screen.queryByText("Someone else")).toBeNull();
    expect(screen.queryByText("Another text")).toBeNull();
  });

  it("opens the settings list from the gear when an account is connected", async () => {
    const user = userEvent.setup();
    logIn();
    renderAt("/portfolio");

    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByTestId("place")).toHaveTextContent("/settings");
  });

  it("copies the link of the public page, which is the page other people see", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    logIn();
    renderAt("/portfolio");

    await user.click(screen.getByRole("button", { name: "Share" }));

    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/user/${npub}`);
    expect(await screen.findByText("Link copied to clipboard")).toBeVisible();
  });

  it("keeps the funds part in place when the account connects", async () => {
    renderAt("/portfolio");
    expect(portfolioStarts.count).toBe(1);

    act(() => logIn());

    expect(await screen.findByTestId("profile-header")).toBeVisible();
    expect(portfolioStarts.count).toBe(1);
  });
});

describe("the page of one key", () => {
  it("is My page for the key of the connected account", async () => {
    logIn();
    renderAt(`/user/${npub}`);

    expect(screen.getByTestId("funds")).toBeVisible();
    expect(screen.getByRole("button", { name: "Settings" })).toBeVisible();
    expect(await screen.findByRole("region", { name: "Your markets" })).toBeVisible();
  });

  it("is My page for the hex form of the own key too", async () => {
    logIn();
    renderAt(`/user/${pubkey}`);

    expect(screen.getByTestId("funds")).toBeVisible();
    expect(screen.getByRole("button", { name: "Settings" })).toBeVisible();
  });

  it("never shows funds on the page of another key", async () => {
    logIn();
    renderAt(`/user/${other}`);

    expect(await screen.findByTestId("profile-header")).toBeVisible();
    expect(screen.queryByTestId("funds")).toBeNull();
    expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    // The stored name belongs to the own key. Another page never shows it.
    expect(screen.queryByText("Me")).toBeNull();
  });

  it("never shows funds on the own key without a connected account", async () => {
    renderAt(`/user/${npub}`);

    expect(await screen.findByTestId("profile-header")).toBeVisible();
    expect(screen.queryByTestId("funds")).toBeNull();
  });
});
