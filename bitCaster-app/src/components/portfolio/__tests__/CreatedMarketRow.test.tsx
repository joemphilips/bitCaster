import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi } from "vitest";
import { CreatedMarketRow } from "../CreatedMarketRow";
import type { CreatedMarket } from "@/types/portfolio";

function fixture(overrides: Partial<CreatedMarket> = {}): CreatedMarket {
  return {
    id: "m1",
    title: "Will BTC hit 100K?",
    imageUrl: "https://example.test/thumb.png",
    status: "active",
    volume: 0,
    creatorFeesEarned: 0,
    creatorFeePercent: 0,
    baseAsset: "sat",
    divisibility: 1_000,
    ...overrides,
  } as CreatedMarket;
}

describe("CreatedMarketRow", () => {
  it("hides the fee row when creatorFeePercent is 0 (P7 §/creator regression)", () => {
    render(<CreatedMarketRow market={fixture({ creatorFeePercent: 0 })} />);
    // The pre-fix UI rendered "0% fee" or "0.02% fee" — both must be absent.
    expect(screen.queryByText(/% fee/i)).toBeNull();
  });

  it("renders the fee row when creatorFeePercent > 0 (future engine fee model)", () => {
    render(<CreatedMarketRow market={fixture({ creatorFeePercent: 1.5 })} />);
    expect(screen.getByText(/1\.5% fee/i)).toBeInTheDocument();
  });

  it("formats created-market volume and fees with the market unit", () => {
    render(
      <CreatedMarketRow
        market={fixture({
          baseAsset: "sat",
          volume: 2_500,
          creatorFeesEarned: 125,
          status: "resolved",
        })}
      />,
    );

    expect(screen.getByText("Vol: 2.5 sats")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "0.125 sats" })).toBeInTheDocument();
  });

  it.each([
    { outcomes: ["YES", "NO"], selected: "NO" },
    { outcomes: ["Alpha", "Beta", "Gamma"], selected: "Beta" },
  ])(
    "keeps market information and working oracle actions together for $outcomes",
    async ({ outcomes }) => {
      const onPublishOracleAttestation = vi.fn();
      render(
        <CreatedMarketRow
          market={fixture({
            volume: 10_000,
            oracle: {
              type: "self",
              eventId: "event-1",
              outcomes,
            },
          })}
          onPublishOracleAttestation={onPublishOracleAttestation}
          onView={vi.fn()}
        />,
      );

      const close = screen.getByRole("button", { name: /close market/i });
      const view = screen.getByRole("button", { name: /view/i });
      expect(screen.getByText("Will BTC hit 100K?", { exact: true })).toBeVisible();
      expect(screen.getByText("Active", { exact: true })).toBeVisible();
      expect(screen.getByText("Vol: 10 sats", { exact: true })).toBeVisible();
      expect(close.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      expect(screen.queryByRole("combobox")).toBeNull();
      await userEvent.click(close);

      expect(onPublishOracleAttestation).toHaveBeenCalledWith("m1");
    },
  );

  it("does not show a disabled close-market control when oracle metadata is missing", () => {
    render(<CreatedMarketRow market={fixture()} onPublishOracleAttestation={vi.fn()} />);

    expect(screen.queryByRole("button", { name: /close market/i })).toBeNull();
  });

  it("retains a deadline-closed unresolved market's resolution action", async () => {
    const publish = vi.fn();
    render(
      <CreatedMarketRow
        market={fixture({
          status: "awaitingResolution",
          oracle: { type: "self", eventId: "event", outcomes: ["YES", "NO"] },
        })}
        onPublishOracleAttestation={publish}
      />,
    );
    expect(screen.queryByRole("combobox")).toBeNull();
    const close = screen.getByRole("button", { name: /close market/i });
    // The entry has the outline style of the creator actions; only the dialog confirms in colour.
    expect(close).toHaveClass("border", "border-slate-300");
    expect(close.className).not.toMatch(/emerald/);
    await userEvent.click(close);
    expect(publish).toHaveBeenCalledWith("m1");
    expect(screen.getByText("Awaiting resolution")).toBeVisible();
    expect(screen.queryByText(/resolved/i)).toBeNull();
  });

  // A second signature with the same nonce and another outcome discloses the oracle key.
  it("offers no first answer once the engine has a verified outcome", () => {
    render(
      <CreatedMarketRow
        market={fixture({
          status: "resolved",
          oracle: { type: "self", eventId: "event", outcomes: ["YES", "NO"] },
        })}
        onPublishOracleAttestation={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /close market/i })).toBeNull();
  });

  it("labels a closed market as resolved only when its outcome is known", () => {
    const { rerender } = render(
      <CreatedMarketRow market={fixture({ status: "awaitingResolution" })} />,
    );
    expect(screen.getByText("Awaiting resolution")).toBeInTheDocument();
    expect(screen.queryByText("Resolved")).toBeNull();

    rerender(<CreatedMarketRow market={fixture({ status: "resolved" })} />);
    expect(screen.getByText("Resolved")).toBeInTheDocument();
    expect(screen.queryByText("Awaiting resolution")).toBeNull();
  });

  it.each([
    ["publishing", {}, "Sending result…"],
    [
      "failed",
      { publicationFailures: ["engine" as const] },
      "Couldn't publish. Retrying automatically.",
    ],
    [
      "published",
      {
        engineEvidence: { attestationEventId: "verified" } as never,
        publicationFailures: ["relay" as const],
      },
      "Published",
    ],
  ])("shows the %s state for a saved choice without a retry control", (_state, delivery, label) => {
    render(
      <CreatedMarketRow
        market={fixture({
          status: "awaitingResolution",
          oracle: {
            type: "self",
            eventId: "event",
            outcomes: ["YES", "NO"],
            chosenOutcome: "NO",
            attestedOutcome: "NO",
            attestationHex: "aabb",
            attestationEventJson: "saved exact event",
            relayPublished: true,
            ...delivery,
          },
        })}
        onPublishOracleAttestation={vi.fn()}
      />,
    );
    // A signed local answer is not a verified resolution.
    expect(screen.getByText("Outcome: NO")).toBeVisible();
    expect(screen.queryByText(/^Resolved:/)).toBeNull();
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: /close market|retry|republish/i })).toBeNull();
    expect(screen.queryByText(/Engine|Relay/)).toBeNull();
  });

  it.each(["awaitingResolution", "resolved"] as const)(
    "marks a %s market thumbnail as closed for trading",
    (status) => {
      render(<CreatedMarketRow market={fixture({ status })} />);

      expect(screen.getByText("Closed")).toBeInTheDocument();
    },
  );

  it("shows unavailable engine state without claiming Active, Closed, or resolution", () => {
    render(
      <CreatedMarketRow
        market={fixture({
          status: "unknown",
          engineDataStatus: "unavailable",
          oracle: { type: "self", eventId: "oracle", outcomes: ["YES", "NO"] },
        })}
        onPublishOracleAttestation={vi.fn()}
      />,
    );
    expect(screen.getByText("Engine state unknown")).toBeInTheDocument();
    expect(screen.getByText("Engine state and volume unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Active")).toBeNull();
    expect(screen.queryByText("Closed")).toBeNull();
    expect(screen.queryByRole("button", { name: /close market/i })).toBeNull();
  });

  it("keeps retained closed state and volume without a per-row engine label", () => {
    render(
      <CreatedMarketRow
        market={fixture({ status: "resolved", engineDataStatus: "stale", volume: 75_000 })}
      />,
    );
    expect(screen.getByText("Closed")).toBeInTheDocument();
    expect(screen.getByText("Vol: 75 sats")).toBeInTheDocument();
    expect(screen.queryByText(/engine state/i)).toBeNull();
  });

  it.each([
    ["stale", false],
    ["current", true],
  ] as const)(
    "shows Active for an open market with a published outcome only from %s engine data",
    (engineDataStatus, active) => {
      render(
        <CreatedMarketRow
          market={fixture({
            status: "active",
            engineDataStatus,
            oracle: {
              type: "self",
              eventId: "oracle",
              outcomes: ["YES", "NO"],
              chosenOutcome: "NO",
              engineEvidence: {} as NonNullable<CreatedMarket["oracle"]>["engineEvidence"],
            },
          })}
        />,
      );
      if (active) expect(screen.getByText("Active")).toBeInTheDocument();
      else expect(screen.queryByText("Active")).toBeNull();
    },
  );
});

it("keeps Portfolio rows without publication capability", () => {
  render(
    <CreatedMarketRow
      market={fixture({
        oracle: {
          type: "self",
          eventId: "event",
          outcomes: ["YES", "NO"],
        },
      })}
      onView={vi.fn()}
    />,
  );
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: /close market/i })).toBeNull();
});
