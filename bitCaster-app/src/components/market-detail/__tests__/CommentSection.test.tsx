import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import { CommentSection } from "../CommentSection";
import { ToastContainer } from "@/components/ui/Toast";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import type { Comment } from "@/types/market-detail";
import { defaultProfileIconSource } from "@/test/defaultProfileIcon";

const fetchProfile = vi.hoisted(() => vi.fn());
vi.mock("@/lib/nostr", () => ({ fetchPublicNostrProfile: fetchProfile }));
// The chat room read supplies the operator list; the connected signer key selects the controls.
const operator = vi.hoisted(() => ({ subjects: [] as string[] }));
vi.mock("@/lib/marketChatRoom", () => ({
  useMarketChatRoom: () => ({
    view: {
      messages: [],
      pins: [],
      hiddenMessageIds: new Set(),
      operatorSubjects: operator.subjects,
    },
    unavailable: false,
  }),
}));
vi.mock("@/lib/markets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/markets")>()),
  createAuthenticatedBrowserEngineClient: () =>
    new BitcasterEngineClient({
      baseUrl: window.location.origin,
      authorization: () => "Nostr test",
    }),
}));
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  cleanup();
  useSettingsStore.setState({ signerConnectionStatus: "disconnected", signerPublicKey: null });
  vi.unstubAllGlobals();
  fetchProfile.mockReset();
  useToastStore.setState({ toasts: [] });
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
});

// NIP-19 specification example: this hex public key encodes to this npub.
const authorHex = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
const authorNpub = "npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6";

function authorComment(userId: string, userDisplayName = "Trader"): Comment {
  return {
    id: "author-comment",
    userId,
    userDisplayName,
    timestamp: "2026-05-25T10:00:00Z",
    content: "Author comment",
    trade: null,
    likeCount: 0,
    isLiked: false,
  };
}

function renderComments(element: ReactElement, language = "en") {
  return render(
    <I18nextProvider i18n={language === "en" ? i18n : i18n.cloneInstance({ lng: language })}>
      <MemoryRouter>
        {element}
        <ToastContainer />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

function stubClipboard(writeText: ((text: string) => Promise<void>) | undefined) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: writeText ? { writeText } : undefined,
  });
}

describe("CommentSection", () => {
  it("is titled Top traders' comments and shows the amount of each super chat that has one", () => {
    const buyYes = {
      fillId: "22222222-0000-4000-8000-000000000001",
      outcomeId: "Yes",
      executedAt: "2026-05-25T10:00:00Z",
      price: 600,
      priceDenominator: 1000,
      faceAmountSubunits: 1000,
      authorTrade: { side: "Buy", outcomeId: "Yes", tokenSide: "Outcome" },
    } as Comment["trade"];
    renderComments(
      <CommentSection
        comments={[
          { ...authorComment(authorHex), id: "large", trade: buyYes, tradeValueSubunits: 21_000 },
          { ...authorComment(authorHex), id: "old", content: "Old comment", trade: buyYes },
        ]}
        outcomes={{ categorical: false, outcomes: [] }}
      />,
    );

    expect(screen.getByRole("heading", { name: /^Top traders' comments/ })).toBeVisible();
    const amounts = screen.getAllByTestId("super-chat-amount");
    expect(amounts).toHaveLength(1);
    expect(amounts[0]).toHaveTextContent("21 sats");
  });

  it("gives each Top comment the super chat colors and states whether the trader bought or sold", () => {
    const trade = (side: "Buy" | "Sell", tokenSide: "Outcome" | "Complement") =>
      ({
        fillId: "22222222-0000-4000-8000-000000000001",
        outcomeId: "Yes",
        executedAt: "2026-05-25T10:00:00Z",
        price: 600,
        priceDenominator: 1000,
        faceAmountSubunits: 1000,
        authorTrade: { side, outcomeId: "Yes", tokenSide },
      }) as Comment["trade"];
    const comments: Comment[] = [
      {
        ...authorComment(authorHex),
        id: "sold-no",
        trade: trade("Sell", "Complement"),
        tradeValueSubunits: 5_000_000,
      },
      {
        ...authorComment(authorHex),
        id: "bought-yes",
        trade: trade("Buy", "Outcome"),
        tradeValueSubunits: 50_000,
      },
    ];
    renderComments(
      <CommentSection comments={comments} outcomes={{ categorical: false, outcomes: [] }} />,
    );

    const [soldNo, boughtYes] = screen.getAllByTestId("top-comment");
    // The left bar takes the outcome color, and the tint grows with the amount tier.
    expect(soldNo).toHaveStyle({ borderLeftColor: "#EF4444", "--chat-tint": "#EF44446B" });
    expect(soldNo).toHaveAttribute("data-super-chat-tier", "4");
    expect(within(soldNo).getByTestId("super-chat-direction")).toHaveTextContent(/^Sold NO$/);
    expect(boughtYes).toHaveStyle({ borderLeftColor: "#10B981", "--chat-tint": "#10B98129" });
    expect(within(boughtYes).getByTestId("super-chat-direction")).toHaveTextContent(/^Bought YES$/);
    cleanup();

    renderComments(
      <CommentSection comments={comments} outcomes={{ categorical: false, outcomes: [] }} />,
      "ja",
    );
    const [soldNoJa, boughtYesJa] = screen.getAllByTestId("top-comment");
    expect(within(soldNoJa).getByTestId("super-chat-direction")).toHaveTextContent(/^NOを売却$/);
    expect(within(boughtYesJa).getByTestId("super-chat-direction")).toHaveTextContent(
      /^YESを購入$/,
    );
  });

  it("states that comments are unavailable instead of showing an empty list", () => {
    renderComments(<CommentSection comments={[]} unavailable />);

    expect(screen.getByText("Comments are not available now.")).toBeVisible();
    expect(screen.queryByText(/No comments yet/)).not.toBeInTheDocument();
    expect(screen.queryByText("(0)")).not.toBeInTheDocument();
  });

  it("keeps loaded comments when a later read is unavailable", () => {
    const comment: Comment = {
      id: "kept-comment",
      userId: "public-author",
      userDisplayName: "Trader",
      timestamp: "2026-05-25T10:00:00.000Z",
      content: "A loaded comment",
      trade: null,
      likeCount: 0,
      isLiked: false,
    };
    renderComments(<CommentSection comments={[comment]} unavailable />);

    expect(screen.getByText("A loaded comment")).toBeVisible();
    expect(screen.getByText("(1)")).toBeVisible();
    expect(screen.queryByText("Comments are not available now.")).not.toBeInTheDocument();
  });

  it("shows a comment with its author and text without an inert like control or count", () => {
    const comment: Comment = {
      id: "confirmed-comment",
      userId: "public-author",
      userDisplayName: "Trader",
      timestamp: "2026-05-25T10:00:00.000Z",
      content: "A confirmed comment",
      trade: null,
      likeCount: 937,
      isLiked: true,
    };
    renderComments(<CommentSection comments={[comment]} />);

    expect(screen.getByText("Trader")).toBeVisible();
    expect(screen.getByText("A confirmed comment")).toBeVisible();
    expect(screen.getByText("A confirmed comment")).toHaveAttribute("data-user-content");
    expect(screen.queryByText("937")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("lets an operator hide a Top comment by its comment ID; others see no control", async () => {
    const condition = "c".repeat(64);
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        requests.push(`${init?.method} ${new URL(input).pathname}`);
        return new Response(null, { status: 204 });
      }),
    );
    const comment = { ...authorComment(authorHex), id: "top-comment" };
    operator.subjects = ["b".repeat(64)];
    // A NIP-07 signer with no relay profile.
    const signIn = (key: string) =>
      useSettingsStore.setState({
        nostrSignerMode: "nip07",
        signerConnectionStatus: "connected",
        signerPublicKey: key,
        nostrProfile: null,
      });
    signIn("a".repeat(64));
    renderComments(<CommentSection conditionId={condition} comments={[comment]} />);
    expect(screen.queryByRole("button", { name: "Moderate" })).not.toBeInTheDocument();
    cleanup();

    signIn("b".repeat(64));
    renderComments(<CommentSection conditionId={condition} comments={[comment]} />);
    fireEvent.click(screen.getByRole("button", { name: "Moderate" }));
    const menu = screen.getByRole("group", { name: "Moderate" });
    expect(
      within(menu)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Hide"]);
    fireEvent.click(within(menu).getByRole("button", { name: "Hide" }));
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Moderate" })).not.toBeInTheDocument(),
    );
    expect(requests).toEqual([`POST /api/v1/markets/${condition}/comments/top-comment/hide`]);
  });
});

it("resolves only visible authors and renders public names as text", async () => {
  let enter!: IntersectionObserverCallback;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        enter = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  let resolve!: (value: unknown) => void;
  fetchProfile.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  renderComments(
    <CommentSection
      comments={[
        {
          id: "comment",
          userId: "a".repeat(64),
          userDisplayName: "aaaaaaaa…aaaaaaaa",
          timestamp: "2026-05-25T10:00:00Z",
          content: "Body",
          trade: null,
          likeCount: 0,
          isLiked: false,
        },
      ]}
    />,
  );
  expect(screen.getByText("aaaaaaaa…aaaaaaaa")).toBeVisible();
  expect(fetchProfile).not.toHaveBeenCalled();
  act(() =>
    enter([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
  );
  expect(fetchProfile).toHaveBeenCalledExactlyOnceWith("a".repeat(64), expect.any(AbortSignal));
  await act(async () =>
    resolve({
      pubkey: "a".repeat(64),
      displayName: "<script>Alice</script>",
      avatar: "javascript:bad",
    }),
  );
  expect(screen.getByText("<script>Alice</script>")).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Copy <script>Alice</script>'s Nostr ID" }),
  ).toBeVisible();
  expect(document.querySelector("script")).toBeNull();
  expect(screen.getByRole("img", { hidden: true })).toHaveAttribute(
    "src",
    defaultProfileIconSource("a".repeat(64)),
  );
});

it.each([
  ["data:image/gif;base64,R0lGODlhAQABAAAAACw=", true],
  ["https://img.example/alice.png", true],
  ["data:text/html;base64,PHNjcmlwdD4=", false],
  ["https://printer.local/alice.png", false],
])(
  "loads the public comment avatar %s only by the profile picture rule",
  async (avatar, loaded) => {
    let enter!: IntersectionObserverCallback;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          enter = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    fetchProfile.mockResolvedValue({ pubkey: "a".repeat(64), displayName: "Alice", avatar });
    renderComments(
      <CommentSection
        comments={[
          {
            id: "comment",
            userId: "a".repeat(64),
            userDisplayName: "aaaaaaaa…aaaaaaaa",
            timestamp: "2026-05-25T10:00:00Z",
            content: "Body",
            trade: null,
            likeCount: 0,
            isLiked: false,
          },
        ]}
      />,
    );
    await act(async () =>
      enter([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
    );
    expect(await screen.findByText("Alice")).toBeVisible();
    expect(screen.getByRole("img", { name: "Alice", hidden: true })).toHaveAttribute(
      "src",
      loaded ? avatar : defaultProfileIconSource("a".repeat(64)),
    );
  },
);

it("constrains long names while keeping their accessible text and ignores external fallback avatars", () => {
  const name = "A".repeat(65536);
  renderComments(
    <CommentSection
      comments={[
        {
          id: "long-author",
          userId: "fallback-author",
          userDisplayName: name,
          userAvatarUrl: "https://example.com/missing.png",
          timestamp: "2026-05-25T10:00:00Z",
          content: "Comment",
          trade: null,
          likeCount: 0,
          isLiked: false,
        },
      ]}
    />,
  );
  const label = screen.getByText(name);
  expect(label).toHaveClass("block", "truncate");
  expect(label).toHaveAttribute("title", name);
  expect(screen.queryByRole("img")).not.toBeInTheDocument();
  expect(screen.getByText("A")).toBeVisible();
});

describe("CommentSection author identity", () => {
  it("links the author's avatar and name to the author's profile page", () => {
    renderComments(
      <CommentSection
        comments={[
          { ...authorComment(authorHex), userAvatarUrl: "https://img.example/trader.png" },
        ]}
      />,
    );

    const nameLink = screen.getByRole("link", { name: "Trader" });
    expect(nameLink).toHaveAttribute("href", `/user/${authorNpub}`);
    expect(nameLink).not.toContainElement(
      screen.getByRole("button", { name: "Copy Trader's Nostr ID" }),
    );
    // The avatar repeats the name link for pointer users only.
    const avatar = screen.getByTestId("profile-placeholder");
    const avatarLink = avatar.closest("a");
    expect(avatarLink).toHaveAttribute("href", `/user/${authorNpub}`);
    expect(avatarLink).toHaveAttribute("tabindex", "-1");
    expect(avatarLink).toHaveAttribute("aria-hidden", "true");
    expect(screen.getAllByRole("link")).toEqual([nameLink]);
  });

  it("links the key's default icon when the author has no picture", async () => {
    fetchProfile.mockResolvedValue(null);
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private callback: IntersectionObserverCallback) {}
        observe() {
          this.callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        }
        disconnect() {}
      },
    );
    renderComments(<CommentSection comments={[authorComment(authorHex)]} />);

    const icon = await screen.findByTestId("default-profile-icon");
    expect(icon).toHaveAttribute("src", defaultProfileIconSource(authorHex));
    expect(icon.closest("a")).toHaveAttribute("href", `/user/${authorNpub}`);
  });

  it("ignores a comment picture outside the profile service", () => {
    renderComments(
      <CommentSection
        comments={[
          { ...authorComment(authorHex), userAvatarUrl: "https://img.example/missing.png" },
        ]}
      />,
    );

    expect(screen.queryByTestId("profile-picture")).toBeNull();
    expect(screen.getByTestId("profile-placeholder")).toBeInTheDocument();
  });

  it("copies the author's npub and reports success after the write completes", async () => {
    const user = userEvent.setup();
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const writeText = vi.fn(() => pending);
    stubClipboard(writeText);
    renderComments(<CommentSection comments={[authorComment(authorHex)]} />);

    await user.click(screen.getByRole("button", { name: "Copy Trader's Nostr ID" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(authorNpub);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(async () => {
      complete();
      await pending;
    });
    expect(screen.getByRole("status")).toHaveTextContent("Nostr ID copied.");
  });

  it.each(["rejected", "unavailable"])(
    "reports an author copy failure when the clipboard is %s",
    async (state) => {
      const user = userEvent.setup();
      stubClipboard(
        state === "unavailable" ? undefined : vi.fn().mockRejectedValue(new Error("denied")),
      );
      renderComments(<CommentSection comments={[authorComment(authorHex)]} />);

      await user.click(screen.getByRole("button", { name: "Copy Trader's Nostr ID" }));
      expect(await screen.findByRole("status")).toHaveTextContent("Could not copy the Nostr ID.");
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ type: "error", message: "Could not copy the Nostr ID." }),
      ]);
    },
  );

  it("names each author's copy control after the author and keeps the icon and toast", async () => {
    const user = userEvent.setup();
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    renderComments(
      <CommentSection
        comments={[
          { ...authorComment(authorHex, "Alice"), id: "alice" },
          { ...authorComment("b".repeat(64), "Bob"), id: "bob" },
        ]}
      />,
    );

    const alice = screen.getByRole("button", { name: "Copy Alice's Nostr ID" });
    const bob = screen.getByRole("button", { name: "Copy Bob's Nostr ID" });
    for (const copy of [alice, bob]) {
      expect(copy.textContent).toBe("");
      expect(copy.querySelectorAll("svg")).toHaveLength(1);
    }
    await user.click(bob);
    expect(await screen.findByRole("status")).toHaveTextContent("Nostr ID copied.");
  });

  it("labels the author copy control and its result in Japanese", async () => {
    const user = userEvent.setup();
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    renderComments(<CommentSection comments={[authorComment(authorHex)]} />, "ja");

    await user.click(screen.getByRole("button", { name: "TraderのNostr IDをコピー" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Nostr IDをコピーしました。");
  });

  it.each([
    ["a non-key value", "public-author"],
    ["an uppercase hex key", authorHex.toUpperCase()],
    ["a short hex key", authorHex.slice(1)],
    ["an npub", authorNpub],
  ])("shows no profile link and no copy control for %s", (_, userId) => {
    renderComments(<CommentSection comments={[authorComment(userId)]} />);

    expect(screen.getByText("Trader")).toBeVisible();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Nostr ID/ })).not.toBeInTheDocument();
  });

  it("truncates a long linked name and keeps the copy control outside the truncation", () => {
    const name = "A".repeat(500);
    renderComments(<CommentSection comments={[authorComment(authorHex, name)]} />);

    const label = screen.getByText(name);
    expect(label).toHaveClass("block", "truncate");
    expect(label).toHaveAttribute("title", name);
    expect(label.closest("a")).toHaveAttribute("href", `/user/${authorNpub}`);
    const copy = screen.getByRole("button", { name: `Copy ${name}'s Nostr ID` });
    expect(copy).toHaveClass("shrink-0");
    expect(label).not.toContainElement(copy);
  });
});
