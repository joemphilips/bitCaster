import { render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { describe, expect, it } from "vitest";
import { PLChart } from "../PLChart";
import type { PLChartData } from "@/types/portfolio";

const chartData: PLChartData = {
  "1D": [{ timestamp: "2026-01-01T00:00:00Z", cumulativePL: 1_000 }],
  "1W": [],
  "1M": [],
  ALL: [{ timestamp: "2026-01-01T00:00:00Z", cumulativePL: 1_000 }],
};

describe("PLChart", () => {
  it("names the time ranges in Japanese", async () => {
    await i18n.changeLanguage("ja");
    try {
      render(<PLChart chartData={chartData} selectedTimeRange="ALL" totalValueMsat={0} />);
      for (const name of ["1日", "1週間", "1か月", "全期間"])
        expect(screen.getByRole("button", { name })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "全期間" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(screen.queryByRole("button", { name: /^(1D|1W|1M|ALL)$/ })).toBeNull();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it.each([
    ["en", "No data"],
    ["ja", "データがありません"],
  ])("states an empty range in %s", async (language, text) => {
    await i18n.changeLanguage(language);
    try {
      render(<PLChart chartData={chartData} selectedTimeRange="1W" totalValueMsat={0} />);
      expect(screen.getByText(text)).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("puts the actions between the value and its chart", () => {
    const { container } = render(
      <PLChart
        chartData={chartData}
        selectedTimeRange="ALL"
        totalValueMsat={15_000_000}
        actions={<button type="button">act</button>}
      />,
    );
    const follows = (first: Element, second: Element) =>
      first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING;
    const action = screen.getByRole("button", { name: "act" });
    expect(follows(screen.getByRole("group", { name: "15,000 sats" }), action)).toBeTruthy();
    expect(follows(action, container.querySelector("[aria-busy]")!)).toBeTruthy();
    expect(follows(action, screen.getByRole("button", { name: "1D" }))).toBeTruthy();
  });

  it("suppresses value changes and the chart while valuation is unknown", () => {
    render(
      <PLChart
        chartData={chartData}
        selectedTimeRange="ALL"
        totalValueMsat={0}
        totalValueKnown={false}
      />,
    );

    expect(screen.queryByText(/estimated portfolio value change/i)).not.toBeInTheDocument();
    expect(document.querySelector("svg")).not.toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(2);
  });

  it("keeps the value-change chart without the explanatory caveat", () => {
    render(
      <PLChart
        chartData={{
          "1D": [
            { timestamp: "2026-01-01T00:00:00Z", cumulativePL: 1_000 },
            { timestamp: "2026-01-02T00:00:00Z", cumulativePL: 1_500 },
          ],
          "1W": [],
          "1M": [],
          ALL: [],
        }}
        selectedTimeRange="1D"
        totalValueMsat={1_500}
        totalValueKnown
      />,
    );

    expect(
      screen.queryByText(
        "Estimated portfolio value change. Cash flows are included. This is not investment return.",
      ),
    ).not.toBeInTheDocument();
    expect(document.querySelector("svg")).toBeInTheDocument();
  });

  it("marks only the chart box busy while a new range loads", () => {
    render(
      <PLChart
        chartData={chartData}
        selectedTimeRange="1W"
        totalValueMsat={1_000}
        totalValueKnown
        loading
      />,
    );

    expect(screen.getByRole("status", { name: "Loading…" })).toBeInTheDocument();
    expect(screen.queryByText("No data")).not.toBeInTheDocument();
    expect(document.querySelector("svg")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1W" })).toHaveAttribute("aria-pressed", "true");
  });
});
