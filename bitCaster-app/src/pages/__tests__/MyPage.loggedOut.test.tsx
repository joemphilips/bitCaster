import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MyPage } from "../MyPage";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";

// The real funds part is shown here: the portfolio, its state and the wallet store.
const fetched = vi.fn(async () => Response.json({}));

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", fetched);
  useSettingsStore.setState({
    language: "en",
    nostrProfile: null,
    signerConnectionStatus: "disconnected",
    signerPublicKey: null,
  });
  useWalletStore.setState({ mnemonic: "" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("shows only the start of a wallet to a visitor without an account and without a wallet", async () => {
  render(
    <MemoryRouter initialEntries={["/portfolio"]}>
      <Routes>
        <Route path="/portfolio" element={<MyPage />} />
      </Routes>
    </MemoryRouter>,
  );

  expect(screen.getByRole("heading", { level: 1, name: "My page" })).toBeVisible();
  expect(await screen.findByText("Welcome to bitCaster")).toBeVisible();
  expect(screen.getByRole("button", { name: "Get Started" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Settings" })).toBeVisible();

  // No control of funds and no number of a wallet.
  for (const name of [/deposit/i, /withdraw/i, /cash out/i, /share/i, /edit profile/i])
    expect(screen.queryByRole("button", { name })).toBeNull();
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.queryByRole("tab")).toBeNull();
  for (const label of ["Balance", "Total Value", "Positions Value", "Predictions"])
    expect(screen.queryByText(label)).toBeNull();
  expect(document.body).not.toHaveTextContent(/\bsats?\b/i);
  expect(screen.queryByTestId("profile-header")).toBeNull();
  // Nothing is read for a visitor: no portfolio, no profile, no markets.
  expect(fetched).not.toHaveBeenCalled();
});
