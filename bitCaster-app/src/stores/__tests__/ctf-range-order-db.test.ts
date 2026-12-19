// @vitest-environment node
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
} from "@bitcaster/client-sdk/durableCustody";
import {
  encodeCtfRangeOrderPreparationArtifact,
  type CtfRangeOrderPreparationIdentity,
} from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import {
  appendCtfRangePreparationConsolidation,
  appendCtfRangePreparationConsolidationInTransaction,
  bindCtfRangePreparationAdmission,
  hasSubmittedCtfRangeOrder,
  hasActiveCtfRangePreparation,
  readPreparedCtfRangeSells,
  insertCtfRangePreparation,
  insertCtfRangePreparationInTransaction,
  pageActiveCtfRangePreparations,
  readActiveCtfRangePreparationByClientOrderId,
  readCtfRangePreparationConsolidations,
  readCtfRangePreparation,
  transitionCtfRangePreparation,
} from "../ctf-range-order-db";
import { BitcasterDB } from "../proof-db";

const openDatabases: BitcasterDB[] = [];

afterEach(async () => {
  for (const database of openDatabases.splice(0)) {
    database.close();
    await database.delete();
  }
});

describe("browser CTF range order journal", () => {
  it("finds active work beyond a visible page without attributing it to another wallet", async () => {
    const database = createDatabase();
    const records = Array.from({ length: 10 }, (_, index) =>
      identity(`range-${index}`, `client-${index}`, index + 1),
    );
    for (const record of records) await insertCtfRangePreparation(record, database);
    const target = records[9]!;
    expect(await hasActiveCtfRangePreparation(target.scopeId, database)).toBe(true);
    expect(
      await hasActiveCtfRangePreparation(
        deriveDurableCustodyScopeId({
          scopeKind: "wallet",
          walletId: "f".repeat(64),
        }),
        database,
      ),
    ).toBe(false);
    expect(
      (
        await readActiveCtfRangePreparationByClientOrderId(
          target.scopeId,
          target.clientOrderId,
          database,
        )
      )?.rangeOperationId,
    ).toBe(target.rangeOperationId);
    expect(
      await readActiveCtfRangePreparationByClientOrderId(target.scopeId, "absent-client", database),
    ).toBeNull();
  });

  it("reads the prepared sells of one market", async () => {
    const database = createDatabase();
    const sell = { ...identity("range-sell", "client-sell", 1), side: "Sell" as const };
    await insertCtfRangePreparation(identity("range-buy", "client-buy", 2), database);
    expect(await readPreparedCtfRangeSells(sell.scopeId, "condition-a", database)).toEqual({
      records: [],
      overflow: false,
    });

    await insertCtfRangePreparation(sell, database);
    expect(
      (await readPreparedCtfRangeSells(sell.scopeId, "condition-a", database)).records.map(
        ({ rangeOperationId }) => rangeOperationId,
      ),
    ).toEqual(["range-sell"]);
    expect(
      (await readPreparedCtfRangeSells(sell.scopeId, "condition-b", database)).records,
    ).toEqual([]);

    await transitionCtfRangePreparation(
      {
        scopeId: sell.scopeId,
        rangeOperationId: sell.rangeOperationId,
        expectedRevision: 0,
        from: "prepared",
        to: "terminal",
        updatedAtMs: 3,
      },
      database,
    );
    expect(
      (await readPreparedCtfRangeSells(sell.scopeId, "condition-a", database)).records,
    ).toEqual([]);
  });

  it("persists an exact identity idempotently and rejects substitution", async () => {
    const database = createDatabase();
    const input = identity("range-a", "client-a", 10);

    const inserted = await insertCtfRangePreparation(input, database);
    expect(inserted.lifecycleState).toBe("prepared");
    expect(inserted.revision).toBe(0);
    expect(await insertCtfRangePreparation(input, database)).toEqual(inserted);

    await expect(
      insertCtfRangePreparation({ ...input, amountSubunits: 20_000 }, database),
    ).rejects.toThrow(/conflicts with its persisted authority/);
    expect(await readCtfRangePreparation(input.scopeId, input.rangeOperationId, database)).toEqual(
      inserted,
    );
  });

  it("refuses a newer preparation field without changing the journal", async () => {
    const database = createDatabase();
    const input = identity("range-newer", "client-newer", 10);
    const original = await insertCtfRangePreparation(input, database);
    const newer = { ...original, futureMetadata: { flags: [1, 2] } };
    await database.ctfRangePreparations.put(newer);
    database.close();
    await database.open();

    const journal = database.ctfRangePreparations;
    const writes: string[] = [];
    journal.hook("creating", () => {
      writes.push("create");
    });
    journal.hook("updating", () => {
      writes.push("update");
    });
    journal.hook("deleting", () => {
      writes.push("delete");
    });

    await expect(
      pageActiveCtfRangePreparations({ scopeId: input.scopeId, limit: 10 }, database),
    ).rejects.toThrow(/preparation record fields are invalid/);
    expect(writes).toEqual([]);
    expect(await journal.toArray()).toEqual([newer]);
  });

  it("reads a prior browser preparation without native fee consent authority", async () => {
    const database = createDatabase();
    const input = identity("range-legacy-consent", "client-legacy-consent", 11);
    const inserted = await insertCtfRangePreparation(input, database);
    const { feeConsentBytes: _, ...legacy } = inserted;
    await database.ctfRangePreparations.put(legacy as typeof inserted);

    expect(await readCtfRangePreparation(input.scopeId, input.rangeOperationId, database)).toEqual(
      inserted,
    );
    expect(await insertCtfRangePreparation(input, database)).toEqual(inserted);
  });

  it("records the one-step lifecycle with revision CAS", async () => {
    const database = createDatabase();
    const input = identity("range-bind", "client-bind", 20);
    await insertCtfRangePreparation(input, database);
    // The one-step path never writes capability-requested.
    await expect(
      transitionCtfRangePreparation(
        {
          scopeId: input.scopeId,
          rangeOperationId: input.rangeOperationId,
          expectedRevision: 0,
          from: "prepared",
          to: "capability-requested",
          updatedAtMs: 21,
        },
        database,
      ),
    ).rejects.toThrow(/transition is invalid/);
    const requested = await transitionCtfRangePreparation(
      {
        scopeId: input.scopeId,
        rangeOperationId: input.rangeOperationId,
        expectedRevision: 0,
        from: "prepared",
        to: "order-requested",
        updatedAtMs: 21,
      },
      database,
    );
    expect(requested.capability).toBeNull();
    const capability = {
      artifactId: "11111111-1111-4111-8111-111111111111",
      bindingDigest: "22".repeat(32),
      artifactDigest: "33".repeat(32),
      orderId: "44444444-4444-4444-8444-444444444444",
    };
    const submitted = await bindCtfRangePreparationAdmission(
      {
        scopeId: input.scopeId,
        rangeOperationId: input.rangeOperationId,
        expectedRevision: 1,
        capability,
        updatedAtMs: 22,
      },
      database,
    );
    expect(submitted.lifecycleState).toBe("order-submitted");
    expect(submitted.revision).toBe(2);
    expect(submitted.capability).toEqual(capability);

    const rejectedInput = identity("range-rejected", "client-rejected", 30);
    await insertCtfRangePreparation(rejectedInput, database);
    for (const [from, to, expectedRevision] of [
      ["prepared", "order-requested", 0],
      ["order-requested", "order-request-rejected", 1],
      ["order-request-rejected", "terminal", 2],
    ] as const) {
      const next = await transitionCtfRangePreparation(
        {
          scopeId: rejectedInput.scopeId,
          rangeOperationId: rejectedInput.rangeOperationId,
          expectedRevision,
          from,
          to,
          updatedAtMs: 31 + expectedRevision,
        },
        database,
      );
      expect(next.lifecycleState).toBe(to);
      expect(next.capability).toBeNull();
    }
  });

  it("ends a release 4 record through its remaining transitions", async () => {
    const database = createDatabase();
    const capability = {
      artifactId: "11111111-1111-4111-8111-111111111111",
      bindingDigest: "22".repeat(32),
      artifactDigest: "33".repeat(32),
      orderId: "44444444-4444-4444-8444-444444444444",
    };
    // Only the release 4 writer produced these states. Recovery finds the
    // order of a capability-bound record, or it refunds the record.
    for (const [lifecycleState, bound, to] of [
      ["capability-bound", capability, "order-submitted"],
      ["capability-bound", capability, "terminal"],
      ["capability-requested", null, "terminal"],
    ] as const) {
      const input = identity(`range-${lifecycleState}-${to}`, `client-${lifecycleState}-${to}`, 20);
      const inserted = await insertCtfRangePreparation(input, database);
      await database.ctfRangePreparations.put({
        ...inserted,
        lifecycleState,
        revision: 2,
        capability: bound,
      });
      const next = await transitionCtfRangePreparation(
        {
          scopeId: input.scopeId,
          rangeOperationId: input.rangeOperationId,
          expectedRevision: 2,
          from: lifecycleState,
          to,
          updatedAtMs: 23,
        },
        database,
      );
      expect(next.lifecycleState).toBe(to);
      expect(next.revision).toBe(3);
    }
  });

  it("finds a submitted order without being hidden by other states or scopes", async () => {
    const database = createDatabase();
    const target = identity("range-target", "client-target", 20);
    const earlier = identity("range-earlier", "client-earlier", 10);
    const otherScope = {
      ...identity("range-other", "client-other", 5),
      scopeId: deriveDurableCustodyScopeId({
        scopeKind: "wallet",
        walletId: deriveDurableCustodyWalletId(new Uint8Array(32).fill(8)),
      }),
    };
    await insertCtfRangePreparation(earlier, database);
    await insertCtfRangePreparation(target, database);
    await insertCtfRangePreparation(otherScope, database);

    await transitionToSubmitted(otherScope, database);
    expect(await hasSubmittedCtfRangeOrder(target.scopeId, database)).toBe(false);

    await transitionToSubmitted(target, database);
    expect(await hasSubmittedCtfRangeOrder(target.scopeId, database)).toBe(true);
  });

  it("pages active records by scope and excludes terminal records", async () => {
    const database = createDatabase();
    const records = [
      identity("range-a", "client-a", 10),
      identity("range-b", "client-b", 11),
      identity("range-c", "client-c", 12),
    ];
    for (const record of records) await insertCtfRangePreparation(record, database);
    await transitionCtfRangePreparation(
      {
        scopeId: records[1]!.scopeId,
        rangeOperationId: records[1]!.rangeOperationId,
        expectedRevision: 0,
        from: "prepared",
        to: "terminal",
        updatedAtMs: 13,
      },
      database,
    );

    const first = await pageActiveCtfRangePreparations(
      { scopeId: records[0]!.scopeId, limit: 1 },
      database,
    );
    expect(first.preparations.map((record) => record.rangeOperationId)).toEqual(["range-a"]);
    expect(first.nextCursor).toEqual({ createdAtMs: 10, rangeOperationId: "range-a" });
    await transitionCtfRangePreparation(
      {
        scopeId: records[0]!.scopeId,
        rangeOperationId: records[0]!.rangeOperationId,
        expectedRevision: 0,
        from: "prepared",
        to: "order-requested",
        updatedAtMs: 100,
      },
      database,
    );

    const second = await pageActiveCtfRangePreparations(
      { scopeId: records[0]!.scopeId, limit: 1, after: first.nextCursor! },
      database,
    );
    expect(second.preparations.map((record) => record.rangeOperationId)).toEqual(["range-c"]);
    expect(second.nextCursor).toBeNull();
    expect(
      await readActiveCtfRangePreparationByClientOrderId(records[0]!.scopeId, "client-b", database),
    ).toBeNull();
  });

  it("links ordered consolidation rounds idempotently and rejects substitution", async () => {
    const database = createDatabase();
    const input = identity("range-consolidated", "client-consolidated", 30);
    await insertCtfRangePreparation(input, database);
    const link = {
      scopeId: input.scopeId,
      rangeOperationId: input.rangeOperationId,
      round: 0,
      operationId: `${input.sourceOperationId}:consolidation:0`,
      reservationId: `ctf-range-consolidation:${input.sourceOperationId}:consolidation:0`,
    };

    await expect(appendCtfRangePreparationConsolidation(link, database)).resolves.toEqual(link);
    await expect(appendCtfRangePreparationConsolidation(link, database)).resolves.toEqual(link);
    await expect(
      appendCtfRangePreparationConsolidation(
        { ...link, operationId: `${input.sourceOperationId}:substituted` },
        database,
      ),
    ).rejects.toThrow(/conflicts with its persisted link/);
    await expect(
      readCtfRangePreparationConsolidations(input.scopeId, input.rangeOperationId, database),
    ).resolves.toEqual([link]);
  });

  it("aborts a composed write when its explicit transaction misses a required table", async () => {
    const database = createDatabase();
    const input = identity("range-current-transaction", "client-current-transaction", 40);
    const link = {
      scopeId: input.scopeId,
      rangeOperationId: input.rangeOperationId,
      round: 0,
      operationId: `${input.sourceOperationId}:consolidation:0`,
      reservationId: `ctf-range-consolidation:${input.sourceOperationId}:consolidation:0`,
    };

    await expect(
      database.transaction("rw", database.ctfRangePreparations, async (transaction) => {
        await insertCtfRangePreparationInTransaction(transaction, input, database);
        await appendCtfRangePreparationConsolidationInTransaction(transaction, link, database);
      }),
    ).rejects.toThrow(/does not cover required tables/);

    expect(await database.ctfRangePreparations.count()).toBe(0);
    expect(await database.ctfRangePreparationConsolidations.count()).toBe(0);
  });
});

function createDatabase(): BitcasterDB {
  const database = new BitcasterDB(`bitcaster-test-${crypto.randomUUID()}`);
  openDatabases.push(database);
  return database;
}

function identity(
  rangeOperationId: string,
  clientOrderId: string,
  createdAtMs: number,
): CtfRangeOrderPreparationIdentity {
  const walletId = deriveDurableCustodyWalletId(new Uint8Array(32).fill(7));
  return {
    scopeId: deriveDurableCustodyScopeId({ scopeKind: "wallet", walletId }),
    rangeOperationId,
    sourceOperationId: `${rangeOperationId}:source`,
    authorizationId: `${rangeOperationId}:authorization`,
    clientOrderId,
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
    createdAtMs,
  };
}

async function transitionToSubmitted(
  input: CtfRangeOrderPreparationIdentity,
  database: BitcasterDB,
): Promise<void> {
  await transitionCtfRangePreparation(
    {
      scopeId: input.scopeId,
      rangeOperationId: input.rangeOperationId,
      expectedRevision: 0,
      from: "prepared",
      to: "order-requested",
      updatedAtMs: input.createdAtMs + 1,
    },
    database,
  );
  await bindCtfRangePreparationAdmission(
    {
      scopeId: input.scopeId,
      rangeOperationId: input.rangeOperationId,
      expectedRevision: 1,
      capability: {
        artifactId: "11111111-1111-4111-8111-111111111111",
        bindingDigest: "22".repeat(32),
        artifactDigest: "33".repeat(32),
        orderId: "44444444-4444-4444-8444-444444444444",
      },
      updatedAtMs: input.createdAtMs + 2,
    },
    database,
  );
}
