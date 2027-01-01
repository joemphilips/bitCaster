import { fireEvent, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { SpendSlider } from "../SpendSlider";
import { useBalance } from "@/stores/wallet";

vi.mock("@/stores/wallet", () => ({
  useBalance: vi.fn(),
  DEFAULT_MINT_URL: "https://mint.example",
}));

function renderSlider(props: Partial<Parameters<typeof SpendSlider>[0]> = {}) {
  const onPick = vi.fn();
  render(
    <SpendSlider baseAsset="sat" spendSats={0} tone="rgb(16 185 129)" onPick={onPick} {...props} />,
  );
  return { onPick, slider: screen.getByTestId("trade-spend-slider") as HTMLInputElement };
}

describe("SpendSlider", () => {
  beforeEach(() => {
    // The wallet answers in msat.
    vi.mocked(useBalance).mockReset().mockReturnValue(20_000_999);
  });

  it("reads the balance of the market's asset at the mint of the markets, and shows whole sats", () => {
    renderSlider({ baseAsset: "sat" });

    // Sats at another mint pay no order.
    expect(useBalance).toHaveBeenCalledWith("https://mint.example", { baseAsset: "sat" });
    expect(screen.getByTestId("trade-available")).toHaveTextContent("20,000 sats");
    expect(screen.getByText("Available")).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Available" })).toBeEnabled();
  });

  it("turns a part of the balance into whole sats, rounded down", () => {
    const { slider, onPick } = renderSlider();

    fireEvent.change(slider, { target: { value: "25" } });
    fireEvent.change(slider, { target: { value: "33" } });
    fireEvent.change(slider, { target: { value: "100" } });

    expect(onPick.mock.calls).toEqual([[5_000], [6_600], [20_000]]);
  });

  it("states nothing when the handle goes back to the start", () => {
    const { slider, onPick } = renderSlider({ spendSats: 10_000 });

    fireEvent.change(slider, { target: { value: "0" } });

    expect(onPick.mock.calls).toEqual([[0]]);
  });

  it("never states more than the balance", () => {
    vi.mocked(useBalance).mockReturnValue(1_999);
    const { slider, onPick } = renderSlider();

    expect(screen.getByTestId("trade-available")).toHaveTextContent("1 sats");
    fireEvent.change(slider, { target: { value: "100" } });
    fireEvent.change(slider, { target: { value: "99" } });

    expect(onPick.mock.calls).toEqual([[1], [0]]);
  });

  it.each([
    [0, "0"],
    [5_000, "25"],
    [10_050, "50"],
    [20_000, "100"],
    [90_000, "100"],
  ])("shows %i stated sats as the part %s of the balance", (spendSats, part) => {
    const { slider } = renderSlider({ spendSats });

    expect(slider).toHaveValue(part);
  });

  it.each([0, 999])("cannot move with a balance of %i msat", (balance) => {
    vi.mocked(useBalance).mockReturnValue(balance);
    const { slider } = renderSlider({ spendSats: 700 });

    expect(slider).toBeDisabled();
    expect(slider).toHaveValue("0");
    expect(screen.getByTestId("trade-available")).toHaveTextContent("0 sats");
  });

  it("cannot move in a closed form", () => {
    const { slider } = renderSlider({ disabled: true });

    expect(slider).toBeDisabled();
  });

  it("puts a note at the other end of the balance line", () => {
    renderSlider({ children: <span data-testid="note">3 shares</span> });

    const line = screen.getByTestId("trade-available").parentElement!.parentElement!;
    expect(line).toContainElement(screen.getByTestId("note"));
    expect(line.lastElementChild).toBe(screen.getByTestId("note"));
  });

  it("names the balance in Japanese", () => {
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <SpendSlider baseAsset="sat" spendSats={0} tone="red" onPick={vi.fn()} />
      </I18nextProvider>,
    );

    expect(screen.getByRole("slider", { name: "利用可能額" })).toBeInTheDocument();
    expect(screen.getByText("利用可能額")).toBeInTheDocument();
  });
});
