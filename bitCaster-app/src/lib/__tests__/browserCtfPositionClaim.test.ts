// @vitest-environment node
import "fake-indexeddb/auto";
import { BrowserWalletCounterDexieStore } from "../../stores/browser-wallet-counter-db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CheckStateEnum,
  MintOperationError,
  deriveKeysetId,
  hashToCurve,
  type MintKeys,
  type OutputData,
} from "@cashu/cashu-ts";
import type { RedeemWallet } from "@bitcaster/client-sdk/ctfRedeem";
import { createBrowserProofBackupAuthorityRow } from "../../stores/browser-proof-backup-authority";
import {
  BrowserDurableCustodyAdapter,
  createBrowserCustodyProofRow,
} from "../../stores/durable-custody-db";
import { BitcasterDB } from "../../stores/proof-db";
import { readCanonicalPortfolioCustody } from "../../stores/portfolio-custody";
import {
  claimBrowserCanonicalCtfPosition,
  type BrowserCanonicalCtfPositionClaimContext,
  type BrowserCanonicalCtfPositionClaimPreparation,
} from "../browserCtfPositionClaim";
import {
  BrowserCtfClaimBoundaryError,
  bindBrowserCanonicalCtfRedeemLeg,
  markBrowserCanonicalCtfRedeemTransportAttempted,
} from "../browserCtfRedeemCoordinator";
import {
  CONDITION,
  MINT,
  MINT_PUBLIC_KEY,
  OUTCOME,
  PAYOUT_KEYSET,
  REGULAR_KEYSET,
  SEED,
  fixture,
  immediateLockManager,
  disposeFixtures,
  signedPayout,
  signOutputs,
  signPayoutOutputs,
} from "./fixtures/browserCtfRedeemFixture";
import { browserD4OracleEvidence } from "../../test/browserD4OracleFixture";

afterEach(async () => {
  await disposeFixtures();
});

function winningWallet(): RedeemWallet {
  return {
    loadMint: async () => undefined,
    checkProofsStates: async (inputs) =>
      inputs.map((input) => ({
        Y: hashToCurve(new TextEncoder().encode(input.secret)).toHex(true),
        state: CheckStateEnum.UNSPENT,
        witness: null,
      })),
    redeemOutcomeProofs: async ({ outputs }) => signOutputs(outputs as OutputData[]),
  };
}

type ClaimFixtureState = Pick<
  Awaited<ReturnType<typeof fixture>>,
  "database" | "adapter" | "owner" | "counterStore"
>;

function payoutWallet(): RedeemWallet {
  return {
    ...winningWallet(),
    redeemOutcomeProofs: async ({ outputs }) => signPayoutOutputs(outputs as OutputData[]),
  };
}

const PAYOUT_AUTHORITY = {
  prepareNewLegAuthority: async () => ({
    regularKeyset: PAYOUT_KEYSET,
    oracleWitness: '{"oracle_sig":"test"}',
  }),
  restoreOutputs: async (_mintUrl: string, outputs: { regular?: unknown }) => ({
    regular: signPayoutOutputs(outputs.regular as OutputData[]),
  }),
} as unknown as Parameters<typeof context>[2];

async function shownPositionAmount(entry: Awaited<ReturnType<typeof fixture>>): Promise<number> {
  const rows = await readCanonicalPortfolioCustody(entry.scope.scopeId, entry.database);
  return (rows ?? [])
    .filter(({ conditionId }) => conditionId === CONDITION)
    .reduce((sum, { amount }) => sum + Number(amount), 0);
}

async function regularAmount(entry: Awaited<ReturnType<typeof fixture>>): Promise<number> {
  const rows = await entry.database.custodyProofs.toArray();
  return rows
    .filter((row) => row.assetKind === "regular" && row.selectability === "selectable")
    .reduce((sum, row) => sum + row.amount, 0);
}

type NewLegAuthority = BrowserCanonicalCtfPositionClaimPreparation;

function context(
  entry: ClaimFixtureState,
  wallet: RedeemWallet = winningWallet(),
  options: {
    readonly prepareNewLegAuthority?: () => Promise<NewLegAuthority>;
    readonly restoreOutputs?: BrowserCanonicalCtfPositionClaimContext["restoreOutputs"];
  } = {},
): BrowserCanonicalCtfPositionClaimContext {
  return {
    seed: SEED,
    mintUrl: MINT,
    prepareNewLegAuthority:
      options.prepareNewLegAuthority ??
      (async () => ({ regularKeyset: REGULAR_KEYSET, oracleWitness: '{"oracle_sig":"test"}' })),
    counterStore: entry.counterStore,
    database: entry.database,
    adapter: entry.adapter,
    owner: entry.owner,
    wallet,
    restoreOutputs:
      options.restoreOutputs ??
      (async (_mintUrl, outputs) => ({
        regular: signOutputs(outputs.regular as unknown as OutputData[]),
      })),
    observedAtMs: 5,
    lockManager: immediateLockManager,
  };
}

describe("browser canonical CTF position claim", () => {
  it("recovers a persisted request while fresh attestation preparation is unavailable", async () => {
    const entry = await fixture();
    const record = await entry.bind();
    const prepareNewLegAuthority = vi.fn(async () => {
      throw new Error("fresh engine attestation is unavailable");
    });

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, winningWallet(), { prepareNewLegAuthority }),
    });

    expect(result).toMatchObject({
      kind: "completed",
      committedPayoutAmount: 1,
      oracleEvidence: { status: "unverified" },
    });
    expect(prepareNewLegAuthority).not.toHaveBeenCalled();
    expect(
      (await entry.adapter.readOperation(entry.scope, record.operation.operationId))?.operation
        .result.state,
    ).toBe("applied");
  });

  it("restores with the operation's persisted keyset after the current keyset rotates", async () => {
    const entry = await fixture();
    const record = await entry.bind();
    const payout = await signedPayout(entry.adapter, entry.scope, record.operation.operationId);
    await markBrowserCanonicalCtfRedeemTransportAttempted({
      seed: SEED,
      operationId: record.operation.operationId,
      adapter: entry.adapter,
      owner: { ...entry.owner, observedAtMs: 4 },
    });
    const rotatedKeyset: MintKeys = {
      ...REGULAR_KEYSET,
      id: deriveKeysetId(REGULAR_KEYSET.keys, {
        unit: "msat",
        input_fee_ppk: 1,
        versionByte: 1,
      }),
      input_fee_ppk: 1,
    };
    const prepareNewLegAuthority = vi.fn(async () => ({
      regularKeyset: rotatedKeyset,
      oracleWitness: '{"oracle_sig":"rotated"}',
    }));
    let restoreKeysetId: string | undefined;
    const wallet: RedeemWallet = {
      ...winningWallet(),
      checkProofsStates: async (inputs) =>
        inputs.map((input) => ({
          Y: hashToCurve(new TextEncoder().encode(input.secret)).toHex(true),
          state: CheckStateEnum.SPENT,
          witness: null,
        })),
    };

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, wallet, {
        prepareNewLegAuthority,
        restoreOutputs: async (_mintUrl, outputs, keyset) => {
          expect(outputs.regular).toHaveLength(1);
          restoreKeysetId = keyset.id;
          return { regular: payout };
        },
      }),
    });

    expect(result).toMatchObject({ kind: "completed", committedPayoutAmount: 1 });
    expect(restoreKeysetId).toBe(REGULAR_KEYSET.id);
    expect(restoreKeysetId).not.toBe(rotatedKeyset.id);
    expect(prepareNewLegAuthority).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps a page worth its fee and pays the other pages (exact %s)",
    async (exact) => {
      const entry = await fixture({ amounts: [1, 1, 2] });
      const result = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: context(entry),
        targets: exact
          ? entry.proofs.map(({ proofId, revision, proofFingerprint }) => ({
              proofId,
              revision,
              proofFingerprint,
            }))
          : undefined,
      });
      expect(result).toMatchObject({
        kind: "completed",
        committedPayoutAmount: 2,
        committedLegs: 2,
        losingLegs: 0,
      });
      expect(
        (await entry.database.custodyProofs.toArray()).find(
          (row) => row.proofId === entry.proofs[1]!.proofId,
        )?.selectability,
      ).toBe("selectable");
    },
  );

  it("prepares once when several new legs need binding", async () => {
    const entry = await fixture({ amounts: [1, 2] });
    const oracle = browserD4OracleEvidence(entry.scope.scopeId, MINT, "Alpha");
    const prepareNewLegAuthority = vi.fn(async () => ({
      regularKeyset: REGULAR_KEYSET,
      oracleWitness: oracle.canonicalOracleWitness,
      oracleResolutionContext: oracle.context,
    }));
    let redeemCalls = 0;
    const wallet: RedeemWallet = {
      ...winningWallet(),
      redeemOutcomeProofs: async ({ inputs, outputs }) => {
        redeemCalls += 1;
        expect(inputs[0]?.witness).toBe(oracle.canonicalOracleWitness);
        return signOutputs(outputs as OutputData[]);
      },
    };

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, wallet, { prepareNewLegAuthority }),
    });

    // The legs pay 1 msat at 0 ppk, then 2 msat less the second keyset's 1 msat minimum fee.
    expect(result).toMatchObject({ kind: "completed", committedPayoutAmount: 2, committedLegs: 2 });
    expect(prepareNewLegAuthority).toHaveBeenCalledOnce();
    expect(redeemCalls).toBe(2);
  });

  it("refuses a persisted operation with missing exact authority before new-leg preparation", async () => {
    const entry = await fixture();
    const record = await entry.bind();
    const snapshot = await entry.adapter.readOperationSnapshot(
      entry.scope,
      record.operation.operationId,
    );
    if (snapshot === null) throw new Error("CTF claim test operation is missing");
    const artifactId = snapshot.record.operation.privateMaterial.exactPrivateMaterial.artifactId;
    await entry.database.custodyArtifacts.delete([
      entry.scope.scopeId,
      record.operation.operationId,
      artifactId,
    ]);
    const prepareNewLegAuthority = vi.fn(async () => ({
      regularKeyset: REGULAR_KEYSET,
      oracleWitness: '{"oracle_sig":"unused"}',
    }));

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, winningWallet(), { prepareNewLegAuthority }),
    });

    expect(result).toMatchObject({
      kind: "error",
      error: {
        code: "claim-failed",
        category: "keyset-authority",
        message: "The selected keyset could not be verified.",
        attemptRef: expect.any(String),
        operationRef: record.operation.operationId,
      },
    });
    expect(prepareNewLegAuthority).not.toHaveBeenCalled();
    expect(
      (await entry.adapter.readProof(entry.scope.scopeId, entry.proof.proofId))?.selectability,
    ).toBe("locked");
  });

  it("keeps a recovered payout and saves no next leg while the mint has no result", async () => {
    const entry = await fixture({ amounts: [1, 2] });
    const recovered = await entry.bindLeg(entry.legs[0]!);
    const prepareNewLegAuthority = vi.fn(async () => {
      throw new BrowserCtfClaimBoundaryError("result-unrecorded");
    });

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, winningWallet(), { prepareNewLegAuthority }),
    });

    expect(result).toMatchObject({
      kind: "error",
      committedPayoutAmount: 1,
      committedLegs: 1,
      error: {
        code: "claim-failed",
        category: "result-unrecorded",
        message: "The mint has not recorded the result yet. Try again in a few minutes.",
        attemptRef: expect.any(String),
      },
    });
    if (result.kind !== "error") throw new Error("Claim should report a safe error.");
    expect(result.error).not.toHaveProperty("operationRef");
    expect(prepareNewLegAuthority).toHaveBeenCalledOnce();
    expect(
      (await entry.adapter.readOperation(entry.scope, recovered.operation.operationId))?.operation
        .result.state,
    ).toBe("applied");
    expect(await entry.database.proofs.count()).toBe(1);
    expect(await entry.database.custodyOperations.count()).toBe(1);
    expect(
      (await entry.adapter.readProof(entry.scope.scopeId, entry.proofs[1]!.proofId))?.selectability,
    ).toBe("selectable");
  });

  it("recovers a saved release 6 request with its oracle witness and sends the exact witness", async () => {
    const entry = await fixture();
    // Release 6 saved the verified canonical witness with each new claim request.
    const evidence = browserD4OracleEvidence(entry.scope.scopeId, MINT, OUTCOME);
    const saved = await bindBrowserCanonicalCtfRedeemLeg({
      seed: SEED,
      mintUrl: MINT,
      conditionId: CONDITION,
      outcomeCollection: OUTCOME,
      oracleWitness: evidence.canonicalOracleWitness,
      oracleResolutionContext: evidence.context,
      leg: entry.legs[0]!,
      regularKeyset: REGULAR_KEYSET,
      counterStore: entry.counterStore,
      database: entry.database,
      adapter: entry.adapter,
      owner: entry.owner,
      lockManager: immediateLockManager,
    });
    // The request reached the mint, but its answer was lost.
    await markBrowserCanonicalCtfRedeemTransportAttempted({
      seed: SEED,
      operationId: saved.operation.operationId,
      adapter: entry.adapter,
      owner: { ...entry.owner, observedAtMs: 4 },
    });
    const witnesses: unknown[] = [];
    const wallet: RedeemWallet = {
      ...winningWallet(),
      redeemOutcomeProofs: async ({ inputs, outputs }) => {
        witnesses.push(...inputs.map(({ witness }) => witness));
        return signOutputs(outputs as OutputData[]);
      },
    };
    const prepareNewLegAuthority = vi.fn(async () => {
      throw new BrowserCtfClaimBoundaryError("result-unrecorded");
    });

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, wallet, { prepareNewLegAuthority }),
    });

    expect(result).toMatchObject({
      kind: "completed",
      committedPayoutAmount: 1,
      committedLegs: 1,
      oracleEvidence: { status: "verified" },
    });
    // The recovery resends the saved request. The mint ignores the witness.
    expect(witnesses).toEqual([evidence.canonicalOracleWitness]);
    expect(prepareNewLegAuthority).not.toHaveBeenCalled();
    expect(
      (await entry.adapter.readOperation(entry.scope, saved.operation.operationId))?.operation
        .result.state,
    ).toBe("applied");
  });

  it("uses canonical custody rows even when the legacy cache is stale", async () => {
    const entry = await fixture();
    await entry.database.proofs.put({ secret: "stale-cache" } as never);

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry),
    });

    expect(result).toMatchObject({ kind: "completed", committedPayoutAmount: 1 });
    expect(await entry.database.proofs.toArray()).toContainEqual(
      expect.objectContaining({ secret: "stale-cache" }),
    );
    expect(await entry.database.proofs.count()).toBe(2);
  });

  it.each([65, 160, 256, 600])(
    "claims a position of %i proofs of one keyset completely in one claim",
    async (count) => {
      const entry = await fixture({ amounts: Array(count).fill(1), oneKeyset: true });
      const requests: number[] = [];
      const payouts: number[] = [];
      const shown: number[] = [];
      const wallet: RedeemWallet = {
        ...payoutWallet(),
        redeemOutcomeProofs: async ({ inputs, outputs }) => {
          requests.push(inputs.length);
          return signPayoutOutputs(outputs as OutputData[]);
        },
      };
      const result = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: {
          ...context(entry, wallet, PAYOUT_AUTHORITY),
          onCommittedLeg: async ({ payoutAmount }) => {
            payouts.push(payoutAmount);
            shown.push(await shownPositionAmount(entry));
          },
        },
      });
      expect(result).toMatchObject({
        kind: "completed",
        committedPayoutAmount: count,
        pendingLegs: 0,
      });
      expect(Math.max(...requests)).toBeLessThanOrEqual(64);
      expect(requests.reduce((sum, inputs) => sum + inputs, 0)).toBe(count);
      // After each page the portfolio shows the rest, and the payout so far is exact.
      payouts.forEach((_, index) => {
        const paid = payouts.slice(0, index + 1).reduce((sum, amount) => sum + amount, 0);
        expect(shown[index]).toBe(count - paid);
      });
      expect(await shownPositionAmount(entry)).toBe(0);
      expect(await regularAmount(entry)).toBe(count);
    },
    60_000,
  );

  it.each([160, 256])(
    "keeps the rest of %i proofs claimable after a crash between two pages",
    async (count) => {
      const entry = await fixture({ amounts: Array(count).fill(1), oneKeyset: true });
      let calls = 0;
      const crashing: RedeemWallet = {
        ...payoutWallet(),
        redeemOutcomeProofs: async ({ outputs }) => {
          calls += 1;
          if (calls === 2) throw new Error("request timed out");
          return signPayoutOutputs(outputs as OutputData[]);
        },
      };
      let stopAfterPage = false;
      const first = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        stopOnCommittedPayout: true,
        context: {
          ...context(entry, crashing, PAYOUT_AUTHORITY),
          onCommittedLeg: () => {
            stopAfterPage = true;
          },
        },
      });
      expect(stopAfterPage).toBe(true);
      expect(first).toMatchObject({ kind: "stopped", committedPayoutAmount: 64 });
      expect(await shownPositionAmount(entry)).toBe(count - 64);
      expect(await regularAmount(entry)).toBe(64);

      const interrupted = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: context(entry, crashing, PAYOUT_AUTHORITY),
      });
      expect(interrupted.kind).toBe("pending");
      // The page without an answer stays in the position until its recovery.
      expect(await shownPositionAmount(entry)).toBe(64);
      expect(await regularAmount(entry)).toBe(count - 64);

      const resumed = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: context(entry, payoutWallet(), PAYOUT_AUTHORITY),
      });
      expect(resumed).toMatchObject({ kind: "completed", committedPayoutAmount: 64 });
      expect(await shownPositionAmount(entry)).toBe(0);
      expect(await regularAmount(entry)).toBe(count);
    },
    60_000,
  );

  it("claims exact targets of one keyset on several pages, and refuses a changed one first", async () => {
    const entry = await fixture({ amounts: Array(100).fill(1), oneKeyset: true });
    const targets = entry.proofs.map(({ proofId, revision, proofFingerprint }) => ({
      proofId,
      revision,
      proofFingerprint,
    }));
    const last = [...targets].sort((a, b) => (a.proofId < b.proofId ? -1 : 1)).at(-1)!;
    let requests = 0;
    const wallet: RedeemWallet = {
      ...payoutWallet(),
      redeemOutcomeProofs: async ({ outputs }) => {
        requests += 1;
        return signPayoutOutputs(outputs as OutputData[]);
      },
    };
    const claim = (exact: typeof targets) =>
      claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        targets: exact,
        context: context(entry, wallet, PAYOUT_AUTHORITY),
      });
    const changed = targets.map((target) =>
      target === last ? { ...target, revision: target.revision + 1 } : target,
    );
    expect(await claim(changed)).toMatchObject({
      kind: "error",
      error: { category: "profile-ownership" },
    });
    expect(requests).toBe(0);
    expect(await claim(targets)).toMatchObject({ kind: "completed", committedPayoutAmount: 100 });
    expect(requests).toBe(2);
  });

  it("claims only captured exact targets and ignores a newly arriving canonical proof", async () => {
    const entry = await fixture();
    const target = {
      proofId: entry.proof.proofId,
      revision: entry.proof.revision,
      proofFingerprint: entry.proof.proofFingerprint,
    } as const;
    const arriving = createBrowserCustodyProofRow({
      scopeId: entry.scope.scopeId,
      normalizedMint: MINT,
      unit: "msat",
      proof: {
        id: entry.proof.keysetId,
        amount: 2 as never,
        secret: "arriving-after-confirmation",
        C: MINT_PUBLIC_KEY,
      },
      asset: { kind: "conditional", conditionId: CONDITION, outcomeCollection: OUTCOME },
      receivedAtMs: 2,
    });
    await entry.database.custodyProofs.put(arriving);
    await entry.database.custodyProofBackupAuthorities.put(
      createBrowserProofBackupAuthorityRow(arriving, 2, null, "ctf-receive"),
    );

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      targets: [target],
      context: context(entry),
    });

    expect(result).toMatchObject({ kind: "completed", committedPayoutAmount: 1 });
    expect(
      (await entry.adapter.readProof(entry.scope.scopeId, arriving.proofId))?.selectability,
    ).toBe("selectable");
  });

  it.each(["timeout", "unverified refusal"])(
    "commits one leg and recovers a second leg after %s and reload",
    async (failure) => {
      const entry = await fixture({ amounts: [1, 2] });
      let redeemCalls = 0;
      const wallet: RedeemWallet = {
        ...winningWallet(),
        redeemOutcomeProofs: async ({ outputs }) => {
          redeemCalls += 1;
          if (redeemCalls === 2) {
            if (failure === "unverified refusal")
              throw new MintOperationError(13015, "not redeemable");
            throw new Error("request timed out");
          }
          return signOutputs(outputs as OutputData[]);
        },
      };

      const first = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: context(entry, wallet),
      });
      expect(first).toMatchObject({ kind: "pending", committedLegs: 1, pendingLegs: 1 });
      const pendingProjection = await readCanonicalPortfolioCustody(
        entry.scope.scopeId,
        entry.database,
      );
      expect(pendingProjection).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            proofId: entry.proofs[1]!.proofId,
            claimRecoveryPending: true,
          }),
        ]),
      );

      const databaseName = entry.database.name;
      await entry.adapter.releaseScope(entry.scope, { ...entry.owner, observedAtMs: 6 });
      entry.database.close();
      const reloadedDatabase = new BitcasterDB(databaseName);
      const reloadedAdapter = new BrowserDurableCustodyAdapter(reloadedDatabase);
      const reloadedProjection = await readCanonicalPortfolioCustody(
        entry.scope.scopeId,
        reloadedDatabase,
      );
      expect(reloadedProjection).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            proofId: entry.proofs[1]!.proofId,
            claimRecoveryPending: true,
          }),
        ]),
      );
      const reloadedOwner = await reloadedAdapter.claimScope(entry.scope, {
        incarnationId: "ctf-redeem-reload",
        observedAtMs: 7,
        leaseExpiresAtMs: 100_000,
      });
      const counterStore = new BrowserWalletCounterDexieStore({
        database: reloadedDatabase,
        scopeId: entry.scope.scopeId,
      });
      const resumed = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: context({
          database: reloadedDatabase,
          adapter: reloadedAdapter,
          owner: reloadedOwner,
          counterStore,
        }),
      });
      expect(resumed).toMatchObject({ kind: "completed", committedLegs: 1, pendingLegs: 0 });
      expect(await reloadedDatabase.proofs.count()).toBe(2);
      expect(
        (await readCanonicalPortfolioCustody(entry.scope.scopeId, reloadedDatabase))?.every(
          ({ claimRecoveryPending }) => !claimRecoveryPending,
        ),
      ).toBe(true);
    },
  );

  it("does not credit an already-completed payout a second time", async () => {
    const entry = await fixture();
    const input = {
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry),
    } as const;

    const first = await claimBrowserCanonicalCtfPosition(input);
    const second = await claimBrowserCanonicalCtfPosition(input);

    expect(first).toMatchObject({ kind: "completed", committedPayoutAmount: 1 });
    expect(second).toMatchObject({ kind: "completed", committedPayoutAmount: 0, committedLegs: 0 });
    expect(await entry.database.proofs.count()).toBe(1);
  });

  it("stops explicitly after the first committed winning payout", async () => {
    const entry = await fixture({ amounts: [1, 2] });
    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      stopOnCommittedPayout: true,
      context: context(entry),
    });

    expect(result).toMatchObject({ kind: "stopped", reason: "winning-payout", committedLegs: 1 });
    expect(
      (await entry.adapter.readProof(entry.scope.scopeId, entry.proofs[1]!.proofId))?.selectability,
    ).toBe("selectable");
  });

  it.each([
    {
      boundary: "mint refusal",
      category: "mint-refusal",
      message: "The mint refused this claim.",
      makeError: () => new MintOperationError(400, "private mint response material"),
    },
    {
      boundary: "unknown mint result",
      category: "unknown-mint-result",
      message: "The mint result is not confirmed. Recover this claim before retrying.",
      makeError: () => new Error("private transport response material"),
    },
  ] as const)(
    "returns a safe category for a $boundary",
    async ({ category, message, makeError }) => {
      const entry = await fixture();
      const wallet: RedeemWallet = {
        ...winningWallet(),
        redeemOutcomeProofs: async () => {
          throw makeError();
        },
      };

      const result = await claimBrowserCanonicalCtfPosition({
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: context(entry, wallet),
      });

      expect(result).toMatchObject({
        kind: "error",
        error: {
          code: "claim-failed",
          category,
          message,
          attemptRef: expect.any(String),
          operationRef: expect.any(String),
        },
      });
      expect(JSON.stringify(result)).not.toContain("private");
      expect(await entry.database.custodyOperations.count()).toBe(1);
      expect(
        (await entry.adapter.readProof(entry.scope.scopeId, entry.proof.proofId))?.selectability,
      ).toBe("locked");
    },
  );

  it("reports a local commit failure without exposing the storage exception", async () => {
    const entry = await fixture();
    const transact = entry.adapter.transactAtomic.bind(entry.adapter);
    vi.spyOn(entry.adapter, "transactAtomic")
      .mockImplementationOnce(transact)
      .mockRejectedValue(new Error("private local persistence details"));

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry),
    });

    expect(result).toMatchObject({
      kind: "error",
      error: {
        category: "local-commit",
        message:
          "The claim result could not be saved to wallet storage. Recover this claim before retrying.",
        attemptRef: expect.any(String),
        operationRef: expect.any(String),
      },
    });
    expect(JSON.stringify(result)).not.toContain("private local persistence details");
    expect(
      (await entry.adapter.readProof(entry.scope.scopeId, entry.proof.proofId))?.selectability,
    ).toBe("locked");
  });

  it("retains locked proof bodies and reservation after an unverified refusal", async () => {
    const entry = await fixture();
    const losingWallet: RedeemWallet = {
      ...winningWallet(),
      redeemOutcomeProofs: async () => {
        throw new MintOperationError(13015, "Oracle has not attested to this outcome collection");
      },
    };

    const result = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, losingWallet),
    });

    expect(result).toMatchObject({
      kind: "pending",
      losingLegs: 0,
      pendingLegs: 1,
      committedPayoutAmount: 0,
    });
    const retained = await entry.adapter.readProof(entry.scope.scopeId, entry.proof.proofId);
    expect(retained?.selectability).toBe("locked");
    expect(retained?.proofBody).toBeInstanceOf(Uint8Array);
    expect(await entry.database.custodyReservations.count()).toBe(1);
    entry.database.close();
    await entry.database.open();
    const preparation = vi.fn(async () => {
      throw new Error("recovery must reuse the exact request");
    });
    const reopened = await claimBrowserCanonicalCtfPosition({
      position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
      context: context(entry, losingWallet, { prepareNewLegAuthority: preparation }),
    });
    expect(reopened).toMatchObject({
      kind: "pending",
      losingLegs: 0,
      oracleEvidence: { status: "unverified" },
    });
    expect(preparation).not.toHaveBeenCalled();
    expect(await entry.database.custodyReservations.count()).toBe(1);
  });

  it.each(["Alpha", "Beta"])(
    "classifies a refusal only when verified %s excludes the held Alpha collection",
    async (outcome) => {
      const entry = await fixture();
      const oracle = browserD4OracleEvidence(entry.scope.scopeId, MINT, outcome);
      const wallet: RedeemWallet = {
        ...winningWallet(),
        redeemOutcomeProofs: async () => {
          throw new MintOperationError(13015, "Mint refused");
        },
      };
      const input = {
        position: { conditionId: CONDITION, outcomeCollection: OUTCOME },
        context: context(entry, wallet, {
          prepareNewLegAuthority: async () => ({
            regularKeyset: REGULAR_KEYSET,
            oracleWitness: oracle.canonicalOracleWitness,
            oracleResolutionContext: oracle.context,
            oracleEvidence: { status: "verified" },
          }),
        }),
      };
      const result = await claimBrowserCanonicalCtfPosition(input);
      const isLosing = outcome === "Beta";
      expect(result.kind).toBe(isLosing ? "completed" : "pending");
      expect(result.losingLegs).toBe(isLosing ? 1 : 0);
      expect(await entry.database.custodyReservations.count()).toBe(isLosing ? 0 : 1);
      expect(
        (await entry.adapter.readProof(entry.scope.scopeId, entry.proof.proofId))?.selectability,
      ).toBe(isLosing ? "verified-losing" : "locked");
      entry.database.close();
      await entry.database.open();
      const reopened = await claimBrowserCanonicalCtfPosition(input);
      expect(reopened.kind).toBe(isLosing ? "completed" : "pending");
      expect(reopened.losingLegs).toBe(0);
      expect(await entry.database.custodyReservations.count()).toBe(isLosing ? 0 : 1);
    },
  );
});
vi.mock("../browserCtfRangeOrderOutputCheck", () => ({
  browserSeedCounterRestoreClient: () => ({ restore: async () => ({ outputs: [] }) }),
}));
