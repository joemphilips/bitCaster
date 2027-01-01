import { act, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketsPage } from "../MarketsPage";

const latest = "/errors/market-latest-trades-unavailable";
const catalogue = "/errors/market-catalogue-unavailable";
const request = vi.fn<typeof fetch>();
// The page also loads the tag chips, and a search the list of the Futures.
// Only catalogue requests of the Predictions reach `request`.
const fetchByRoute: typeof fetch = (input, init) =>
  String(input).includes("/api/v1/market-tags")
    ? Promise.resolve(Response.json([]))
    : String(input).includes("numeric=only")
      ? Promise.resolve(Response.json({ markets: [] }))
      : request(input, init);

function refused(type: string, retryAfter?: string) {
  return Response.json(
    { type },
    { status: 503, headers: retryAfter ? { "Retry-After": retryAfter } : {} },
  );
}

function success() {
  const market = {
    conditionId: "new",
    title: "New market",
    state: "open",
    outcomes: ["YES", "NO"],
    baseAsset: "sat",
    divisibility: 1_000,
    latestConfirmedTrades: [],
    createdAt: "2026-01-01T00:00:00Z",
  };
  return Response.json({ markets: [market] });
}

function showPage() {
  return render(
    <MemoryRouter initialEntries={["/markets?search=old"]}>
      <MarketsPage />
      <Link to="/markets?search=new">Change search</Link>
    </MemoryRouter>,
  );
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("market catalogue retries", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    request.mockReset();
    vi.stubGlobal("fetch", fetchByRoute);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    [undefined, 1_000],
    ["2", 2_000],
  ] as const)("keeps loading until recovery with Retry-After %s", async (header, delay) => {
    request.mockResolvedValueOnce(refused(latest, header)).mockResolvedValueOnce(success());
    showPage();
    await advance(delay - 1);
    expect(screen.getByText("Loading markets...")).toBeVisible();
    expect(request).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(request.mock.calls[1][0]).toBe(request.mock.calls[0][0]);
    expect(screen.getByText("New market")).toBeVisible();
    expect(screen.queryByText(/Failed to load markets/)).toBeNull();
  });

  it("shows Retry only after 30 seconds of catalogue refusals", async () => {
    request.mockImplementation(async () => refused(catalogue));
    showPage();
    await advance(29_999);
    expect(screen.getByText("Loading markets...")).toBeVisible();
    expect(request.mock.calls.length).toBeGreaterThan(1);
    await advance(1);
    expect(screen.getByText(/Failed to load markets/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("cancels the old retry when search changes", async () => {
    request.mockResolvedValueOnce(refused(latest)).mockResolvedValueOnce(success());
    showPage();
    await advance(500);
    expect(screen.getByText("Loading markets...")).toBeVisible();
    fireEvent.click(screen.getByText("Change search"));
    await advance(30_000);
    expect(request.mock.calls[1][0]).toContain("search=new");
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.getByText("New market")).toBeVisible();
  });

  it("cancels a pending retry on unmount", async () => {
    request.mockResolvedValueOnce(refused(latest));
    const page = showPage();
    await advance(500);
    expect(screen.getByText("Loading markets...")).toBeVisible();
    page.unmount();
    await advance(30_000);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["other problem", async () => refused("/errors/other")],
    ["500", async () => Response.json({ type: latest }, { status: 500 })],
    ["network failure", () => Promise.reject(new TypeError("offline"))],
  ] as const)("fails immediately on %s", async (_, failure) => {
    request.mockImplementation(failure);
    showPage();
    await advance(0);
    expect(screen.getByText(/Failed to load markets/)).toBeVisible();
    await advance(30_000);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
