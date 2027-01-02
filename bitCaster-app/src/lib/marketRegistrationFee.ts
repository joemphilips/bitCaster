import { reclaimBrowserBearerWithdrawal } from "./browserBearerWithdrawal";
import { sumProofs } from "@bitcaster/client-sdk/proofSelection";
import {
  registrationFeeForPolicy,
  requiredMarketCreationOutcomeCollections,
  MAX_CONDITION_REGISTRATION_FEE_SUBUNITS,
} from "@bitcaster/client-sdk/ctfRegistration";
import {
  createEncryptedWalletBackupV2AssetIdentity,
  type EncryptedWalletBackupV2AssetIdentity,
} from "@bitcaster/client-sdk";
import { hydrateDurableWalletProof } from "@bitcaster/client-sdk/durableWalletOperation";
import type { DurableWalletProofDerivationLocator } from "@bitcaster/client-sdk/durableWalletProofDerivationLocator";
import type { DurableOutgoingCashuTransfer } from "@bitcaster/client-sdk/durableOutgoingCashuTransfer";
import {
  CTF_COLLATERAL_UNIT,
  defaultCollateralUnit,
  formatMarketSubunits,
  parseCashuProofUnit,
  type CashuProofUnit,
  type CtfCollateralUnit,
} from "@bitcaster/client-sdk/marketUnits";
import {
  classifyBrowserDurableOutgoingBearerTransfer,
  executeBrowserDurableOutgoingCashuTransfer,
  readBrowserDurableOutgoingCashuTransfer,
} from "@/lib/browserDurableOutgoingCashuTransfer";
import {
  prepareBrowserDeterministicOutgoingCashuSend,
  restoreBrowserDeterministicOutgoingCashuOutputs,
} from "@/lib/browserDeterministicOutgoingCashu";
import { classifyBrowserFundedPlan } from "@/lib/browserFundedPlan";
import { captureBrowserMintPersistenceContext, getWalletForUnit } from "@/lib/cashu";
import { MintError, registerCondition } from "@/lib/markets";
import { getBoundedCanonicalRegularProofs, type StoredProof } from "@/stores/proof-db";
import i18n from "@/i18n";

export { MAX_CONDITION_REGISTRATION_FEE_SUBUNITS } from "@bitcaster/client-sdk/ctfRegistration";
const REGISTRATION_FEE_TOKEN_BYTES_LIMIT = 61_440;
const REGISTRATION_FEE_TOKEN_PROOF_LIMIT = 512;

export interface ConditionRegistrationRequest {
  tags: string[][];
  announcementHex: string;
  collateral: string;
  outcomeCollections?: readonly string[];
}

export interface ConditionRegistrationResult {
  condition_id: string;
  keysets: Record<string, string>;
}

export { registrationFeeForPolicy, requiredMarketCreationOutcomeCollections };

/** Return the active profile's bounded canonical V2 regular balance for this asset. */
export async function getAvailableRegularBalanceSubunits(
  mintUrl: string,
  baseAsset?: string | null,
): Promise<number> {
  const context = captureBrowserMintPersistenceContext();
  const unit = requireCashuProofUnit(defaultCollateralUnit(baseAsset));
  const proofs = await readRegistrationFeeCandidates({
    mintUrl,
    unit,
    scopeId: context.scopeId,
  });
  context.requireCapturedProfile();
  return sumProofs(proofs);
}

/**
 * Pay one condition registration fee through the shared durable outgoing transfer.
 * The exact send token is persisted before the condition endpoint sees it.
 */
export async function registerConditionWithFee(input: {
  mintUrl: string;
  request: ConditionRegistrationRequest;
  requiredFeeSubunits: number;
}): Promise<ConditionRegistrationResult> {
  return deliverPreparedConditionRegistrationFee(
    await prepareConditionRegistrationFee(input),
    input,
  );
}

type RegistrationFeeContext = ReturnType<typeof captureBrowserMintPersistenceContext>;
export type PreparedConditionRegistrationFee =
  | { readonly kind: "fee-free" }
  | {
      readonly kind: "already-spent";
      readonly transfer: DurableOutgoingCashuTransfer;
      readonly context: RegistrationFeeContext;
    }
  | {
      readonly kind: "prepared";
      readonly transfer: DurableOutgoingCashuTransfer;
      readonly context: RegistrationFeeContext;
      readonly wallet: Awaited<ReturnType<typeof getWalletForUnit>>;
    };

/** Keep the existing exact-token owner separate from its registration delivery. */
export async function prepareConditionRegistrationFee(input: {
  mintUrl: string;
  request: ConditionRegistrationRequest;
  requiredFeeSubunits: number;
  operationRef?: string | null;
}): Promise<PreparedConditionRegistrationFee> {
  if (input.requiredFeeSubunits <= 0) {
    return { kind: "fee-free" };
  }
  if (
    !Number.isSafeInteger(input.requiredFeeSubunits) ||
    input.requiredFeeSubunits > MAX_CONDITION_REGISTRATION_FEE_SUBUNITS
  ) {
    throw new Error(
      i18n.t("marketCreation.registrationFeeInvalid", {
        minimum: formatMarketSubunits(1, "sat"),
        maximum: formatMarketSubunits(MAX_CONDITION_REGISTRATION_FEE_SUBUNITS, "sat"),
      }),
    );
  }

  const feeUnit = registrationFeeProofUnit(input.request);
  const operationRef = await deriveConditionRegistrationFeeOperationRef(
    input.request,
    input.requiredFeeSubunits,
  );
  if (input.operationRef !== undefined && input.operationRef !== operationRef)
    throw new Error("Condition registration fee operation conflicts with the retained creation.");
  const context = captureBrowserMintPersistenceContext();
  const { transferId, transfer: terminal } = await currentRegistrationFeeTransfer(
    operationRef,
    context,
  );
  if (
    terminal?.deliveryState === "bearer-spent" ||
    terminal?.deliveryState === "reclaim-prepared" ||
    terminal?.deliveryState === "reclaimed"
  ) {
    assertTerminalRegistrationFeeTransfer({
      transfer: terminal,
      transferId: operationRef,
      mintUrl: input.mintUrl,
      unit: feeUnit,
      amount: input.requiredFeeSubunits,
    });
    context.requireCapturedProfile();
    if (terminal.deliveryState !== "bearer-spent") return finishFeeReturn(terminal);
    return { kind: "already-spent", transfer: terminal, context };
  }
  const wallet = await getWalletForUnit(input.mintUrl, feeUnit);
  context.requireCapturedProfile();
  const keepLocators: Array<DurableWalletProofDerivationLocator | null> = [];
  const asset = ordinaryRegistrationFeeAsset(input.mintUrl, feeUnit);
  const transfer = await executeBrowserDurableOutgoingCashuTransfer({
    reuseTransferId: true,
    transfer: {
      transferId,
      mintUrl: input.mintUrl,
      unit: feeUnit,
      requestedAmount: String(input.requiredFeeSubunits),
      deliveryIntent: {
        policy: "bearer-spend-classification",
        tokenBytesLimit: REGISTRATION_FEE_TOKEN_BYTES_LIMIT,
        tokenProofLimit: REGISTRATION_FEE_TOKEN_PROOF_LIMIT,
      },
    },
    preflightFundedAsset: () =>
      preflightRegistrationFeeAsset({
        context,
        asset,
        mintUrl: input.mintUrl,
        requiredAmount: input.requiredFeeSubunits,
        unit: feeUnit,
      }),
    prepareWalletSendOperation: async () => {
      context.requireCapturedProfile();
      const proofs = await readRegistrationFeeCandidates({
        mintUrl: input.mintUrl,
        unit: feeUnit,
        scopeId: context.scopeId,
      });
      context.requireCapturedProfile();
      if (sumProofs(proofs) < input.requiredFeeSubunits) {
        throw insufficientRegistrationFeeError(input.requiredFeeSubunits, feeUnit);
      }
      return prepareBrowserDeterministicOutgoingCashuSend({
        operationId: transferId,
        wallet,
        database: context.database,
        requireCapturedProfile: context.requireCapturedProfile,
        proofs,
        amount: input.requiredFeeSubunits,
        mintUrl: input.mintUrl,
        unit: feeUnit,
        seed: context.seed,
        keepProofDerivationLocators: keepLocators,
        diagnosticLabel: "Condition registration fee",
        tooLargeAdvice: "combine-proofs",
      });
    },
    keepProofDerivationLocators: keepLocators,
    wallet,
    restoreExactOutputs: (restore) =>
      restoreBrowserDeterministicOutgoingCashuOutputs({
        wallet,
        restore,
        diagnosticLabel: "Condition registration fee",
      }),
    context,
  });
  context.requireCapturedProfile();
  // ADR-036: the mint refused the fee transfer, and its inputs are free again. A retry pays with
  // the next transfer of this creation.
  if (transfer.deliveryState === "refused") throw new Error(i18n.t("wallet.usedInAnotherBrowser"));
  return { kind: "prepared", transfer, wallet, context };
}

export class RegistrationFeeReturned extends Error {}

async function finishFeeReturn(transfer: DurableOutgoingCashuTransfer): Promise<never> {
  if (transfer.deliveryState === "reclaim-prepared")
    transfer = await reclaimBrowserBearerWithdrawal({ transfer });
  if (transfer.deliveryState === "reclaimed") throw new RegistrationFeeReturned();
  throw new Error("Registration fee return is incomplete.");
}

export async function reclaimConditionRegistrationFee(fee: PreparedConditionRegistrationFee) {
  if (fee.kind !== "prepared") return;
  fee.context.requireCapturedProfile();
  const transfer = await readBrowserDurableOutgoingCashuTransfer({
    transferId: fee.transfer.transferId,
    context: fee.context,
  });
  fee.context.requireCapturedProfile();
  if (
    transfer?.deliveryState !== "delivery-pending" ||
    !transfer.token?.unspentProofs ||
    transfer.token.sha256 !== fee.transfer.token?.sha256
  )
    return;
  return finishFeeReturn(await reclaimBrowserBearerWithdrawal({ transfer, wholeToken: true }));
}

export async function deliverPreparedConditionRegistrationFee(
  prepared: PreparedConditionRegistrationFee,
  input: {
    mintUrl: string;
    request: ConditionRegistrationRequest;
    requiredFeeSubunits: number;
  },
): Promise<ConditionRegistrationResult> {
  switch (prepared.kind) {
    case "fee-free":
      return registerCondition(input.request, { mintUrl: input.mintUrl });
    case "already-spent":
      assertTerminalRegistrationFeeTransfer({
        transfer: prepared.transfer,
        transferId: await deriveConditionRegistrationFeeOperationRef(
          input.request,
          input.requiredFeeSubunits,
        ),
        mintUrl: input.mintUrl,
        unit: registrationFeeProofUnit(input.request),
        amount: input.requiredFeeSubunits,
      });
      prepared.context.requireCapturedProfile();
      return registerCondition(input.request, { mintUrl: input.mintUrl });
    case "prepared":
      assertTerminalRegistrationFeeTransfer({
        transfer: prepared.transfer,
        transferId: await deriveConditionRegistrationFeeOperationRef(
          input.request,
          input.requiredFeeSubunits,
        ),
        mintUrl: input.mintUrl,
        unit: registrationFeeProofUnit(input.request),
        amount: input.requiredFeeSubunits,
      });
      prepared.context.requireCapturedProfile();
      return submitRegistrationFeeToken({
        ...prepared,
        request: input.request,
        mintUrl: input.mintUrl,
      });
  }
}

/** Reconcile only the retained operation. Do not select proofs or prepare a replacement. */
export async function confirmConditionRegistrationFee(input: {
  mintUrl: string;
  request: ConditionRegistrationRequest;
  requiredFeeSubunits: number;
  operationRef: string | null;
}): Promise<void> {
  if (input.requiredFeeSubunits === 0) return;
  const expected = await deriveConditionRegistrationFeeOperationRef(
    input.request,
    input.requiredFeeSubunits,
  );
  if (expected !== input.operationRef)
    throw new Error("Condition registration fee operation conflicts with the retained creation.");
  const context = captureBrowserMintPersistenceContext();
  const { transfer } = await currentRegistrationFeeTransfer(expected, context);
  context.requireCapturedProfile();
  if (transfer === null) return;
  const unit = registrationFeeProofUnit(input.request);
  assertTerminalRegistrationFeeTransfer({
    transfer,
    transferId: expected,
    mintUrl: input.mintUrl,
    unit,
    amount: input.requiredFeeSubunits,
  });
  if (transfer.deliveryState === "bearer-spent") return;
  const wallet = await getWalletForUnit(input.mintUrl, unit);
  context.requireCapturedProfile();
  await classifyRegistrationFeeSpend({ transfer, wallet, context });
}

/** Reject an improbable transfer-id collision before a terminal idempotent retry skips wallet I/O. */
function assertTerminalRegistrationFeeTransfer(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly transferId: string;
  readonly mintUrl: string;
  readonly unit: CashuProofUnit;
  readonly amount: number;
}): void {
  const attempt = input.transfer.transferId.slice(input.transferId.length);
  if (
    !input.transfer.transferId.startsWith(input.transferId) ||
    !(attempt === "" || /^:attempt-[1-9][0-9]*$/.test(attempt)) ||
    input.transfer.mintUrl !== input.mintUrl ||
    input.transfer.unit !== input.unit ||
    input.transfer.requestedAmount !== String(input.amount) ||
    input.transfer.deliveryIntent.policy !== "bearer-spend-classification" ||
    input.transfer.deliveryIntent.tokenBytesLimit !== REGISTRATION_FEE_TOKEN_BYTES_LIMIT ||
    input.transfer.deliveryIntent.tokenProofLimit !== REGISTRATION_FEE_TOKEN_PROOF_LIMIT
  ) {
    throw new Error("Condition registration fee terminal transfer conflicts with the request.");
  }
}

async function submitRegistrationFeeToken(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly request: ConditionRegistrationRequest;
  readonly wallet: Awaited<ReturnType<typeof getWalletForUnit>>;
  readonly context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  readonly mintUrl: string;
}): Promise<ConditionRegistrationResult> {
  if (input.transfer.deliveryIntent.policy !== "bearer-spend-classification") {
    throw new Error("Condition registration fee transfer has the wrong delivery policy.");
  }
  if (input.transfer.deliveryState === "bearer-spent") {
    return registerCondition(input.request, { mintUrl: input.mintUrl });
  }
  if (input.transfer.token === null) {
    throw new Error("Condition registration fee transfer has no stored token.");
  }

  try {
    const response = await registerCondition(
      {
        ...input.request,
        fee: input.transfer.token.proofs.map(hydrateDurableWalletProof),
      },
      { mintUrl: input.mintUrl },
    );
    await classifyRegistrationFeeSpend(input);
    return response;
  } catch (error) {
    if (error instanceof MintError && error.code === 13044) {
      const classified = await classifyRegistrationFeeSpend(input);
      if (classified.deliveryState === "bearer-spent") {
        return registerCondition(input.request, { mintUrl: input.mintUrl });
      }
    }
    throw mapRegistrationFeeMintError(error);
  }
}

/** Classify the persisted exact token. This never selects proofs or mints a replacement token. */
async function classifyRegistrationFeeSpend(input: {
  readonly transfer: DurableOutgoingCashuTransfer;
  readonly wallet: Awaited<ReturnType<typeof getWalletForUnit>>;
  readonly context: ReturnType<typeof captureBrowserMintPersistenceContext>;
}): Promise<DurableOutgoingCashuTransfer> {
  if (input.transfer.token === null) {
    throw new Error("Condition registration fee transfer has no stored token.");
  }
  input.context.requireCapturedProfile();
  const states = await input.wallet.checkProofsStates(
    input.transfer.token.proofs.map(({ id, secret }) => ({ id, secret })),
  );
  input.context.requireCapturedProfile();
  const { transfer } = await classifyBrowserDurableOutgoingBearerTransfer({
    transfer: input.transfer,
    states,
    context: input.context,
  });
  return transfer;
}

function mapRegistrationFeeMintError(error: unknown): unknown {
  if (error instanceof MintError && error.code === 13044) {
    return new MintError(error.code, "Registration fee was missing or insufficient.", error.status);
  }
  return error;
}

function ordinaryRegistrationFeeAsset(
  mintUrl: string,
  unit: CashuProofUnit,
): EncryptedWalletBackupV2AssetIdentity {
  return createEncryptedWalletBackupV2AssetIdentity({
    mintUrl,
    unit,
    asset: { kind: "ordinary" },
  });
}

async function preflightRegistrationFeeAsset(input: {
  readonly context: ReturnType<typeof captureBrowserMintPersistenceContext>;
  readonly asset: EncryptedWalletBackupV2AssetIdentity;
  readonly mintUrl: string;
  readonly requiredAmount: number;
  readonly unit: CashuProofUnit;
}): Promise<void> {
  const recovery = await classifyBrowserFundedPlan({
    asset: input.asset,
    loadPlan: async () =>
      sumProofs(
        await readRegistrationFeeCandidates({
          mintUrl: input.mintUrl,
          unit: input.unit,
          scopeId: input.context.scopeId,
        }),
      ) >= input.requiredAmount
        ? { kind: "ready" as const }
        : { kind: "insufficient" as const },
    isCurrentProfile: () => {
      input.context.requireCapturedProfile();
      return true;
    },
  });
  switch (recovery.kind) {
    case "ready":
      return;
    case "unavailable":
      throw insufficientRegistrationFeeError(input.requiredAmount, input.unit);
    case "persistent-error":
      throw new Error("Condition registration fee asset recovery is unavailable.");
    case "limited":
      throw new Error("Condition registration fee proofs require consolidation.");
    default:
      throw new Error("Condition registration fee recovery outcome is invalid.");
  }
}

async function readRegistrationFeeCandidates(input: {
  readonly mintUrl: string;
  readonly unit: CashuProofUnit;
  readonly scopeId: string;
}): Promise<StoredProof[]> {
  return getBoundedCanonicalRegularProofs(input.mintUrl, {
    unit: input.unit,
    scopeId: input.scopeId,
  });
}

function insufficientRegistrationFeeError(requiredAmount: number, unit: CashuProofUnit): Error {
  return new Error(
    `Not enough regular ${unit} proofs are available for the ${requiredAmount} ${unit} condition registration fee.`,
  );
}

function requireCashuProofUnit(value: string | null | undefined): CashuProofUnit {
  const unit = parseCashuProofUnit(value);
  if (!unit) throw new Error(`Unsupported Cashu proof unit '${value ?? ""}'`);
  return unit;
}

/** The bearer reclaim accepts only msat. A fee token in another unit could not be reclaimed. */
function registrationFeeProofUnit(request: ConditionRegistrationRequest): CtfCollateralUnit {
  const unit = registrationFeeUnit(request);
  if (unit !== CTF_COLLATERAL_UNIT)
    throw new Error(`Condition registration fee unit '${unit}' is not msat.`);
  return unit;
}

export async function deriveConditionRegistrationFeeOperationRef(
  request: ConditionRegistrationRequest,
  requiredFeeSubunits: number,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      request: stableRegistrationRequest(request),
      requiredFeeSubunits,
      feeUnit: registrationFeeUnit(request),
    }),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return `ctf-condition-registration:${bytesToHex(new Uint8Array(digest))}`;
}

/**
 * The first fee transfer of a creation that the mint did not refuse, or the next transfer id.
 * A refused transfer holds no token (ADR-036), so a retry needs a new transfer.
 */
async function currentRegistrationFeeTransfer(
  operationRef: string,
  context: RegistrationFeeContext,
): Promise<{ transferId: string; transfer: DurableOutgoingCashuTransfer | null }> {
  for (let attempt = 0; ; attempt += 1) {
    const transferId = attempt === 0 ? operationRef : `${operationRef}:attempt-${attempt}`;
    const transfer = await readBrowserDurableOutgoingCashuTransfer({ transferId, context });
    if (transfer?.deliveryState !== "refused") return { transferId, transfer };
  }
}

function stableRegistrationRequest(
  request: ConditionRegistrationRequest,
): ConditionRegistrationRequest {
  return {
    tags: request.tags.map((tag) => [...tag]),
    announcementHex: request.announcementHex,
    collateral: request.collateral,
    outcomeCollections: request.outcomeCollections ? [...request.outcomeCollections] : undefined,
  };
}

function registrationFeeUnit(request: ConditionRegistrationRequest): string {
  return request.collateral.trim().toLowerCase();
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
