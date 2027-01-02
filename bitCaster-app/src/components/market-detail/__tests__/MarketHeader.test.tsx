import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { I18nextProvider } from "react-i18next";
import i18n from "@/i18n";
import { MarketHeader } from "../MarketHeader";
import { useBookmarkStore } from "@/stores/bookmarks";
import type { NumericMarketDetail, YesNoMarketDetail } from "@/types/market-detail";
import { fetchPublicNostrProfile } from "@/lib/nostr";
import { makeYesNoMarket as makeMarket, oraclePubkey } from "./yesNoMarketFixture";

vi.mock("@/lib/nostr", () => ({
  fetchPublicNostrProfile: vi.fn().mockResolvedValue(null),
}));

const oracleNpub = nip19.npubEncode(oraclePubkey);
const shortOracleNpub = `${oracleNpub.slice(0, 12)}...${oracleNpub.slice(-8)}`;

function Path() {
  return <output data-testid="path">{useLocation().pathname}</output>;
}

describe("MarketHeader", () => {
  const bookmarks = useBookmarkStore.getState();

  beforeEach(() => {
    vi.mocked(fetchPublicNostrProfile).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    useBookmarkStore.setState(bookmarks, true);
    window.history.replaceState(null, "");
  });

  function renderHeader(
    market: YesNoMarketDetail | NumericMarketDetail,
    props: Partial<Parameters<typeof MarketHeader>[0]> = {},
  ) {
    return render(
      <MemoryRouter initialEntries={["/here"]}>
        <Routes>
          <Route path="/here" element={<MarketHeader market={market} {...props} />} />
        </Routes>
        <Path />
      </MemoryRouter>,
    );
  }

  it("names the market in the page heading", () => {
    renderHeader(makeMarket());

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Will BTC hit 100K?");
  });

  it("leaves the oracle, the mint, the volume, the funding and the tags to the overview", async () => {
    const { container } = renderHeader(
      makeMarket({ categoryTags: [{ id: "crypto", label: "Crypto", marketCount: 1 }] }),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText(shortOracleNpub)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy oracle Nostr ID" })).toBeNull();
    expect(fetchPublicNostrProfile).not.toHaveBeenCalled();
    expect(screen.queryByText("Mint")).toBeNull();
    expect(screen.queryByText("SAT CTF - 2 keysets")).toBeNull();
    expect(screen.queryByText("Volume")).toBeNull();
    expect(screen.queryByTestId("market-bot-budget")).toBeNull();
    expect(screen.queryByText("Crypto")).toBeNull();
    expect(container.querySelector("header")).not.toBeNull();
  });

  it("shows a past-deadline engine-closed market without an outcome as awaiting resolution", () => {
    renderHeader(makeMarket({ state: "closed", closingDate: "2026-01-01T00:00:00Z" }));

    expect(screen.getByText("Awaiting resolution")).toBeInTheDocument();
    expect(screen.queryByText(/resolved/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Closed")).not.toBeInTheDocument();
    expect(screen.queryByText("Final Outcome")).not.toBeInTheDocument();
    expect(screen.queryByText(/remaining/i)).not.toBeInTheDocument();
  });

  it("uses the Japanese awaiting-resolution term for a closed market without an outcome", () => {
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <MemoryRouter>
          <MarketHeader
            market={makeMarket({ state: "closed", closingDate: "2026-01-01T00:00:00Z" })}
          />
        </MemoryRouter>
      </I18nextProvider>,
    );
    expect(screen.getByText("結果判定待ち")).toBeInTheDocument();
    expect(screen.queryByText("結果判定済み")).not.toBeInTheDocument();
  });

  it("does not render an open engine market as closed only because its deadline is stale", () => {
    renderHeader(
      makeMarket({
        state: "open",
        closingDate: "1970-01-12T13:46:40Z",
      }),
    );

    expect(screen.queryByText("Closed")).not.toBeInTheDocument();
    expect(screen.queryByText("Awaiting resolution")).not.toBeInTheDocument();
    expect(screen.queryByText(/remaining/i)).not.toBeInTheDocument();
  });

  it("renders the final answer prominently when closed with an outcome", () => {
    renderHeader(
      makeMarket({
        state: "closed",
        resolution: {
          ...makeMarket().resolution,
          finalOutcome: "Yes",
        },
      }),
    );

    expect(screen.getByText("Final Outcome")).toBeInTheDocument();
    expect(screen.getByText("YES")).toBeInTheDocument();
    expect(screen.getByText(/Resolved on/)).toBeInTheDocument();
  });

  it("keeps the resolved lifecycle label without inventing a missing resolution date", () => {
    const market = makeMarket({
      state: "closed",
      resolution: {
        ...makeMarket().resolution,
        finalOutcome: "Yes",
        resolutionDate: null,
      },
    });
    renderHeader(market);

    expect(screen.getAllByText("Resolved")).toHaveLength(2);
    expect(screen.queryByText(/Resolved on/)).not.toBeInTheDocument();
    expect(screen.queryByText(/January 1, 1970/)).not.toBeInTheDocument();
  });

  it("updates the remaining-time label while the market stays open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00Z"));

    renderHeader(
      makeMarket({
        closingDate: "2026-05-17T13:30:00Z",
        resolution: {
          ...makeMarket().resolution,
          resolutionDate: "2026-05-17T13:30:00Z",
        },
      }),
    );

    expect(screen.getByText("1h remaining")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(31 * 60 * 1000);
    });

    expect(screen.getByText("59m remaining")).toBeInTheDocument();
  });

  it("shows the date of a deadline that is more than a week away", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00Z"));
    renderHeader(makeMarket({ closingDate: "2026-06-30T12:00:00Z" }));

    expect(screen.getByText("Jun 30, 2026")).toBeInTheDocument();
    expect(screen.queryByText(/remaining/i)).not.toBeInTheDocument();
  });

  it("shows the picture of the market, and the given mark only without a picture", () => {
    const mark = <span data-testid="mark">$</span>;
    const pictured = renderHeader(makeMarket({ imageUrl: "https://img.example/m.png" }), {
      icon: mark,
    });
    expect(pictured.container.querySelector("img")).toHaveAttribute(
      "src",
      "https://img.example/m.png",
    );
    expect(screen.queryByTestId("mark")).toBeNull();
    pictured.unmount();

    const plain = renderHeader(makeMarket(), { icon: mark });
    expect(plain.container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("mark")).toBeInTheDocument();
  });

  it("puts the extra part of the page below the name", () => {
    renderHeader(makeMarket(), { extra: <div data-testid="extra">10x</div> });

    const heading = screen.getByRole("heading", { level: 1 });
    const extra = screen.getByTestId("extra");
    expect(heading.compareDocumentPosition(extra) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shares the market from the top row", async () => {
    const user = userEvent.setup();
    const onShare = vi.fn();
    renderHeader(makeMarket(), { onShare });

    await user.click(screen.getByRole("button", { name: "Share" }));

    expect(onShare).toHaveBeenCalledTimes(1);
  });

  it("shows and changes the bookmark of the market in the top row", async () => {
    const user = userEvent.setup();
    const toggle = vi.fn().mockResolvedValue(undefined);
    useBookmarkStore.setState({ markets: [], toggle });
    renderHeader(makeMarket());

    const add = screen.getByRole("button", { name: "Bookmark" });
    expect(add).toHaveAttribute("aria-pressed", "false");
    await user.click(add);
    expect(toggle).toHaveBeenCalledWith("abc123");

    act(() => useBookmarkStore.setState({ markets: ["abc123"] }));
    expect(screen.getByRole("button", { name: "Remove bookmark" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it.each([
    ["a Yes/No market", "yesno", "/markets"],
    ["a numeric market", "numeric", "/futures"],
  ])("goes back to the list of %s when the app has no earlier page", async (_case, type, list) => {
    const user = userEvent.setup();
    const market = { ...makeMarket(), type } as unknown as NumericMarketDetail;
    renderHeader(market);

    await user.click(screen.getByRole("button", { name: "Back" }));

    expect(screen.getByTestId("path")).toHaveTextContent(list);
  });

  it("keeps the top row's actions apart from the way back", () => {
    renderHeader(makeMarket());

    const back = screen.getByRole("button", { name: "Back" });
    const actions = screen.getByRole("button", { name: "Share" }).parentElement!;
    expect(within(actions).getByRole("button", { name: "Bookmark" })).toBeInTheDocument();
    expect(actions).not.toContainElement(back);
  });
});
