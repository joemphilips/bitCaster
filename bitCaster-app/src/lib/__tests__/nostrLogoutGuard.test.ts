// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeCtfRangeOrderPreparationArtifact,
  type CtfRangeOrderPreparationIdentity,
} from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { hasPendingWalletWork } from "@/lib/browserRecoveryIndex";
import { insertCtfRangePreparation } from "@/stores/ctf-range-order-db";
import { BitcasterDB } from "@/stores/proof-db";

const WALLET =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const OTHER_WALLET = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
const openDatabases: BitcasterDB[] = [];

function createDatabase(): BitcasterDB {
  const database = new BitcasterDB(`bitcaster-logout-guard-${crypto.randomUUID()}`);
  openDatabases.push(database);
  return database;
}

function preparation(scopeId: string): CtfRangeOrderPreparationIdentity {
  return {
    scopeId,
    rangeOperationId: "range-1",
    sourceOperationId: "range-1:source",
    authorizationId: "range-1:authorization",
    clientOrderId: "client-1",
    orderRouteId: "condition-a-YES",
    normalizedMint: "https://mint.example",
    conditionId: "condition-a",
    unit: "msat",
    tokenSide: "Outcome",
    side: "Buy",
    priceSubunits: 500,
    amountSubunits: 1_000,
    minimumFillAmountSubunits: 1_000,
    divisibility: 1_000,
    authorizationExpiresAtUnixSeconds: 1_000,
    preparationBytes: encodeCtfRangeOrderPreparationArtifact({ version: 1 }),
    feeConsentBytes: null,
    createdAtMs: 1,
  };
}

const scope = browserWalletScopeIdFromMnemonic(WALLET)!;

afterEach(async () => {
  for (const database of openDatabases.splice(0)) {
    database.close();
    await database.delete();
  }
});

describe("hasPendingWalletWork for range orders", () => {
  it("finds none without pending orders or active journal work", async () => {
    expect(await hasPendingWalletWork(createDatabase(), scope)).toBe(false);
  });

  it("finds an active range order in the journal of the active wallet", async () => {
    const database = createDatabase();
    await insertCtfRangePreparation(
      preparation(browserWalletScopeIdFromMnemonic(WALLET)!),
      database,
    );

    expect(await hasPendingWalletWork(database, scope)).toBe(true);
  });

  it("does not count journal work of another wallet scope", async () => {
    const database = createDatabase();
    await insertCtfRangePreparation(
      preparation(browserWalletScopeIdFromMnemonic(OTHER_WALLET)!),
      database,
    );

    expect(await hasPendingWalletWork(database, scope)).toBe(false);
  });

  it("rejects an unreadable journal", async () => {
    const database = createDatabase();
    database.close({ disableAutoOpen: true });

    await expect(hasPendingWalletWork(database, scope)).rejects.toThrow();
  });
});
