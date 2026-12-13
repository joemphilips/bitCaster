// @vitest-environment node
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { Amount, Mint } from "@cashu/cashu-ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDurableOnchainMintQuote,
  markDurableOnchainMintQuoteUnknown,
  type DurableOnchainMintQuote,
} from "@bitcaster/client-sdk/durableOnchainMintQuote";
import { deriveNut20QuoteKey } from "@bitcaster/client-sdk/nut20QuoteKey";
import { toSeed } from "@/lib/bip39";
import {
  browserWalletDatabaseName,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import {
  BitcasterDB,
  DURABLE_BOLT11_MINT_QUOTE_OPERATION_METADATA_KEY,
  DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY,
  prepareProofOperation,
  type ProofOperationKind,
} from "@/stores/proof-db";
import { removalWorkCheck } from "@/test/seedHandoff";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SCOPE = browserWalletScopeIdFromMnemonic(MNEMONIC)!;
const QUOTE_KEY = deriveNut20QuoteKey(toSeed(MNEMONIC.split(" ")), 0);
const MINT_URL = "https://mint.example";
const HOUR_MS = 60 * 60 * 1_000;
const NOW_MS = 1_800_000_000_000;
const EXPIRY_SECONDS = NOW_MS / 1_000 + 60 * 60;
// A payment sent just before the expiry can still wait for its confirmations here.
const IN_CONFIRMATION_GRACE_MS = EXPIRY_SECONDS * 1_000 + HOUR_MS;
const AFTER_CONFIRMATION_GRACE_MS = EXPIRY_SECONDS * 1_000 + 6 * HOUR_MS + 1_000;

let database: BitcasterDB;

beforeEach(async () => {
  vi.spyOn(Mint.prototype, "checkMintQuoteOnchain").mockImplementation(async () => {
    const [{ quote }] = await database.onchainMintQuotes.toArray();
    return {
      quote: quote.quoteId,
      request: quote.address,
      unit: quote.unit,
      pubkey: quote.quotePubkey,
      expiry: EXPIRY_SECONDS,
      amount_paid: Amount.from(quote.amountPaid),
      amount_issued: Amount.from(quote.amountIssued),
    };
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW_MS);
  database = new BitcasterDB(browserWalletDatabaseName(SCOPE));
  await database.open();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  database.close();
  await Dexie.delete(browserWalletDatabaseName(SCOPE));
});

describe("account removal and prepared operations", () => {
  it("refuses a prepared wallet mint without a quote owner, and every other prepared kind", async () => {
    await prepared("unowned-mint", "wallet-mint", {});
    expect(await removalWorkCheck(database, SCOPE)).toBe("active-wallet-work");

    await database.proofOperations.clear();
    await prepared("send", "wallet-send", {});
    expect(await removalWorkCheck(database, SCOPE)).toBe("active-wallet-work");
  });

  it("lets the owning quote decide for a prepared wallet mint, and refuses one whose owner is gone", async () => {
    const quote = onchainQuote({ paid: 0, issued: 0 });
    await prepared("abandoned-part", "wallet-mint", {
      [DURABLE_ONCHAIN_MINT_QUOTE_OPERATION_METADATA_KEY]: quote.quoteRecordId,
    });
    // The owner record is absent.
    expect(await removalWorkCheck(database, SCOPE)).toBe("active-wallet-work");

    await database.onchainMintQuotes.add({
      scopeId: SCOPE,
      quoteRecordId: quote.quoteRecordId,
      quote,
    });
    vi.setSystemTime(AFTER_CONFIRMATION_GRACE_MS);
    expect(await removalWorkCheck(database, SCOPE)).toBe("passed");

    await prepared("orphan-bolt11-part", "wallet-mint", {
      [DURABLE_BOLT11_MINT_QUOTE_OPERATION_METADATA_KEY]: "ab".repeat(32),
    });
    expect(await removalWorkCheck(database, SCOPE)).toBe("active-wallet-work");
  });
});

describe("account removal and on-chain deposit quotes", () => {
  it.each([
    [
      "an open address that the mint knows",
      onchainQuote({ paid: 0, issued: 0 }),
      NOW_MS,
      "active-wallet-work",
    ],
    [
      "a quote without expiry",
      onchainQuote({ paid: 0, issued: 0, expiry: null }),
      AFTER_CONFIRMATION_GRACE_MS,
      "active-wallet-work",
    ],
    [
      "a paid amount that is not minted, after the expiry",
      onchainQuote({ paid: 3_000, issued: 1_000 }),
      AFTER_CONFIRMATION_GRACE_MS,
      "active-wallet-work",
    ],
    [
      "an expired address whose payment can still wait for its confirmations",
      onchainQuote({ paid: 0, issued: 0 }),
      IN_CONFIRMATION_GRACE_MS,
      "active-wallet-work",
    ],
    [
      "an expired address with nothing to mint",
      onchainQuote({ paid: 3_000, issued: 3_000 }),
      AFTER_CONFIRMATION_GRACE_MS,
      "passed",
    ],
    [
      "a quote that the mint does not know",
      markDurableOnchainMintQuoteUnknown(onchainQuote({ paid: 0, issued: 0 })),
      NOW_MS,
      "passed",
    ],
  ] as const)("decides on %s", async (_case, quote, nowMs, expected) => {
    await database.onchainMintQuotes.add({
      scopeId: SCOPE,
      quoteRecordId: quote.quoteRecordId,
      quote,
    });
    vi.setSystemTime(nowMs);
    expect(await removalWorkCheck(database, SCOPE)).toBe(expected);
  });

  it("refuses a quote record that does not decode", async () => {
    const quote = onchainQuote({ paid: 0, issued: 0 });
    await database.onchainMintQuotes.add({
      scopeId: SCOPE,
      quoteRecordId: quote.quoteRecordId,
      quote: { ...quote, revision: -1 },
    });
    vi.setSystemTime(AFTER_CONFIRMATION_GRACE_MS);
    expect(await removalWorkCheck(database, SCOPE)).toBe("active-wallet-work");
  });
});

async function prepared(
  operationId: string,
  kind: ProofOperationKind,
  metadata: Record<string, unknown>,
): Promise<void> {
  await prepareProofOperation(
    { operationId, kind, mintUrl: MINT_URL, inputs: [], outputs: {}, metadata },
    database,
  );
}

function onchainQuote(input: {
  readonly paid: number;
  readonly issued: number;
  readonly expiry?: number | null;
}): DurableOnchainMintQuote {
  const expiry = input.expiry === undefined ? EXPIRY_SECONDS : input.expiry;
  return createDurableOnchainMintQuote({
    mintUrl: MINT_URL,
    quoteKeyCounter: 0,
    quotePubkey: QUOTE_KEY.pubkey,
    response: {
      quote: "quote-1",
      request: "bcrt1qfakeaddress1",
      unit: "msat",
      pubkey: QUOTE_KEY.pubkey,
      ...(expiry === null ? {} : { expiry }),
      amount_paid: input.paid,
      amount_issued: input.issued,
    },
  });
}
