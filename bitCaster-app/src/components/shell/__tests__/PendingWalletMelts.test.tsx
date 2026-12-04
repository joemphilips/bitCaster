import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const mocks = vi.hoisted(() => ({
  inProgress: undefined as boolean | undefined,
  hasBrowserWalletMeltInProgress: vi.fn(async (_scopeId: string) => false),
}));

// The durable query itself is covered against IndexedDB in browserDurableWalletMelt.test.ts.
vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => unknown) => {
    void query();
    return mocks.inProgress;
  },
}));
vi.mock("@/lib/browserDurableWalletMelt", () => ({
  hasBrowserWalletMeltInProgress: mocks.hasBrowserWalletMeltInProgress,
}));
vi.mock("@/stores/wallet", () => ({
  useWalletStore: (selector: (state: { mnemonic: string }) => unknown) =>
    selector({ mnemonic: MNEMONIC }),
}));

import { PendingWalletMelts } from "../PendingWalletMelts";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mocks.hasBrowserWalletMeltInProgress.mockClear();
});

describe("PendingWalletMelts", () => {
  it("shows an unsettled Lightning payment of the active wallet", () => {
    mocks.inProgress = true;
    render(<PendingWalletMelts />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "A Lightning payment is in progress. Its funds stay reserved until the mint confirms the result.",
    );
    expect(mocks.hasBrowserWalletMeltInProgress).toHaveBeenCalledWith(
      browserWalletScopeIdFromMnemonic(MNEMONIC),
    );
  });

  it("shows nothing while the query loads or finds no payment", () => {
    for (const value of [undefined, false]) {
      mocks.inProgress = value;
      const { unmount } = render(<PendingWalletMelts />);
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      unmount();
    }
  });
});
