import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ADR-059 decision 1: the app runs the one-time bookmark backfill when the wallet is ready and holds a position.

const SUBJECT = "a".repeat(64);
const MARKET = "b".repeat(64);

const mocks = vi.hoisted(() => ({
  subject: null as string | null,
  wallet: { mnemonic: "wallet-a", setupComplete: true },
  activeScopeId: "scope-wallet-a" as string | null,
  custody: [] as { conditionId: string | null; receivedAtMs: number }[],
  readCustody: vi.fn(),
  backfill: vi.fn(),
  runs: [] as Promise<unknown>[],
}));

vi.mock("@bitcaster/client-sdk/accountData", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@bitcaster/client-sdk/accountData")>();
  return {
    ...actual,
    runAccountBookmarkBackfillOnce: (
      input: Parameters<typeof actual.runAccountBookmarkBackfillOnce>[0],
    ) => {
      const run = actual.runAccountBookmarkBackfillOnce(input);
      mocks.runs.push(run);
      return run;
    },
  };
});

vi.mock("@/hooks/useConnectedSignerPubkey", () => ({
  useConnectedSignerPubkey: () => mocks.subject,
}));

vi.mock("@/stores/wallet", () => ({
  useWalletStore: (selector: (state: typeof mocks.wallet) => unknown) => selector(mocks.wallet),
}));

vi.mock("@/lib/browserWalletProfile", () => ({
  activeBrowserWalletScopeId: () => mocks.activeScopeId,
  browserWalletScopeIdFromMnemonic: (mnemonic: string) => (mnemonic ? `scope-${mnemonic}` : null),
}));

vi.mock("@/lib/nostr", () => ({ getNdk: () => ({ signer: {} }) }));

vi.mock("@/lib/markets", () => ({
  createAuthenticatedBrowserEngineClient: () => ({ backfillAccountBookmarks: mocks.backfill }),
}));

vi.mock("@/stores/portfolio-custody", () => ({
  readCanonicalPortfolioCustody: mocks.readCustody,
}));

const { useAccountBookmarkBackfill } = await import("../useAccountBookmarkBackfill");

beforeEach(() => {
  localStorage.clear();
  mocks.subject = SUBJECT;
  mocks.wallet = { mnemonic: "wallet-a", setupComplete: true };
  mocks.activeScopeId = "scope-wallet-a";
  mocks.custody = [];
  mocks.runs.length = 0;
  mocks.readCustody.mockReset().mockImplementation(async () => mocks.custody);
  mocks.backfill.mockReset().mockResolvedValue(undefined);
});

describe("useAccountBookmarkBackfill", () => {
  it("runs the backfill once for a ready wallet that holds a position", async () => {
    mocks.wallet.setupComplete = false;
    mocks.custody = [
      { conditionId: null, receivedAtMs: 3 },
      { conditionId: MARKET, receivedAtMs: 2 },
    ];

    renderHook(() => useAccountBookmarkBackfill());
    await expect(mocks.runs[0]).resolves.toBe("sent");
    renderHook(() => useAccountBookmarkBackfill());
    await expect(mocks.runs[1]).resolves.toBe("done-before");

    expect(mocks.readCustody).toHaveBeenCalledOnce();
    expect(mocks.readCustody).toHaveBeenCalledWith("scope-wallet-a");
    expect(mocks.backfill).toHaveBeenCalledOnce();
    expect(mocks.backfill.mock.calls[0]![0]).toEqual([MARKET]);
  });

  it("does not run the backfill for an empty wallet", async () => {
    mocks.custody = [{ conditionId: null, receivedAtMs: 1 }];

    renderHook(() => useAccountBookmarkBackfill());

    await expect(mocks.runs[0]).resolves.toBe("no-position");
    expect(mocks.backfill).not.toHaveBeenCalled();
  });

  it("waits for a login and a ready wallet", () => {
    mocks.subject = null;
    renderHook(() => useAccountBookmarkBackfill()).unmount();
    mocks.subject = SUBJECT;
    mocks.wallet = { mnemonic: "", setupComplete: true };
    renderHook(() => useAccountBookmarkBackfill()).unmount();
    mocks.wallet = { mnemonic: "wallet-a", setupComplete: true };
    mocks.activeScopeId = "scope-wallet-b";
    renderHook(() => useAccountBookmarkBackfill());

    expect(mocks.runs).toHaveLength(0);
    expect(mocks.readCustody).not.toHaveBeenCalled();
  });
});
