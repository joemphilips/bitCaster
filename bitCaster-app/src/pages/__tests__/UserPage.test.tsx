import { storeBrowserAccount } from "@/test/secretWriterTabs";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { finalizeEvent, getPublicKey, type Event } from "nostr-tools/pure";
import type { Filter } from "nostr-tools/filter";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import type { NostrProfileIndexerStats } from "@bitcaster/client-sdk/primalProfileIndexer";
import type { NostrRecentNote } from "@bitcaster/client-sdk/nostrProfilePage";
import { UserPage } from "../UserPage";
import i18n from "@/i18n";
import { ToastContainer } from "@/components/ui/Toast";
import { getNdk } from "@/lib/nostr";
import { stubContactRelay } from "@/test/pushTestBrowser";
import { useFollowStore } from "@/stores/follows";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import type { Market } from "@/types/market";
import { defaultProfileIconSource } from "@/test/defaultProfileIcon";

type RelayBehavior =
  | ((filters: readonly Filter[], onEvent: (event: Event) => void) => void)
  | Error;
const relayBehavior = vi.hoisted(() => new Map<string, RelayBehavior>());
const relayTransport = vi.hoisted(() => ({
  queryBrowserProfileRelayFilters: vi.fn(
    async (url: string, filters: readonly Filter[], onEvent: (event: Event) => void) => {
      const behavior = relayBehavior.get(url);
      if (behavior instanceof Error) throw behavior;
      behavior?.(filters, onEvent);
    },
  ),
}));
vi.mock("@/lib/browserProfileRelay", () => relayTransport);
const readPrimalProfileStats = vi.hoisted(() =>
  vi.fn<(pubkey: string) => Promise<NostrProfileIndexerStats | null>>(),
);
const readPrimalRecentNotes = vi.hoisted(() =>
  vi.fn<(pubkey: string) => Promise<NostrRecentNote[] | null>>(),
);
vi.mock("@bitcaster/client-sdk/primalProfileIndexer", () => ({
  readPrimalProfileStats,
  readPrimalRecentNotes,
}));
const verifyNip05Address = vi.hoisted(() =>
  vi.fn<(address: string, pubkey: string) => Promise<boolean>>(),
);
// Keep the real host rule: the SDK URL checks import it from this module.
vi.mock("@bitcaster/client-sdk/nip05Verification", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@bitcaster/client-sdk/nip05Verification")>()),
  verifyNip05Address,
}));
const fetchPublicNostrProfile = vi.hoisted(() => vi.fn());
// The follow store signs with the real signer and the real engine client.
vi.mock("@/lib/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/nostr")>()),
  fetchPublicNostrProfile,
}));
const getMarkets = vi.hoisted(() => vi.fn());
vi.mock("@/lib/markets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/markets")>()),
  getMarkets,
  getMarketThumbnail: (market: { imageUrl?: string }) => market.imageUrl || null,
}));

const key = new Uint8Array(32).fill(9);
const pubkey = getPublicKey(key);
const npub = nip19.npubEncode(pubkey);
const relays = ["wss://one.example", "wss://two.example"];
const sign = (kind: number, content: string, created_at: number, tags: string[][] = []) =>
  finalizeEvent({ kind, created_at, tags, content }, key);

const profileEvent = (metadata: Record<string, unknown>) => sign(0, JSON.stringify(metadata), 50);
const followList = sign(3, "", 40, [
  ["p", "a".repeat(64)],
  ["p", "b".repeat(64)],
]);
const notes = [
  sign(1, "older note", 100),
  sign(1, "newest note", 300),
  sign(1, "middle note", 200),
];
const stats: NostrProfileIndexerStats = {
  followersCount: 1234,
  followsCount: 2,
  noteCount: 3,
  replyCount: 4,
  firstActivityAt: Date.UTC(2022, 11, 14) / 1000,
};
const market = {
  id: "c".repeat(64),
  title: "Will the oracle publish?",
  creatorPubkey: pubkey,
  state: "open",
  imageUrl: "",
} as unknown as Market;

function serve(url: string, events: Event[]) {
  relayBehavior.set(url, (filters, onEvent) => {
    for (const event of events)
      if (filters.some((filter) => filter.kinds?.includes(event.kind))) onEvent(event);
  });
}

const shortNpub = `${npub.slice(0, 12)}...${npub.slice(-8)}`;

function engine() {
  let list: Event | undefined;
  const requests: Array<{ method: string; path: string; signed: boolean }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const { pathname } = new URL(String(input));
      const method = init.method ?? "GET";
      const signed = new Headers(init.headers).get("authorization")?.startsWith("Nostr ") ?? false;
      requests.push({ method, path: pathname, signed });
      if (method === "PUT") list = JSON.parse(String(init.body)).contactList;
      return Response.json({
        pubkeys: list?.tags.map((tag) => tag[1]) ?? [],
        eventId: list?.id ?? null,
        createdAt: list?.created_at ?? null,
      });
    }),
  );
  return { requests };
}

const VIEWER_KEY = "11".repeat(32);
const viewer = getPublicKey(new Uint8Array(32).fill(0x11));

function logIn(signerKey: string, subject: string) {
  getNdk().signer = new NDKPrivateKeySigner(signerKey);
  useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: subject });
  storeBrowserAccount({ pairedPubkey: subject, mode: "nip07" });
}

function renderPage(route = `/user/${npub}`) {
  return render(
    <MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/user/:pubkey" element={<UserPage />} />
        <Route path="/markets/:id" element={<div>Market page</div>} />
      </Routes>
      <ToastContainer />
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  fetchPublicNostrProfile.mockResolvedValue(null);
  relayBehavior.clear();
  stubContactRelay();
  engine();
  await useFollowStore.getState().load(null);
  useLoginDialogStore.setState({ isOpen: false });
  useToastStore.setState({ toasts: [] });
  useSettingsStore.setState({
    relays: relays.map((url) => ({ url, connectionStatus: "disconnected" as const })),
    profileIndexerEnabled: true,
    nostrProfile: null,
    nostrProfileFetchStatus: "idle",
    language: "en",
    signerConnectionStatus: "disconnected",
    signerPublicKey: null,
  });
  // Only a production build asks the public indexer.
  vi.stubEnv("PROD", true);
  readPrimalProfileStats.mockResolvedValue(stats);
  readPrimalRecentNotes.mockResolvedValue([]);
  verifyNip05Address.mockResolvedValue(false);
  getMarkets.mockResolvedValue({
    markets: [market],
    nextCursor: null,
    lastSuccessfulRefreshAt: "",
  });
});

afterEach(() => {
  getNdk().signer = undefined;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("UserPage", () => {
  it("shows the relay profile, follow count, indexer statistics, notes and created markets", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const avatar = `/api/v1/nostr-profiles/${pubkey}/picture?v=xyz`;
    fetchPublicNostrProfile.mockResolvedValue({ pubkey, avatar });
    const metadata = profileEvent({
      name: "alice",
      display_name: "Alice Oracle",
      about: "I publish sports results.",
      picture: "https://img.example/alice.png",
      banner: "https://img.example/banner.jpg",
      website: "https://alice.example",
    });
    serve(relays[0]!, [metadata, followList, ...notes]);
    serve(relays[1]!, [notes[0]!]);
    renderPage();

    expect(await screen.findByRole("heading", { name: "Alice Oracle" })).toBeInTheDocument();
    expect(screen.getByText("@alice")).toBeInTheDocument();
    expect(screen.getByText("I publish sports results.")).toBeInTheDocument();
    const banner = screen.getByTestId("profile-banner");
    expect(banner).toHaveAttribute("src", "https://img.example/banner.jpg");
    expect(banner).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(screen.getByTestId("profile-picture")).toHaveAttribute("src", avatar);
    expect(screen.getByTestId("profile-picture")).toHaveAttribute("referrerpolicy", "no-referrer");
    const website = screen.getByRole("link", { name: "alice.example" });
    expect(website).toHaveAttribute("href", "https://alice.example/");
    expect(website).toHaveAttribute("rel", "noopener noreferrer");
    expect(await screen.findByText("2 following")).toBeInTheDocument();
    expect(await screen.findByText("1,234 followers via Primal")).toBeInTheDocument();
    expect(screen.getByText("First seen by Primal in December 2022")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen
          .getAllByTestId("profile-note")
          .map((note) => note.querySelector("[data-user-content]")),
      ).not.toContain(null),
    );
    await waitFor(() =>
      expect(screen.getAllByTestId("profile-note").map((note) => note.textContent)).toEqual([
        expect.stringContaining("newest note"),
        expect.stringContaining("middle note"),
        expect.stringContaining("older note"),
      ]),
    );
    const markets = screen.getByRole("region", { name: "Markets created by this user" });
    expect(
      await within(markets).findByRole("link", { name: /Will the oracle publish\?/ }),
    ).toHaveAttribute("href", `/markets/${market.id}`);
    expect(getMarkets).toHaveBeenCalledWith(
      expect.objectContaining({ creatorPubkey: pubkey, state: "All" }),
    );
    expect(readPrimalProfileStats).toHaveBeenCalledWith(pubkey, expect.anything());
    expect(readPrimalRecentNotes).not.toHaveBeenCalled();

    expect(screen.getByText(shortNpub)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy Nostr ID" }));
    expect(writeText).toHaveBeenCalledWith(npub);
    expect(await screen.findByRole("status")).toHaveTextContent("Nostr ID copied.");
  });

  it("lists markets signed by this oracle separately from markets it created", async () => {
    getMarkets.mockImplementation(async (params) => ({
      markets:
        params.oraclePubkey === pubkey
          ? [market, { ...market, id: "other", creatorPubkey: "d".repeat(64), title: "Other" }]
          : [market],
    }));
    renderPage();
    const oracles = await screen.findByRole("region", { name: "Markets as oracle" });
    expect(within(oracles).getByRole("link")).toHaveAttribute("href", "/markets/other");
    expect(getMarkets).toHaveBeenCalledWith(
      expect.objectContaining({ oraclePubkey: pubkey, state: "All" }),
    );
    expect(screen.getByText(market.title)).toBeVisible();
  });

  it("hides the oracle section when the user created every oracle market", async () => {
    getMarkets.mockResolvedValue({ markets: [market] });
    renderPage();
    await screen.findByText(market.title);
    expect(screen.queryByRole("region", { name: "Markets as oracle" })).toBeNull();
  });

  it("labels a created market as resolved only when its outcome is known", async () => {
    getMarkets.mockResolvedValue({
      markets: [
        market,
        { ...market, id: "d".repeat(64), title: "Past deadline", state: "closed" },
        {
          ...market,
          id: "e".repeat(64),
          title: "Answered",
          state: "closed",
          finalOutcome: "Yes",
        },
      ],
      nextCursor: null,
      lastSuccessfulRefreshAt: "",
    });
    serve(relays[0]!, [profileEvent({ name: "alice" })]);
    renderPage();

    const markets = screen.getByRole("region", { name: "Markets created by this user" });
    const label = async (name: string) =>
      (await within(markets).findByRole("link", { name: new RegExp(name) })).textContent;
    expect(await label("Will the oracle publish")).toContain("Active");
    expect(await label("Past deadline")).toContain("Awaiting resolution");
    expect(await label("Past deadline")).not.toMatch(/resolved|closed/i);
    expect(await label("Answered")).toContain("Resolved");
  });

  it("hides indexer values without an error when the indexer fails", async () => {
    readPrimalProfileStats.mockResolvedValue(null);
    serve(relays[0]!, [profileEvent({ name: "alice" }), followList, ...notes]);
    renderPage();

    expect(await screen.findByText("2 following")).toBeInTheDocument();
    await waitFor(() => expect(readPrimalProfileStats).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId("indexer-loading")).not.toBeInTheDocument());
    expect(screen.queryByText(/followers?/)).not.toBeInTheDocument();
    expect(screen.queryByText(/First seen/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/indexer|Primal/i)).not.toBeInTheDocument();
    expect(await screen.findAllByTestId("profile-note")).toHaveLength(3);
  });

  it("does not contact the indexer in a development build", async () => {
    vi.stubEnv("PROD", false);
    serve(relays[0]!, [profileEvent({ name: "alice" }), followList]);
    renderPage(`/user/${pubkey}`);

    expect(await screen.findByText("2 following")).toBeInTheDocument();
    expect(readPrimalProfileStats).not.toHaveBeenCalled();
    expect(readPrimalRecentNotes).not.toHaveBeenCalled();
    expect(screen.queryByText(/followers?/)).not.toBeInTheDocument();
  });

  it("does not contact the indexer when the setting is off", async () => {
    useSettingsStore.setState({ profileIndexerEnabled: false });
    serve(relays[0]!, [profileEvent({ name: "alice" }), followList]);
    renderPage(`/user/${pubkey}`);

    expect(await screen.findByText("2 following")).toBeInTheDocument();
    expect(readPrimalProfileStats).not.toHaveBeenCalled();
    expect(screen.queryByText(/followers?/)).not.toBeInTheDocument();
  });

  it("reads each selected relay with one request for the profile, the follow list, the notes and the links", async () => {
    serve(relays[0]!, [profileEvent({ name: "alice" }), followList, ...notes]);
    serve(relays[1]!, []);
    renderPage();

    expect(await screen.findByText("2 following")).toBeInTheDocument();
    expect(await screen.findAllByTestId("profile-note")).toHaveLength(3);
    expect(
      relayTransport.queryBrowserProfileRelayFilters.mock.calls.map(([url, filters]) => [
        url,
        filters.map((filter) => filter.kinds),
      ]),
    ).toEqual(relays.map((url) => [url, [[0], [3], [1], [10011]]]));
  });

  it("reads every selected relay, not only the first three", async () => {
    const selected = [...relays, "wss://three.example", "wss://four.example"];
    useSettingsStore.setState({
      relays: selected.map((url) => ({ url, connectionStatus: "disconnected" as const })),
    });
    serve(relays[0]!, [profileEvent({ name: "alice" })]);
    serve(selected[3]!, [followList, ...notes]);
    renderPage();

    expect(await screen.findByText("2 following")).toBeInTheDocument();
    expect(await screen.findAllByTestId("profile-note")).toHaveLength(3);
    expect(relayTransport.queryBrowserProfileRelayFilters.mock.calls.map(([url]) => url)).toEqual(
      selected,
    );
  });

  it("drops a note dated after the Date range and still shows the page", async () => {
    serve(relays[0]!, [
      profileEvent({ name: "alice" }),
      sign(1, "far future note", 9_000_000_000_000),
      ...notes,
    ]);
    renderPage();

    await waitFor(() => expect(screen.getAllByTestId("profile-note")).toHaveLength(3));
    expect(screen.getByRole("heading", { name: "alice" })).toBeInTheDocument();
    expect(screen.queryByText("far future note")).not.toBeInTheDocument();
  });

  it("keeps a profile render failure inside the page", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      getMarkets.mockResolvedValue({
        markets: [{ ...market, state: "paused" }],
        nextCursor: null,
        lastSuccessfulRefreshAt: "",
      });
      serve(relays[0]!, [profileEvent({ name: "alice" })]);
      render(
        <MemoryRouter initialEntries={[`/user/${npub}`]}>
          <p>App shell</p>
          <Routes>
            <Route path="/user/:pubkey" element={<UserPage />} />
          </Routes>
        </MemoryRouter>,
      );

      expect(await screen.findByText("This profile could not be shown.")).toBeInTheDocument();
      expect(screen.getByText("App shell")).toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("shows the short Nostr ID when the profile names have no visible character", async () => {
    serve(relays[0]!, [profileEvent({ name: "\u3164", display_name: "\u200B\u2060" })]);
    const { container } = renderPage();

    await waitFor(() =>
      expect(container.querySelector("header")).toHaveAttribute("aria-busy", "false"),
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(shortNpub);
    expect(screen.queryByText(/^@/)).not.toBeInTheDocument();
    // The title already shows the short Nostr ID. The copy control does not repeat it.
    expect(screen.getAllByText(shortNpub)).toHaveLength(1);
    // The copy control sits on the heading line, not alone on its own line.
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading.parentElement).toContainElement(
      screen.getByRole("button", { name: "Copy Nostr ID" }),
    );
    expect(heading.parentElement).toHaveClass("flex", "items-center");
  });

  it("reports a failed Nostr ID copy from its compact control", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    serve(relays[0]!, [profileEvent({ display_name: "Frank" })]);
    renderPage();

    await screen.findByRole("heading", { name: "Frank" });
    const copy = screen.getByRole("button", { name: "Copy Nostr ID" });
    // The profile header uses a smaller control than the market and comment controls.
    expect(copy).toHaveClass("p-1.5");
    expect(copy.querySelector("svg")).toHaveClass("h-3.5", "w-3.5");
    await user.click(copy);
    expect(await screen.findByRole("status")).toHaveTextContent("Could not copy the Nostr ID.");
    expect(useToastStore.getState().toasts).toEqual([
      expect.objectContaining({ type: "error", message: "Could not copy the Nostr ID." }),
    ]);
  });

  it("keeps the copy control beside the short Nostr ID when the profile has a name", async () => {
    serve(relays[0]!, [profileEvent({ display_name: "Frank" })]);
    renderPage();

    const heading = await screen.findByRole("heading", { name: "Frank" });
    const copy = screen.getByRole("button", { name: "Copy Nostr ID" });
    expect(heading).not.toContainElement(copy);
    expect(copy.parentElement).toContainElement(screen.getByText(shortNpub));
  });

  it.each([
    {
      language: "en",
      contact: "Contact on Nostr",
      rows: ["View on the web", "Open in a Nostr app", "Copy Nostr ID"],
      copied: "Nostr ID copied.",
      region: "Markets created by this user",
    },
    {
      language: "ja",
      contact: "Nostrで連絡",
      rows: ["ウェブで見る", "Nostrアプリで開く", "Nostr IDをコピー"],
      copied: "Nostr IDをコピーしました。",
      region: "このユーザーが作成したマーケット",
    },
  ])(
    "offers three ways to contact the user, and a copy control beside the ID ($language)",
    async ({ language, contact, rows, copied, region }) => {
      await i18n.changeLanguage(language);
      try {
        const user = userEvent.setup();
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText },
        });
        serve(relays[0]!, [profileEvent({ display_name: "Frank" })]);
        renderPage();

        await screen.findByRole("heading", { name: "Frank" });
        expect(document.querySelector('a[href*="njump.me"], a[href^="nostr:"]')).toBeNull();
        const trigger = screen.getByRole("button", { name: contact });
        await user.click(trigger);
        const menu = screen.getByRole("group", { name: contact });
        expect([...menu.children].map((row) => row.textContent)).toEqual(rows);
        const [web, app, copy] = [...menu.children] as HTMLElement[];
        expect(web).toHaveAttribute("href", `https://njump.me/${npub}`);
        expect(web).toHaveAttribute("target", "_blank");
        expect(web).toHaveAttribute("rel", "noopener noreferrer");
        expect(app).toHaveAttribute("href", `nostr:${npub}`);
        expect(app).not.toHaveAttribute("target");

        await user.click(copy!);
        expect(writeText).toHaveBeenCalledWith(npub);
        expect(await screen.findByText(copied)).toBeInTheDocument();
        expect(menu).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
        // The control beside the ID stays when the menu is closed.
        await user.click(screen.getByRole("button", { name: rows[2]! }));
        expect(writeText).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("region", { name: region })).toBeInTheDocument();
      } finally {
        await i18n.changeLanguage("en");
      }
    },
  );

  it("opens the contact menu with the keyboard and returns the focus with Escape", async () => {
    const user = userEvent.setup();
    renderPage();
    const trigger = screen.getByRole("button", { name: "Contact on Nostr" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    trigger.focus();
    await user.keyboard("{Enter}");
    const menu = screen.getByRole("group", { name: "Contact on Nostr" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    for (const row of [...menu.children]) {
      await user.tab();
      expect(row).toHaveFocus();
    }
    await user.keyboard("{Escape}");
    expect(menu).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it.each([
    ["a second click", (user: UserEvent, trigger: Element) => user.click(trigger)],
    ["a click outside", (user: UserEvent) => user.click(screen.getByRole("heading", { level: 1 }))],
    ["Tab after the last row", (user: UserEvent) => user.tab()],
  ])("closes the contact menu on %s", async (_name, close) => {
    const user = userEvent.setup();
    renderPage();
    const trigger = screen.getByRole("button", { name: "Contact on Nostr" });
    await user.click(trigger);
    const menu = screen.getByRole("group", { name: "Contact on Nostr" });
    act(() => (menu.lastElementChild as HTMLElement).focus());
    await close(user, trigger);
    expect(menu).not.toBeInTheDocument();
  });

  it("keeps the contact menu open when the focus goes to nothing or to an ancestor", async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    const trigger = screen.getByRole("button", { name: "Contact on Nostr" });
    await user.click(trigger);
    // The window lost the focus, or Safari moved it on a mouse press.
    for (const relatedTarget of [null, container]) fireEvent.blur(trigger, { relatedTarget });
    expect(screen.getByRole("group", { name: "Contact on Nostr" })).toBeVisible();
  });

  it.each(["View on the web", "Open in a Nostr app"])(
    "closes the contact menu after %s and returns the focus",
    async (name) => {
      const user = userEvent.setup();
      renderPage();
      const trigger = screen.getByRole("button", { name: "Contact on Nostr" });
      await user.click(trigger);
      const link = screen.getByRole("link", { name });
      link.addEventListener("click", (event) => event.preventDefault());
      await user.click(link);
      expect(link).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    },
  );

  it("shows no banner placeholder without a banner and lists created markets before notes", async () => {
    serve(relays[0]!, [profileEvent({ display_name: "Carol" }), ...notes]);
    const { container } = renderPage();

    expect(await screen.findByRole("heading", { name: "Carol" })).toBeInTheDocument();
    expect(screen.queryByTestId("profile-banner")).not.toBeInTheDocument();
    expect(container.querySelector("header .bg-gradient-to-br")).toBeNull();
    const markets = screen.getByRole("region", { name: "Markets created by this user" });
    const notesRegion = screen.getByRole("region", { name: "Notes" });
    expect(markets.compareDocumentPosition(notesRegion) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it.each([{}, { picture: "https://img.example/missing.png" }])(
    "shows the key's default icon without a usable picture: %j",
    async (picture) => {
      serve(relays[0]!, [profileEvent({ display_name: "Dan", ...picture })]);
      renderPage();

      await screen.findByRole("heading", { name: "Dan" });
      const image = screen.queryByTestId("profile-picture");
      if (image) fireEvent.error(image);
      expect(screen.getByTestId("default-profile-icon")).toHaveAttribute(
        "src",
        defaultProfileIconSource(pubkey),
      );
      expect(screen.getByTestId("default-profile-icon")).toHaveAttribute("alt", "");
    },
  );

  it("ignores the relay picture and a data banner", async () => {
    const picture =
      "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";
    serve(relays[0]!, [
      profileEvent({
        display_name: "alice",
        picture: ` DATA:IMAGE/SVG+XML,${picture.slice(19)}`,
        banner: picture,
      }),
    ]);
    const { container } = renderPage();

    expect(await screen.findByRole("heading", { name: "alice" })).toBeInTheDocument();
    expect(screen.queryByTestId("profile-picture")).toBeNull();
    expect(screen.queryByTestId("profile-banner")).not.toBeInTheDocument();
    expect(container.querySelector("object, iframe, embed")).toBeNull();
  });

  it("clamps a long description on a narrow screen until the user opens it", async () => {
    const user = userEvent.setup();
    const about = Array.from({ length: 12 }, (_, line) => `Line ${line + 1} of the policy.`).join(
      "\n",
    );
    serve(relays[0]!, [profileEvent({ display_name: "Dave", about })]);
    renderPage();

    const description = await screen.findByTestId("profile-about");
    // User text keeps normal line breaking in Japanese.
    expect(description).toHaveAttribute("data-user-content");
    expect(description).toHaveClass("line-clamp-6", "sm:line-clamp-none");
    const more = screen.getByRole("button", { name: "More" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(more).toHaveClass("sm:hidden");

    await user.click(more);
    expect(description).not.toHaveClass("line-clamp-6");
    expect(screen.getByRole("button", { name: "Less" })).toHaveAttribute("aria-expanded", "true");
  });

  it("does not clamp a short description", async () => {
    serve(relays[0]!, [profileEvent({ display_name: "Erin", about: "Short policy." })]);
    renderPage();

    expect(await screen.findByTestId("profile-about")).not.toHaveClass("line-clamp-6");
    expect(screen.queryByRole("button", { name: "More" })).not.toBeInTheDocument();
  });

  it("shows what the answering relay returns when another selected relay fails", async () => {
    relayBehavior.set(relays[0]!, new Error("relay private text"));
    serve(relays[1]!, [profileEvent({ display_name: "Bob" }), followList, notes[1]!]);
    renderPage();

    expect(await screen.findByRole("heading", { name: "Bob" })).toBeInTheDocument();
    expect(await screen.findByText("2 following")).toBeInTheDocument();
    expect(await screen.findAllByTestId("profile-note")).toHaveLength(1);
    expect(screen.queryByText(/relay private text/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not read/)).not.toBeInTheDocument();
  });

  it("shows the notes of the indexer when the selected relays have none", async () => {
    serve(relays[0]!, [profileEvent({ name: "alice" })]);
    readPrimalRecentNotes.mockResolvedValue([
      { id: "a".repeat(64), createdAt: 300, content: "a note from another relay" },
    ]);
    renderPage();
    expect(await screen.findByText("a note from another relay")).toBeInTheDocument();
    expect(screen.queryByText("No notes found.")).not.toBeInTheDocument();
    expect(readPrimalRecentNotes).toHaveBeenCalledWith(pubkey, expect.anything());
  });

  it("does not say that a user has no notes when the indexer gives no answer", async () => {
    serve(relays[0]!, [profileEvent({ name: "alice" })]);
    readPrimalRecentNotes.mockResolvedValue(null);
    renderPage();
    expect(
      await screen.findByText("Could not load the notes. Try again later."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No notes found.")).not.toBeInTheDocument();
  });

  it("says that there is no note when the indexer is off or has none", async () => {
    serve(relays[0]!, [profileEvent({ name: "alice" })]);
    const { unmount } = renderPage();
    expect(await screen.findByText("No notes found.")).toBeInTheDocument();
    expect(readPrimalRecentNotes).toHaveBeenCalledTimes(1);
    unmount();
    useSettingsStore.setState({ profileIndexerEnabled: false });
    renderPage();
    expect(await screen.findByText("No notes found.")).toBeInTheDocument();
    expect(readPrimalRecentNotes).toHaveBeenCalledTimes(1);
  });

  it("states that the selected relays did not answer when every relay fails", async () => {
    relays.forEach((url) => relayBehavior.set(url, new Error("down")));
    renderPage();

    expect(
      await screen.findByText("Could not read this profile from the selected relays."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/following$/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: shortNpub })).toBeInTheDocument();
    // The menu needs only the key, so it stays without a relay answer.
    expect(screen.getByRole("button", { name: "Contact on Nostr" })).toBeVisible();
  });

  it("renders hostile profile and note content as inert text", async () => {
    const hostile = profileEvent({
      name: "<script>alert(1)</script>",
      display_name: "Evil\u202Egnp.exe",
      about: `<img src=x onerror=alert(1)> ${"x".repeat(5_000)}`,
      picture: "javascript:alert(1)",
      banner: "data:image/svg+xml,<svg onload=alert(1)>",
      website: "javascript:alert(1)",
    });
    const forged = {
      ...sign(0, JSON.stringify({ display_name: "Forged" }), 999),
      sig: "00".repeat(64),
    };
    const foreign = finalizeEvent(
      { kind: 1, created_at: 999, tags: [], content: "foreign note" },
      new Uint8Array(32).fill(10),
    );
    serve(relays[0]!, [
      hostile,
      forged,
      sign(1, "<a href='javascript:alert(1)'>click</a>\u2066", 10),
      foreign,
    ]);
    const { container } = renderPage();

    expect(await screen.findByRole("heading", { name: "Evilgnp.exe" })).toBeInTheDocument();
    expect(screen.getByText("@<script>alert(1)</script>")).toBeInTheDocument();
    expect(await screen.findByTestId("profile-note")).toHaveTextContent(
      "<a href='javascript:alert(1)'>click</a>",
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img:not([data-testid='default-profile-icon'])")).toBeNull();
    expect(container.querySelector("a[href^='javascript']")).toBeNull();
    expect(container.textContent).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
    expect(container.textContent).not.toContain("Forged");
    expect(container.textContent).not.toContain("foreign note");
    expect(screen.getByTestId("profile-about").textContent!.length).toBeLessThanOrEqual(2_001);
  });

  it("shows the NIP-05 address only after its domain maps it to this key", async () => {
    serve(relays[0]!, [profileEvent({ name: "alice", nip05: "alice@alice.example" })]);
    verifyNip05Address.mockResolvedValue(true);
    const verified = renderPage();
    expect(await screen.findByText("alice@alice.example")).toBeInTheDocument();
    expect(verifyNip05Address).toHaveBeenCalledWith(
      "alice@alice.example",
      pubkey,
      expect.anything(),
    );
    verified.unmount();

    verifyNip05Address.mockResolvedValue(false);
    renderPage();
    expect(await screen.findByRole("heading", { name: "alice" })).toBeInTheDocument();
    await waitFor(() => expect(verifyNip05Address).toHaveBeenCalledTimes(2));
    // Drain the failed check before asserting that the address stays hidden.
    await act(async () => {
      await verifyNip05Address.mock.results[1]!.value;
    });
    expect(screen.queryByText("alice@alice.example")).not.toBeInTheDocument();
  });

  describe("linked accounts", () => {
    let proofs = 0;
    // A pass stays for the life of the module, so each test needs its own proof.
    const link = (account: string) => [
      "i",
      `github:${account}`,
      (++proofs).toString(16).padStart(32, "e"),
    ];
    const gist = (login: string) => {
      const [user, created_at] = [{ login }, "2026-12-01T00:00:00Z"];
      const content = `Verifying that I control the following Nostr public key: ${npub}`;
      const history = [{ user, committed_at: created_at }];
      const files = { proof: { truncated: false, content } };
      return Response.json({ owner: user, created_at, fork_of: null, history, files });
    };
    function answer(posts: Record<string, () => Promise<Response>>) {
      const fetchPost = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
        const post = posts[String(input).split("/").at(-1)!];
        return post ? post() : new Response(null, { status: 404 });
      });
      vi.stubGlobal("fetch", fetchPost);
      const asked = () =>
        fetchPost.mock.calls.filter(([url]) => String(url).startsWith("https://api.github.com/"));
      return { asked, fetchPost };
    }
    const serveLinks = (...tags: string[][]) =>
      serve(relays[0]!, [profileEvent({ name: "alice" }), sign(10011, "", 60, tags)]);
    const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    it("shows only an account that passes its check, and asks for a pass once in a tab", async () => {
      const [good, bad, unknown] = [link("alice"), link("mallory"), link("carol")];
      const { asked } = answer({
        [good[2]!]: async () => gist("alice"),
        [unknown[2]!]: async () => new Response(null, { status: 403 }),
      });
      serveLinks(good, bad, unknown);
      const visit = renderPage();
      const account = await screen.findByRole("link", { name: "GitHub: alice" });
      expect(account).toHaveAttribute("href", `https://gist.github.com/alice/${good[2]}`);
      expect(account).toHaveAttribute("target", "_blank");
      expect(account).toHaveAttribute("rel", "noopener noreferrer");
      await settle();
      expect(screen.queryByText(/mallory|carol/)).toBeNull();
      expect(asked()).toHaveLength(3);
      // Another read of the page keeps the accounts and asks nobody again.
      act(() =>
        useSettingsStore.setState({
          relays: [{ url: relays[0]!, connectionStatus: "disconnected" }],
        }),
      );
      await settle();
      expect(account).toBeVisible();
      expect(asked()).toHaveLength(3);
      visit.unmount();

      renderPage();
      expect(await screen.findByRole("link", { name: "GitHub: alice" })).toBeVisible();
      await settle();
      expect(asked().map(([url]) => String(url).split("/").at(-1))).toEqual([
        good[2],
        bad[2],
        unknown[2],
        bad[2],
        unknown[2],
      ]);
    });

    it("does not show the account on the page of another key that copies the link", async () => {
      const post = link("alice");
      const { asked } = answer({ [post[2]!]: async () => gist("alice") });
      serveLinks(post);
      const visit = renderPage();
      expect(await screen.findByRole("link", { name: "GitHub: alice" })).toBeVisible();
      visit.unmount();

      const copier = new Uint8Array(32).fill(10);
      const list = { kind: 10011, content: "", created_at: 60, tags: [post] };
      serve(relays[0]!, [finalizeEvent(list, copier)]);
      renderPage(`/user/${nip19.npubEncode(getPublicKey(copier))}`);
      await waitFor(() => expect(asked()).toHaveLength(2));
      await settle();
      expect(screen.queryByRole("link", { name: "GitHub: alice" })).toBeNull();
    });

    it("checks the same post again for another account name and another platform", async () => {
      // This number is a valid X post and a valid gist.
      const proof = "12345678901234567890";
      const { fetchPost } = answer({ [proof]: async () => gist("alice") });
      serveLinks(["i", "github:alice", proof]);
      const visit = renderPage();
      expect(await screen.findByRole("link", { name: "GitHub: alice" })).toBeVisible();
      visit.unmount();
      fetchPost.mockClear();

      serveLinks(["i", "github:bob", proof], ["i", "twitter:alice", proof]);
      renderPage();
      const hosts = () => fetchPost.mock.calls.map(([url]) => new URL(String(url)).host);
      await waitFor(() =>
        expect(hosts()).toEqual(expect.arrayContaining(["api.github.com", "publish.x.com"])),
      );
      await settle();
      expect(screen.queryByRole("link", { name: /: @?(bob|alice)$/ })).toBeNull();
    });

    it("stops an unfinished check when the visitor leaves", async () => {
      const slow = link("alice");
      const { asked } = answer({ [slow[2]!]: () => new Promise(() => {}) });
      serveLinks(slow);
      const visit = renderPage();
      await waitFor(() => expect(asked()).toHaveLength(1));
      expect(screen.queryByRole("link", { name: "GitHub: alice" })).toBeNull();
      const { signal } = asked()[0]![1]!;
      expect(signal!.aborted).toBe(false);
      visit.unmount();
      expect(signal!.aborted).toBe(true);
    });

    it("lists each own account one time, with the icon only when it passes", async () => {
      const [good, bad] = [link("alice"), link("bob")];
      answer({ [good[2]!]: async () => gist("alice") });
      serveLinks(good, bad);
      logIn("09".repeat(32), pubkey);
      renderPage();
      expect(await screen.findByRole("button", { name: "Unlink GitHub: bob" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Link an account" })).toBeVisible();
      const icon = (name: string) =>
        screen.getByRole("link", { name }).parentElement!.querySelector("svg");
      await waitFor(() => expect(icon("GitHub: alice")).not.toBeNull());
      await settle();
      expect(icon("GitHub: bob")).toBeNull();
      act(() => useSettingsStore.setState({ signerConnectionStatus: "disconnected" }));
      expect(screen.queryByRole("button", { name: "Link an account" })).toBeNull();
    });

    it("does not bring a removed account back from a read that started before", async () => {
      answer({});
      serveLinks(link("alice"));
      logIn("09".repeat(32), pubkey);
      useSettingsStore.setState({ nostrSignerMode: "nip07" });
      renderPage();
      const unlink = await screen.findByRole("button", { name: "Unlink GitHub: alice" });

      const serveNow = relayTransport.queryBrowserProfileRelayFilters.getMockImplementation()!;
      let release = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      relayTransport.queryBrowserProfileRelayFilters.mockImplementation(async (...read) => {
        await gate;
        await serveNow(...read);
      });
      onTestFinished(
        () => void relayTransport.queryBrowserProfileRelayFilters.mockImplementation(serveNow),
      );
      // A saved profile starts a new read of the page.
      const nostrProfile = { pubkey, name: "Alice" } as never;
      act(() => useSettingsStore.setState({ nostrProfile }));
      const header = screen.getByTestId("profile-header");
      expect(header).toHaveAttribute("aria-busy", "true");
      await userEvent.click(unlink);
      await waitFor(() => expect(unlink).not.toBeInTheDocument());
      release();
      await waitFor(() => expect(header).toHaveAttribute("aria-busy", "false"));
      expect(screen.queryByText("GitHub: alice")).toBeNull();
    });
  });

  it("rejects an invalid key in the route without any network read", async () => {
    renderPage("/user/not-a-key");

    expect(await screen.findByText("This Nostr ID is invalid.")).toBeInTheDocument();
    expect(readPrimalProfileStats).not.toHaveBeenCalled();
    expect(getMarkets).not.toHaveBeenCalled();
  });
});

describe("UserPage follow", () => {
  it("follows and unfollows with signed Nostr contact lists", async () => {
    const user = userEvent.setup();
    const fake = engine();
    logIn(VIEWER_KEY, viewer);
    renderPage();

    expect(await screen.findByRole("button", { name: "Contact on Nostr" })).toBeVisible();
    expect(screen.queryByTestId("nostr-profile-edit")).toBeNull();
    const follow = await screen.findByRole("button", { name: "Follow" });
    await waitFor(() => expect(follow).toBeEnabled());
    await user.click(follow);
    expect(screen.getByRole("button", { name: "Following" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await waitFor(() => expect(fake.requests.filter((r) => r.method === "PUT")).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "Following" }));
    await waitFor(() => expect(fake.requests.filter((r) => r.method === "PUT")).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Follow" })).toHaveAttribute("aria-pressed", "false");
    expect(fake.requests.filter(({ path }) => path.startsWith("/api/v1/account/"))).toEqual([
      ...["GET", "GET", "GET", "PUT", "GET", "GET", "PUT"].map((method) => ({
        method,
        path: "/api/v1/account/follows",
        signed: true,
      })),
    ]);
  });

  it("keeps the cached picture and hides Follow on the own page during refresh", async () => {
    engine();
    getMarkets.mockResolvedValue({ markets: [] });
    logIn("09".repeat(32), pubkey);
    const avatar = "https://img.example/cached.png";
    useSettingsStore.setState({
      nostrProfile: { pubkey, avatar, displayName: "Me", nip05: "", nip05verified: false, bio: "" },
      nostrProfileFetchStatus: "fetching",
    });
    renderPage();
    expect(screen.getByTestId("profile-header").querySelector("img")).toHaveAttribute(
      "src",
      avatar,
    );
    await waitFor(() => expect(useFollowStore.getState().read).toBe("ready"));
    expect(screen.queryByRole("button", { name: "Contact on Nostr" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit profile" })).toHaveClass("text-sm");
    expect(screen.getByRole("button", { name: "Refresh" })).toHaveClass("text-sm");
    expect(screen.getByRole("region", { name: "Your markets" })).toBeVisible();
    expect(await screen.findByText("You have not created a market.")).toBeVisible();
    try {
      await act(() => i18n.changeLanguage("ja"));
      expect(screen.getByRole("region", { name: "あなたのマーケット" })).toBeVisible();
    } finally {
      await act(() => i18n.changeLanguage("en"));
    }
    expect(screen.queryByTestId("identity-profile")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Follow/ })).not.toBeInTheDocument();
  });

  it("opens the login dialog without a login and sends no change", async () => {
    const user = userEvent.setup();
    const fake = engine();
    renderPage();

    await user.click(await screen.findByRole("button", { name: "Follow" }));

    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    expect(screen.getByRole("button", { name: "Follow" })).toHaveAttribute("aria-pressed", "false");
    expect(fake.requests).toEqual([]);
  });

  it("takes back a refused follow when no relay answers", async () => {
    const user = userEvent.setup();
    stubContactRelay(true);
    logIn(VIEWER_KEY, viewer);
    renderPage();

    const follow = await screen.findByRole("button", { name: "Follow" });
    await waitFor(() => expect(follow).toBeEnabled());
    await user.click(follow);

    expect(await screen.findByText("No relay answered.")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Follow" })).toHaveAttribute(
        "aria-pressed",
        "false",
      ),
    );
  });
});
