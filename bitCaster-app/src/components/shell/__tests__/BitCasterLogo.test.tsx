import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BitCasterLogo } from "../BitCasterLogo";

describe("BitCasterLogo", () => {
  it("renders the bitCaster wordmark without a beta suffix", () => {
    render(<BitCasterLogo />);
    expect(screen.getByRole("img", { name: "bitCaster" }).textContent).toBe("bitCaster");
    expect(screen.queryByText(/beta|β/i)).not.toBeInTheDocument();
  });

  it("preserves an explicit accessible label", () => {
    render(<BitCasterLogo ariaLabel="bitCaster home" />);
    expect(screen.getByRole("img", { name: "bitCaster home" })).toBeInTheDocument();
  });

  it("draws the Odds mark ring in blue and orange", () => {
    const { container } = render(<BitCasterLogo />);
    const strokes = [...container.querySelectorAll("path[stroke-width='10']")].map((ring) =>
      ring.getAttribute("stroke"),
    );
    expect(strokes).toEqual(["#2563eb", "#f7931a"]);
  });

  it("draws the b and the wordmark as paths in the header color and accepts size classes", () => {
    const { container } = render(<BitCasterLogo className="h-8 w-auto" />);
    expect(screen.getByRole("img", { name: "bitCaster" })).toHaveClass("h-8", "w-auto");
    // The wordmark is outlines, so it does not depend on a font.
    expect(container.querySelector("text")).toBeNull();
    expect(container.querySelector("g")).toHaveAttribute("stroke", "currentColor");
    expect(container.querySelector("path[fill='currentColor']")).not.toBeNull();
  });
});
