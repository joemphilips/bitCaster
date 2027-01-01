import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { MarketFacts } from "../MarketFacts";
import type { NumericMarketDetail, YesNoMarketDetail } from "@/types/market-detail";
import { makeYesNoMarket as makeMarket, oraclePubkey } from "./yesNoMarketFixture";

vi.mock("@/lib/nostr", () => ({
  fetchPublicNostrProfile: vi.fn().mockResolvedValue(null),
}));

const oracleNpub = nip19.npubEncode(oraclePubkey);
const shortOracleNpub = `${oracleNpub.slice(0, 12)}...${oracleNpub.slice(-8)}`;

describe("MarketFacts", () => {
  async function renderFacts(market: YesNoMarketDetail | NumericMarketDetail) {
    const view = render(<MarketFacts market={market} />, { wrapper: MemoryRouter });
    // The oracle row reads its profile after the first render.
    await act(async () => {
      await Promise.resolve();
    });
    return view;
  }

  it.each([
    ["Volume", "Total traded volume so far"],
    ["Total funding", "Total funds contributed to this market's bot"],
  ])("names %s in its row and explains it on the amount", async (label, description) => {
    const user = userEvent.setup();
    await renderFacts(makeMarket());
    const control = screen.getByRole("button", { name: new RegExp(label) });
    // The visible name of the row is next to the control.
    expect(
      within(control.parentElement!).getByText(label, { selector: "span:not(.sr-only)" }),
    ).not.toBe(control);
    expect(screen.queryByRole("tooltip")).toBeNull();
    await user.hover(within(control).getByRole("group"));
    expect(screen.getByRole("tooltip")).toHaveTextContent(description);
    expect(control).toHaveAccessibleDescription(description);
    expect(control.querySelector("[title]")).toBeNull();
    await user.unhover(control);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows the traded volume and the funding of the bot with their amounts", async () => {
    await renderFacts(
      makeMarket({ volumeLifetimeSubunits: 12_345_000, ammBotBudgetSubunits: 5_000_000 }),
    );

    expect(screen.getByRole("button", { name: /Volume/ })).toHaveTextContent("12,345");
    const funding = screen.getByTestId("market-bot-budget");
    expect(funding).toHaveTextContent("5,000");
    expect(funding).toHaveAccessibleName(/Total funding/);
  });

  it("shows no funding of a bot in a numeric market", async () => {
    await renderFacts({ ...makeMarket(), type: "numeric" } as unknown as NumericMarketDetail);

    expect(screen.getByRole("button", { name: /Volume/ })).toBeInTheDocument();
    expect(screen.queryByTestId("market-bot-budget")).toBeNull();
    expect(screen.queryByText("Total funding")).toBeNull();
  });

  it("lists the category tags, and no empty row without one", async () => {
    const tagged = await renderFacts(
      makeMarket({
        categoryTags: [
          { id: "crypto", label: "Crypto", marketCount: 1 },
          { id: "btc", label: "Bitcoin", marketCount: 1 },
        ],
      }),
    );
    expect(screen.getByText("Crypto")).toBeInTheDocument();
    expect(screen.getByText("Bitcoin")).toBeInTheDocument();
    const rows = tagged.container.firstElementChild!.children.length;
    tagged.unmount();

    const plain = await renderFacts(makeMarket());
    expect(plain.container.firstElementChild!.children).toHaveLength(rows - 1);
  });

  it("ends with the oracle, and shows no mint", async () => {
    const { container } = await renderFacts(makeMarket());

    const oracle = await screen.findByRole("link", { name: /Oracle/ });
    expect(oracle).toHaveTextContent(shortOracleNpub);
    expect(container.firstElementChild!.lastElementChild).toContainElement(oracle);
    expect(screen.queryByText("Mint")).toBeNull();
    expect(screen.queryByText("SAT CTF - 2 keysets")).toBeNull();
  });
});
