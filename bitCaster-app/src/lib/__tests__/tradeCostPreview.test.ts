import { describe, expect, it } from "vitest";
import { displaySharesToFaceSubunits, faceSubunitsToDisplayShares } from "@/lib/tradeCostPreview";

describe("trade display-unit conversion", () => {
  it("maps display shares to the market divisibility share face", () => {
    expect(displaySharesToFaceSubunits(3, "sat", 1_000)).toBe(3_000);
    expect(faceSubunitsToDisplayShares(3_000, "sat", 1_000)).toBe(3);
  });
});
