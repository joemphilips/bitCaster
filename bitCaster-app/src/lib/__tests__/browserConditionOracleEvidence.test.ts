// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { RedeemWallet } from "@bitcaster/client-sdk/ctfRedeem";
import { deriveDurableCustodyScopeId } from "@bitcaster/client-sdk/durableCustody";
import rawProducerResponse from "../../../../bitcaster-client-sdk/test/fixtures/d4/condition-info.json?raw";
import registered from "../../../../bitcaster-client-sdk/test/fixtures/d4/registered-authority.json";
import {
  readBrowserConditionClaimResult,
  readBrowserMintConditionRecord,
} from "../browserConditionOracleEvidence";

/** The captured mint answer of a YES result. The browser claims msat collateral. */
function fixture() {
  const info = { ...JSON.parse(rawProducerResponse), collateral: "msat" };
  const getCondition = vi.fn().mockImplementation(async () => structuredClone(info));
  const wallet = { mint: { getCtfCondition: getCondition } } as unknown as RedeemWallet;
  const binding = {
    scopeId: deriveDurableCustodyScopeId({ scopeKind: "wallet", walletId: "11".repeat(32) }),
    normalizedMint: registered.normalizedMint,
    conditionId: registered.conditionId,
    unit: "msat",
    canonicalParentCollectionId: null,
  };
  return { info, getCondition, wallet, binding };
}

describe("Browser mint record of a condition", () => {
  it("reads the mint record once, with its oracle signatures, and verifies it for a claim", async () => {
    const entry = fixture();
    const result = await readBrowserConditionClaimResult({ ...entry, outcomeCollection: "NO" });
    expect(result).toMatchObject({
      status: "recorded",
      resolvedOutcome: "YES",
      evidence: { status: "verified", canonicalOracleWitness: expect.any(String) },
    });
    expect(entry.getCondition).toHaveBeenCalledOnce();
    const [conditionId, request, query] = entry.getCondition.mock.calls[0]!;
    expect([conditionId, request, query.include_oracle_sigs]).toEqual([
      registered.conditionId,
      undefined,
      true,
    ]);
    expect(query.signal).toBeInstanceOf(AbortSignal);
  });

  it.each(["pending", "omitted"])(
    "reports no recorded result for a %s mint attestation",
    async (status) => {
      const entry = fixture();
      entry.info.attestation = status === "pending" ? { status: "pending" } : undefined;
      await expect(
        readBrowserConditionClaimResult({ ...entry, outcomeCollection: "YES" }),
      ).resolves.toEqual({ status: "unrecorded" });
    },
  );

  it("does not accept a sat registration as the record of an msat claim", async () => {
    const entry = fixture();
    entry.info.collateral = "sat";
    await expect(
      readBrowserConditionClaimResult({ ...entry, outcomeCollection: "YES" }),
    ).rejects.toThrow();
  });

  it("does not verify a changed result or a foreign oracle signature", async () => {
    const entry = fixture();
    entry.info.attestation.winning_outcome = "NO";
    await expect(
      readBrowserConditionClaimResult({ ...entry, outcomeCollection: "YES" }),
    ).resolves.toEqual({ status: "unprovable" });
    entry.info.attestation.winning_outcome = "YES";
    entry.info.attestation.oracle_sigs[0].oracle_pubkey = "22".repeat(32);
    await expect(
      readBrowserConditionClaimResult({ ...entry, outcomeCollection: "YES" }),
    ).resolves.toMatchObject({
      status: "recorded",
      evidence: { status: "unverified", reason: "invalid" },
    });
  });

  it("refuses a mint without condition reads", async () => {
    await expect(
      readBrowserMintConditionRecord({
        mintUrl: registered.normalizedMint,
        conditionId: registered.conditionId,
        mint: undefined,
      }),
    ).rejects.toThrow(/unavailable/);
  });
});
