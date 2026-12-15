// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
} from "@bitcaster/client-sdk/durableCustody";
import { BitcasterDB } from "@/stores/proof-db";
import { browserWalletDatabaseName } from "../browserWalletProfile";
import { removalCounterGap } from "../browserRecoveryIndex";
const SEED = new Uint8Array(64).fill(7);
const SCOPE_ID = deriveDurableCustodyScopeId({
  scopeKind: "wallet",
  walletId: deriveDurableCustodyWalletId(SEED),
});
const KEYSET = `01${"11".repeat(32)}`;
const OTHER_KEYSET = `01${"22".repeat(32)}`;
const databases: BitcasterDB[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) {
    database.close();
    await database.delete();
  }
});

function openDatabase(): BitcasterDB {
  const database = new BitcasterDB(browserWalletDatabaseName(SCOPE_ID));
  databases.push(database);
  return database;
}

/** Signed outputs of this browser: proofs with their NUT-13 counters, in any proof state. */
async function signed(database: BitcasterDB, keysetId: string, counters: readonly number[]) {
  await database.walletCounterCursors.put({
    scopeId: SCOPE_ID,
    keysetId,
    next: Math.max(...counters) + 1,
  });
  for (const counter of counters) {
    await database.custodyProofBackupAuthorities.put({
      scopeId: SCOPE_ID,
      proofId: `${keysetId}:${counter}`,
      derivationLocator: { schemaVersion: 1, kind: "nut13", keysetId, counter },
    } as never);
  }
}

describe("account removal counter gap", () => {
  it("names the CLI gap above the longest run of unused counters before a later output", async () => {
    const database = openDatabase();
    // Runs: 1 (counter 0 to 2), 399 (2 to 402) in one keyset, 299 in the other.
    await signed(database, KEYSET, [0, 2, 402]);
    await signed(database, OTHER_KEYSET, [299]);

    expect(await removalCounterGap(database, SCOPE_ID)).toEqual({
      longestRun: 399,
      cliGapLimit: 400,
    });
  });

  it("bounds a live proof whose counter this browser did not record by the cursor", async () => {
    const database = openDatabase();
    // A deposit signed counters 0 to 5. Failed orders left 6 to 320 unsigned.
    await signed(database, KEYSET, [0, 1, 2, 3, 4, 5]);
    // A withdrawal kept change at about counter 321 without a locator.
    await database.walletCounterCursors.put({ scopeId: SCOPE_ID, keysetId: KEYSET, next: 330 });
    await database.custodyProofs.put({
      scopeId: SCOPE_ID,
      proofId: "melt-change",
      keysetId: KEYSET,
      selectability: "selectable",
    } as never);
    await database.custodyProofBackupAuthorities.put({
      scopeId: SCOPE_ID,
      proofId: "melt-change",
      derivationLocator: null,
    } as never);

    // The change can be anywhere below the cursor, so the run can reach counter 328.
    expect(await removalCounterGap(database, SCOPE_ID)).toEqual({
      longestRun: 323,
      cliGapLimit: 324,
    });
  });

  it("does not warn below 300 unused counters, or for a keyset that is not local", async () => {
    const database = openDatabase();
    await signed(database, KEYSET, [0, 300]);
    // A proof of a keyset without a local cursor.
    await database.custodyProofBackupAuthorities.put({
      scopeId: SCOPE_ID,
      proofId: "foreign",
      derivationLocator: { schemaVersion: 1, kind: "nut13", keysetId: OTHER_KEYSET, counter: 900 },
    } as never);

    expect(await removalCounterGap(database, SCOPE_ID)).toBeNull();
  });
});
