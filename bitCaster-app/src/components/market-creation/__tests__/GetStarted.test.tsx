import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GetStarted } from "../GetStarted";

describe("GetStarted", () => {
  it("asks which kind of market the user wants to create", () => {
    render(<GetStarted outcomeType={null} />);

    expect(
      screen.getByRole("heading", { name: "What kind of market do you want to create?" }),
    ).toBeInTheDocument();
  });

  it("shows the combinatorial market as not available yet and no numeric market", async () => {
    const onOutcomeTypeSelect = vi.fn();
    const user = userEvent.setup();

    render(<GetStarted outcomeType={null} onOutcomeTypeSelect={onOutcomeTypeSelect} />);

    const combinatorial = screen.getByRole("button", { name: /Combinatorial/i });

    expect(combinatorial).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Numeric/i })).not.toBeInTheDocument();
    await user.click(combinatorial);
    expect(onOutcomeTypeSelect).not.toHaveBeenCalled();
  });
});
