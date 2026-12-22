import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { knownMarketTitle, rememberMarketTitle, useMarketTitles } from "../useMarketTitles";

describe("market titles", () => {
  it("knows the title of an order before the engine accepts it", () => {
    const { result, rerender } = renderHook(() => useMarketTitles());
    expect(result.current.get("condition-1-YES")).toBeUndefined();

    rememberMarketTitle("condition-1-YES", "Will it rain?");
    rerender();

    expect(result.current.get("condition-1-YES")).toBe("Will it rain?");
    expect(knownMarketTitle("order-1", "condition-1-YES")).toBe("Will it rain?");
  });
});
