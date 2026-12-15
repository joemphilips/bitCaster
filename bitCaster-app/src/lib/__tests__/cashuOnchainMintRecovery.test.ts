// @vitest-environment node
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveNut20QuoteKey } from "@bitcaster/client-sdk/nut20QuoteKey";
import {
  serializeDurableWalletMintOperation,
  toDurableCustodyProofOperationInput,
} from "@bitcaster/client-sdk/durableWalletOperation";
import {
  createFakeOnchainMint,
  FAKE_ONCHAIN_MINT_URL,
} from "../../../../bitcaster-client-sdk/test/support/fakeOnchainMint.ts";
import { toSeed } from "@/lib/bip39";
import {
  browserWalletDatabaseName,
  browserWalletScopeIdFromMnemonic,
  setActiveBrowserWalletProfile,
} from "@/lib/browserWalletProfile";
import {
  activateBrowserWalletDatabase,
  db,
  getProofOperation,
  prepareProofOperation,
  type StoredOutputData,
} from "@/stores/proof-db";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SEED = toSeed(MNEMONIC.split(" "));
const SCOPE = browserWalletScopeIdFromMnemonic(MNEMONIC)!;

const mocks = vi.hoisted(() => ({ wallet: null as unknown }));

vi.mock("@/stores/wallet", () => ({
  getWalletForMnemonicUnit: vi.fn(async () => mocks.wallet),
  useWalletStore: {
    getState: () => ({ mnemonic: MNEMONIC, activeMintUrl: "https://mint.example" }),
  },
}));

import { recoverPendingWalletMints } from "../cashu";

afterEach(async () => {
  db.close();
  await Dexie.delete(browserWalletDatabaseName(SCOPE));
});

describe("startup recovery of wallet mints", () => {
  it("does not send an on-chain mint operation again, because the deposit quote owns it", async () => {
    setActiveBrowserWalletProfile(MNEMONIC);
    activateBrowserWalletDatabase(SCOPE);
    const mint = createFakeOnchainMint({ minMsat: 2_000, maxMsat: 5_000, nowUnixSeconds: 1 });
    const wallet = mint.wallet(SEED);
    await wallet.loadMint();
    mocks.wallet = wallet;
    const key = deriveNut20QuoteKey(SEED, 0);
    const quote = await wallet.createMintQuoteOnchain(key.pubkey);
    mint.pay(quote.quote, 3_000n);
    // An on-chain part that the deposit flow abandoned after a refusal stays prepared.
    const preview = await wallet.prepareMint(
      "onchain",
      3_000,
      { quote: quote.quote, pubkey: key.pubkey },
      { privkey: key.privateKey },
    );
    const operation = serializeDurableWalletMintOperation({
      operationId: "onchain-abandoned-part",
      mintUrl: FAKE_ONCHAIN_MINT_URL,
      unit: "msat",
      preview,
    });
    const custody = toDurableCustodyProofOperationInput(operation);
    await prepareProofOperation(
      {
        operationId: operation.operationId,
        kind: "wallet-mint",
        mintUrl: FAKE_ONCHAIN_MINT_URL,
        inputs: [],
        outputs: structuredClone(custody.outputs) as unknown as Record<string, StoredOutputData[]>,
        metadata: { ...custody.metadata, baseAsset: "sat" },
      },
      db,
    );

    const result = await recoverPendingWalletMints();

    expect(mint.calls.mintRequests).toBe(0);
    expect(result).toEqual({ pending: 0 });
    expect((await getProofOperation(operation.operationId, db))?.state).toBe("prepared");
  });
});
