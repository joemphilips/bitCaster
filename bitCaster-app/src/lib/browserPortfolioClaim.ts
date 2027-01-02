import { getActiveRegularKeyset } from "@bitcaster/client-sdk/ctfRedeem";
import {
  summarizeConditionOracleEvidence,
  type ConditionOracleEvidence,
} from "@bitcaster/client-sdk/conditionOracleEvidence";
import type { ConditionClaimResult } from "@bitcaster/client-sdk/conditionResolution";
import { restoreOutputGroups } from "@bitcaster/client-sdk/ctfSplit";
import { db } from "../stores/proof-db";
import { BrowserDurableCustodyAdapter } from "../stores/durable-custody-db";
import { BrowserWalletCounterDexieStore } from "../stores/browser-wallet-counter-db";
import { getWalletForMnemonicUnit, useWalletStore } from "../stores/wallet";
import { activeBrowserWalletScopeId } from "./browserWalletProfile";
import { browserWalletScope } from "./browserCtfRangeOrderSource";
import {
  claimBrowserCanonicalCtfPosition,
  type BrowserCanonicalCtfPositionClaimContext,
  type BrowserCanonicalCtfPositionClaimTarget,
} from "./browserCtfPositionClaim";
import { ensureWalletKeysetCounterReady, WalletKeysetCounterReadinessError } from "./cashu";
import {
  BrowserCtfClaimBoundaryError,
  browserCtfClaimBoundaryError,
  createBrowserCtfClaimAttemptRef,
  type BrowserCtfClaimFailureCategory,
} from "./browserCtfRedeemCoordinator";
import { toSeed } from "./bip39";
import { normalizeUrl } from "./url";
import { withWalletProfileLock } from "./walletProfileLock";
import { readBrowserConditionClaimResult } from "./browserConditionOracleEvidence";
import { assertNever } from "./enumDiscipline";

export async function claimPortfolioPosition(input: {
  readonly mintUrl: string;
  readonly conditionId: string;
  readonly outcomeCollection: string;
  readonly targets?: readonly BrowserCanonicalCtfPositionClaimTarget[];
  readonly stopOnCommittedPayout?: boolean;
  readonly onCommittedLeg?: BrowserCanonicalCtfPositionClaimContext["onCommittedLeg"];
}) {
  const attemptRef = createBrowserCtfClaimAttemptRef();
  let failureCategory: BrowserCtfClaimFailureCategory = "profile-ownership";
  const completedClaim: {
    value: Awaited<ReturnType<typeof claimBrowserCanonicalCtfPosition>> | null;
  } = { value: null };
  try {
    const mnemonic = useWalletStore.getState().mnemonic;
    if (!mnemonic) throw new BrowserCtfClaimBoundaryError("profile-ownership");
    const seed = toSeed(mnemonic.trim().split(/\s+/));
    const scope = browserWalletScope(seed);
    const database = db;
    const mintUrl = normalizeUrl(input.mintUrl);
    const requireProfile = () => {
      if (activeBrowserWalletScopeId() !== scope.scopeId || db !== database) {
        throw new BrowserCtfClaimBoundaryError("profile-ownership");
      }
    };
    requireProfile();
    return await withWalletProfileLock(scope.scopeId, async () => {
      requireProfile();
      failureCategory = "keyset-authority";
      const wallet = await getWalletForMnemonicUnit(mintUrl, "msat", mnemonic);
      requireProfile();
      const adapter = new BrowserDurableCustodyAdapter(database);
      const observedAtMs = Date.now();
      failureCategory = "profile-ownership";
      const owner = await adapter.claimScope(scope, {
        incarnationId: `browser-portfolio-claim:${attemptRef}`,
        observedAtMs,
        leaseExpiresAtMs: observedAtMs + 10 * 60 * 1_000,
      });
      try {
        failureCategory = "persisted-recovery";
        completedClaim.value = await claimBrowserCanonicalCtfPosition({
          position: { conditionId: input.conditionId, outcomeCollection: input.outcomeCollection },
          targets: input.targets,
          stopOnCommittedPayout: input.stopOnCommittedPayout,
          walletProfileLockHeld: true,
          attemptRef,
          context: {
            seed,
            mintUrl,
            database,
            adapter,
            owner,
            wallet,
            observedAtMs,
            prepareNewLegAuthority: async () => {
              requireProfile();
              // The mint redeems only by its record. Without it, save no operation.
              let resolution: Awaited<ReturnType<typeof readBrowserConditionClaimResult>>;
              try {
                resolution = await readBrowserConditionClaimResult({
                  binding: {
                    scopeId: scope.scopeId,
                    normalizedMint: mintUrl,
                    unit: "msat",
                    conditionId: input.conditionId,
                    canonicalParentCollectionId: null,
                  },
                  outcomeCollection: input.outcomeCollection,
                  wallet,
                });
              } catch {
                // A failed, late or malformed mint read proves nothing about the result.
                throw new BrowserCtfClaimBoundaryError("result-unavailable");
              }
              requireProfile();
              const evidence =
                "numericResult" in resolution ? null : recordedClaimEvidence(resolution);
              const regularKeyset = await getActiveRegularKeyset(wallet, "msat").catch(() => {
                throw new BrowserCtfClaimBoundaryError("keyset-authority");
              });
              requireProfile();
              try {
                await ensureWalletKeysetCounterReady({
                  scopeId: scope.scopeId,
                  mintUrl,
                  unit: "msat",
                  keyset: {
                    id: regularKeyset.id,
                    canonicalMintUrl: mintUrl,
                    unit: "msat",
                    active: true,
                    keys: regularKeyset.keys,
                    inputFeePpk: regularKeyset.input_fee_ppk ?? 0,
                    finalExpiry: regularKeyset.final_expiry ?? null,
                  },
                  profileLockHeld: true,
                  custodyOwner: owner,
                });
              } catch (error) {
                if (error instanceof WalletKeysetCounterReadinessError) {
                  throw new BrowserCtfClaimBoundaryError("counter-readiness");
                }
                throw browserCtfClaimBoundaryError(error, "counter-readiness");
              }
              requireProfile();
              return {
                regularKeyset,
                // A new request sends no witness. The verified context proves a losing leg.
                oracleWitness: "",
                oracleEvidence: evidence
                  ? summarizeConditionOracleEvidence(evidence)
                  : { status: "verified" as const },
                ...("numericResult" in resolution ? resolution : {}),
                ...(evidence?.status === "verified"
                  ? { oracleResolutionContext: evidence.context }
                  : {}),
              };
            },
            counterStore: new BrowserWalletCounterDexieStore({
              database,
              scopeId: scope.scopeId,
              isCurrentProfile: () => activeBrowserWalletScopeId() === scope.scopeId,
            }),
            restoreOutputs: (url, outputs, keyset) => restoreOutputGroups(url, outputs, [keyset]),
            onCommittedLeg: async (leg) => {
              requireProfile();
              await input.onCommittedLeg?.(leg);
            },
          },
        });
        return completedClaim.value;
      } finally {
        try {
          await adapter.releaseScope(scope, { ...owner, observedAtMs: Date.now() });
        } catch {
          throw new BrowserCtfClaimBoundaryError("profile-ownership");
        }
      }
    });
  } catch (error) {
    const priorClaim = completedClaim.value;
    if (priorClaim !== null && priorClaim.kind !== "completed") return priorClaim;
    const failure = browserCtfClaimBoundaryError(error, failureCategory);
    const committed = priorClaim ?? {
      committedPayoutAmount: 0,
      committedLegs: 0,
      losingLegs: 0,
      pendingLegs: 0,
    };
    return {
      kind: "error" as const,
      committedPayoutAmount: committed.committedPayoutAmount,
      committedLegs: committed.committedLegs,
      losingLegs: committed.losingLegs,
      pendingLegs: committed.pendingLegs,
      ...(priorClaim?.oracleEvidence === undefined
        ? {}
        : { oracleEvidence: priorClaim.oracleEvidence }),
      error: {
        code: "claim-failed" as const,
        category: failure.category,
        message: failure.message,
        attemptRef,
        ...(failure.operationRef === undefined ? {} : { operationRef: failure.operationRef }),
      },
    };
  }
}

/** The evidence of a mint record that permits a new claim leg. Each other result refuses. */
function recordedClaimEvidence(result: ConditionClaimResult): ConditionOracleEvidence {
  switch (result.status) {
    case "recorded":
      return result.evidence;
    case "unrecorded":
      throw new BrowserCtfClaimBoundaryError("result-unrecorded");
    case "refused":
    case "unprovable":
      throw new BrowserCtfClaimBoundaryError("mint-refusal");
    default:
      return assertNever(result);
  }
}
