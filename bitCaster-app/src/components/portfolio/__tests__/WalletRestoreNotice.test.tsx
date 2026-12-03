import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WalletRecoveryStatus } from "@bitcaster/client-sdk/walletRecoveryStatus";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import type { Fund, PortfolioHoldingsReads, Position } from "@/types/portfolio";
import { WalletRestoreNotice } from "../WalletRestoreNotice";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("react-router", () => ({ useNavigate: () => navigate }));

// A user can meet a new empty wallet after an address change (release 7 D5).
const NOTICE = "Used bitCaster at another web address? Restore your wallet with its seed phrase.";
const tag = { activation: { scopeId: "scope", epoch: 1 }, mintSetTag: "[]" };
const completed: WalletRecoveryStatus = { kind: "completed", tag, passSeq: 1, coverage: "full" };
const fund: Fund = { id: "fund", unit: "sats", amount: 1_000, mintUrl: "https://mint.example" };
const position = { id: "position", marketId: "market", status: "active" } as Position;

function holdings(funds: Fund[] = [], positions: Position[] = []): PortfolioHoldingsReads {
  return {
    funds: { kind: "ok", tag, afterPassSeq: 1, value: funds },
    positions: { kind: "ok", tag, afterPassSeq: 1, value: positions },
  };
}

function renderNotice(status = completed, reads = holdings()) {
  return render(<WalletRestoreNotice status={status} holdings={reads} />);
}

beforeEach(() => {
  navigate.mockReset();
  // The browser generated this wallet, and the user did not confirm its seed backup.
  useWalletStore.setState({ walletBackupState: "needs_backup" });
});

afterEach(() => {
  useWalletStore.setState({ walletBackupState: "none" });
  useSettingsStore.setState({ walletRestoreNoticeDismissed: false });
  localStorage.removeItem("bitcaster-wallet");
  localStorage.removeItem("bitcaster-settings");
});

describe("WalletRestoreNotice", () => {
  it("shows one notice with the restore action on a new empty wallet", () => {
    renderNotice();

    expect(screen.getByRole("note")).toHaveTextContent(NOTICE);
    expect(screen.getByRole("button", { name: "Restore Wallet" })).toBeInTheDocument();
  });

  it("opens the seed restore in the wallet settings", async () => {
    renderNotice();

    await userEvent.click(screen.getByRole("button", { name: "Restore Wallet" }));

    expect(navigate).toHaveBeenCalledWith("/settings?category=cashu");
  });

  it("stays closed in this browser after the user dismisses it", async () => {
    const { unmount } = renderNotice();

    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    const saved = localStorage.getItem("bitcaster-settings")!;
    expect(
      (JSON.parse(saved) as { state: { walletRestoreNoticeDismissed?: boolean } }).state
        .walletRestoreNoticeDismissed,
    ).toBe(true);
    // A reload starts from the default state, then reads the saved settings.
    unmount();
    useSettingsStore.setState({ walletRestoreNoticeDismissed: false });
    localStorage.setItem("bitcaster-settings", saved);
    await useSettingsStore.persist.rehydrate();
    renderNotice();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it.each([
    ["funds", holdings([fund])],
    ["positions", holdings([], [position])],
  ])("does not show when the wallet has %s", (_, reads) => {
    renderNotice(completed, reads);

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("does not show for an entered seed", () => {
    useWalletStore.setState({ walletBackupState: "confirmed" });
    renderNotice();

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("does not show before the holdings are final", () => {
    renderNotice({ kind: "checking", tag });

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });
});
