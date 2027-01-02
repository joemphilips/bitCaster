import {
  assertMarketCreationBinding,
  completeDurableMarketCreation,
  deriveDlcConditionId,
  deriveDurableCustodyWalletId,
  prepareMarketCreationRequest,
  readMarketCreationMintRegistration,
  snapshotMarketCreationPreparation,
  snapshotMarketCreationThumbnail,
  type MarketCreationBinding,
  type MarketCreationRecord,
  type MarketCreationPreparation,
  type MarketCreationInput,
  type NormalizedMarketCreationInput,
  type MarketThumbnailBytes,
} from "@bitcaster/client-sdk";
import type { CreationStep } from "@/types/market-creation";
import { assertNewMarketCreationInput } from "@bitcaster/client-sdk/marketCreationLimits";
import { assertOracleBackupLifecycleCapacity } from "@bitcaster/client-sdk/oracleBackupCapacity";
import { captureBrowserMintPersistenceContext } from "./cashu";
import { resolveNsecIdentity } from "./identityOps";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL } from "@/stores/wallet";
import {
  BrowserMarketCreationStore,
  discardBrowserMarketCreation,
  readBrowserMarketCreationPayment,
  type BrowserMarketCreationPayment,
} from "@/stores/market-creation-db";
import { withBrowserOracleMutation, prepareEnumAnnouncement } from "./kormir";
import {
  preflightBrowserOracleCreation,
  preflightLockedBrowserOracleCreation,
} from "./browserOracleBackup";
import { buildEventId } from "./slug";
import { assertNever } from "./enumDiscipline";
import { publishRetainedOracleEvent } from "./oracleRelayTransport";
import { createPreparedMarket, fetchMarketRegistrationForRecovery } from "./markets";
import {
  reclaimConditionRegistrationFee,
  confirmConditionRegistrationFee,
  deliverPreparedConditionRegistrationFee,
  deriveConditionRegistrationFeeOperationRef,
  prepareConditionRegistrationFee,
  type PreparedConditionRegistrationFee,
  type ConditionRegistrationRequest,
} from "./marketRegistrationFee";

export interface BrowserMarketCreationPointer {
  readonly creationId: string;
  readonly binding: MarketCreationBinding;
  readonly failure?: {
    readonly code:
      | "incomplete"
      | "refused"
      | "payment-pending"
      | "thumbnail-presence-mismatch"
      | "announcement-relay-unavailable";
    readonly progress: "prepared" | "mint-confirmed" | "engine-confirmed";
    readonly dismissed: boolean;
    /** The engine's reason for `refused`. */
    readonly reason?: string;
  };
}

/** No saved relay accepted the announcement. The same saved creation can resume. */
export class MarketAnnouncementRelayError extends Error {
  constructor(options?: ErrorOptions) {
    super("No Nostr relay accepted the oracle announcement.", options);
    this.name = "MarketAnnouncementRelayError";
  }
}

export function currentBrowserMarketCreationBinding(): MarketCreationBinding {
  const settings = useSettingsStore.getState();
  const identity =
    settings.nostrSignerMode === "nsec" ? resolveNsecIdentity(settings.nsecSecret) : null;
  if (identity === null) throw new Error("You must register a nostr key to become an oracle");
  const context = captureBrowserMintPersistenceContext();
  context.requireCapturedProfile();
  return {
    creatorId: identity.publicKey,
    walletId: deriveDurableCustodyWalletId(context.seed),
    walletScopeId: context.scopeId,
    mintUrl: context.activeMintUrl,
    engineBaseUrl: window.location.origin,
  };
}

/** Who owns a saved creation, and whether it can be discarded. */
export interface BrowserSavedCreationOwner {
  /**
   * `creator` when another Nostr ID owns it; `other-mint` when the engine does not use its mint;
   * `other` for another wallet, selected mint, or engine.
   */
  readonly mismatch: "creator" | "other-mint" | "other" | null;
  /** No fee payment is open or the engine never lists it, and a discard lets this ID create a market. */
  readonly discardable: boolean;
}

/** Compare a saved creation with the current identity and wallet. It never throws for a mismatch. */
export async function inspectBrowserSavedCreation(
  pointer: BrowserMarketCreationPointer,
): Promise<BrowserSavedCreationOwner> {
  const settings = useSettingsStore.getState();
  const creatorId =
    settings.nostrSignerMode === "nsec"
      ? (resolveNsecIdentity(settings.nsecSecret)?.publicKey ?? null)
      : null;
  const context = savedCreationWalletContext(pointer);
  const payment =
    context === null
      ? null
      : await readBrowserMarketCreationPayment(
          context.database,
          pointer.binding.walletScopeId,
          pointer.creationId,
        );
  context?.requireCapturedProfile();
  // An open fee payment needs a resume with its own mint first.
  const mismatch =
    pointer.binding.creatorId !== creatorId
      ? "creator"
      : payment !== null && payment !== "paid" && pointer.binding.mintUrl !== DEFAULT_MINT_URL
        ? "other-mint"
        : context === null ||
            pointer.binding.mintUrl !== context.activeMintUrl ||
            pointer.binding.engineBaseUrl !== window.location.origin
          ? "other"
          : null;
  const discardable =
    payment !== null && savedCreationDiscardable(mismatch, payment, neverListed(pointer, mismatch));
  return { mismatch, discardable };
}

/** The engine uses another mint, or it refused the market. A new attempt cannot change that. */
function neverListed(
  pointer: BrowserMarketCreationPointer,
  mismatch: BrowserSavedCreationOwner["mismatch"],
): boolean {
  return mismatch === "other-mint" || pointer.failure?.code === "refused";
}

/**
 * This browser keeps the oracle data of one Nostr ID, and a prepared creation
 * leaves that data. Discarding another ID's prepared creation cannot let the
 * current ID create here, so only its owner discards it. A pointer without a
 * record prepared nothing, so any ID can release it.
 */
function savedCreationDiscardable(
  mismatch: BrowserSavedCreationOwner["mismatch"],
  payment: BrowserMarketCreationPayment,
  neverListed: boolean,
): boolean {
  switch (payment) {
    case "absent":
      return true;
    case "paid":
      return false;
    case "registered":
      return neverListed && mismatch !== "creator";
    case "unpaid":
      return mismatch !== "creator";
    default:
      return assertNever(payment);
  }
}

/** Delete an unpaid saved creation of the current wallet. A paid creation stays. */
export async function discardBrowserSavedCreation(
  pointer: BrowserMarketCreationPointer,
): Promise<void> {
  const { discardable, mismatch } = await inspectBrowserSavedCreation(pointer);
  if (!discardable) throw new Error("This saved creation cannot be discarded here.");
  const context = savedCreationWalletContext(pointer);
  if (context === null) throw new Error("The saved creation belongs to another wallet.");
  await discardBrowserMarketCreation(
    context.database,
    pointer.binding.walletScopeId,
    pointer.creationId,
    neverListed(pointer, mismatch),
  );
  context.requireCapturedProfile();
}

/** The current wallet context, when it is the wallet that saved the creation. */
function savedCreationWalletContext(pointer: BrowserMarketCreationPointer) {
  try {
    const context = captureBrowserMintPersistenceContext();
    context.requireCapturedProfile();
    return context.scopeId === pointer.binding.walletScopeId &&
      deriveDurableCustodyWalletId(context.seed) === pointer.binding.walletId
      ? context
      : null;
  } catch {
    return null;
  }
}

export function browserMarketCreationSession(pointer?: BrowserMarketCreationPointer) {
  const binding = currentBrowserMarketCreationBinding();
  if (pointer !== undefined) assertMarketCreationBinding(pointer.binding, binding);
  const context = captureBrowserMintPersistenceContext();
  const requireBinding = () => {
    context.requireCapturedProfile();
    assertMarketCreationBinding(binding, currentBrowserMarketCreationBinding());
  };
  const store = new BrowserMarketCreationStore(context.database, binding, () => {
    requireBinding();
    return binding;
  });
  return { binding, store, requireBinding };
}

/** Reserve the eventual resolution size without allocating signing authority. */
export function assertBrowserMarketCreationCapacity(
  session: ReturnType<typeof browserMarketCreationSession>,
  market: NormalizedMarketCreationInput,
  relayUrls: readonly string[],
  eventId = buildEventId(market.metadata.title || "market"),
): string {
  session.requireBinding();
  assertOracleBackupLifecycleCapacity({
    title: market.metadata.title,
    description: market.metadata.description,
    outcomes: market.outcomeLabels,
    eventId,
    destinations: {
      mintUrl: session.binding.mintUrl,
      engineUrl: session.binding.engineBaseUrl,
      relayUrls: [...relayUrls],
    },
    // Reader compatibility ships first; production backup writers still use v1.
    writeVersion: 1,
  });
  return eventId;
}

export async function prepareBrowserMarketCreation(
  session: ReturnType<typeof browserMarketCreationSession>,
  input: {
    creationId: string;
    market: MarketCreationInput;
    /** Reuse the exact ID measured before fee consent. */
    eventId?: string;
    relayUrls: string[];
    feeAmount: number;
    outcomeCollections?: readonly string[];
    thumbnail?: MarketThumbnailBytes;
  },
): Promise<MarketCreationRecord> {
  const normalized = assertNewMarketCreationInput(input.market);
  const eventId = assertBrowserMarketCreationCapacity(
    session,
    normalized,
    input.relayUrls,
    input.eventId,
  );
  const thumbnail = snapshotMarketCreationThumbnail(input.thumbnail);
  // The final announcement is validated again before retention and payment.
  await prepareMarketCreationRequest(normalized.metadata, thumbnail ?? undefined);
  if (input.relayUrls.length === 0)
    throw new Error(
      "Add at least one Nostr relay in Settings before publishing an oracle announcement.",
    );
  session.requireBinding();
  const preparation = await withBrowserOracleMutation(session.binding.creatorId, async (core) => {
    const artifact = await prepareEnumAnnouncement(
      core,
      eventId,
      normalized.outcomeLabels,
      normalized.maturityEpoch,
      normalized.metadata.title,
      normalized.metadata.description,
    );
    const signed = JSON.parse(artifact.eventJson) as { pubkey: string };
    if (signed.pubkey !== session.binding.creatorId)
      throw new Error("Creation announcement belongs to a different creator.");
    const request: ConditionRegistrationRequest = {
      tags: normalized.mintTags,
      announcementHex: artifact.artifactHex,
      collateral: normalized.collateralUnit,
      outcomeCollections: input.outcomeCollections,
    };
    const preparation = snapshotMarketCreationPreparation({
      ...session.binding,
      creationId: input.creationId,
      eventId,
      relayUrls: input.relayUrls,
      metadata: {
        ...normalized.metadata,
        oracleAnnouncementHex: artifact.artifactHex,
      },
      announcement: {
        conditionId: deriveDlcConditionId({
          eventId,
          outcomeCount: normalized.outcomeLabels.length,
          oraclePublicKeys: [signed.pubkey],
        }),
        announcementTlvHex: artifact.artifactHex,
        announcementNostrEventJson: artifact.eventJson,
      },
      registration: {
        feeAmount: input.feeAmount,
        feeUnit: normalized.collateralUnit,
        feeOperationRef:
          input.feeAmount === 0
            ? null
            : await deriveConditionRegistrationFeeOperationRef(request, input.feeAmount),
        ...(input.outcomeCollections === undefined
          ? {}
          : { outcomeCollections: input.outcomeCollections }),
      },
      thumbnail,
    });
    await prepareMarketCreationRequest(preparation.metadata, preparation.thumbnail ?? undefined);
    await preflightLockedBrowserOracleCreation(preparation, core);
    return preparation;
  });
  session.requireBinding();
  return session.store.reserve(preparation);
}

export async function completeBrowserMarketCreation(
  session: ReturnType<typeof browserMarketCreationSession>,
  preparation: MarketCreationPreparation,
  /** Writes the draft pointer of this creation again. It throws when the write fails. */
  retainPointer: () => void,
  onStep?: (step: CreationStep) => void,
) {
  session.requireBinding();
  const retained = await session.store.read(preparation.creationId);
  onStep?.(retained?.mintConfirmed ? "engine" : "fee");
  if (!retained?.mintConfirmed) {
    await preflightBrowserOracleCreation(preparation);
    session.requireBinding();
  }
  const ref = preparation.registration.feeOperationRef;
  const complete = () => registerBrowserMarket(session, preparation, retainPointer, onStep);
  return ref ? navigator.locks.request(`bitcaster:creation:${ref}`, complete) : complete();
}

function registerBrowserMarket(
  session: ReturnType<typeof browserMarketCreationSession>,
  preparation: MarketCreationPreparation,
  retainPointer: () => void,
  onStep?: (step: CreationStep) => void,
) {
  let fee: PreparedConditionRegistrationFee | null = null;
  const discarded = async (record: MarketCreationRecord) =>
    (await session.store.read(record.creationId)) === null;
  const feeInput = (record: MarketCreationRecord) => ({
    mintUrl: record.mintUrl,
    requiredFeeSubunits: record.registration.feeAmount,
    operationRef: record.registration.feeOperationRef,
    request: registrationRequest(record),
  });
  return completeDurableMarketCreation(
    {
      store: session.store,
      async prepareFee(record) {
        session.requireBinding();
        // A discard in another tab before the fee preparation wins.
        if (await discarded(record)) throw new Error("The saved creation was discarded.");
        // Another tab releases the pointer when its Discard sees no record or
        // deletes an unpaid one. The coordinator has reserved the record at this
        // step. Write the pointer again before the fee transfer makes it paid.
        retainPointer();
        fee = await prepareConditionRegistrationFee(feeInput(record));
        session.requireBinding();
        switch (fee.kind) {
          case "fee-free":
          case "prepared":
            return "ready";
          case "already-spent":
            return "already-spent";
        }
      },
      async reclaimFee() {
        session.requireBinding();
        if (fee) await reclaimConditionRegistrationFee(fee);
        session.requireBinding();
      },
      async confirmFee(record) {
        onStep?.("engine");
        session.requireBinding();
        await confirmConditionRegistrationFee(feeInput(record));
        session.requireBinding();
      },
      async publishAnnouncement(record) {
        onStep?.("announcement");
        session.requireBinding();
        try {
          // The transport bounds connection and acknowledgement. It requires one accepting relay.
          await publishRetainedOracleEvent(
            record.relayUrls,
            record.announcement.announcementNostrEventJson,
          );
        } catch (error) {
          // A binding change outranks the relay outcome.
          session.requireBinding();
          throw new MarketAnnouncementRelayError({ cause: error });
        }
        session.requireBinding();
      },
      async lookupMint(record) {
        session.requireBinding();
        const observed = await readMarketCreationMintRegistration(
          record.mintUrl,
          record.announcement.conditionId,
        );
        session.requireBinding();
        return observed;
      },
      async registerMint(record) {
        onStep?.("mint");
        session.requireBinding();
        if (fee === null) throw new Error("Registration fee preparation is missing.");
        // Another tab can discard an unpaid creation until the fee transfer row
        // exists. That row exists now, so a later discard refuses. An earlier
        // discard loses to the started payment (ADR-034): reserve the record and
        // its pointer again. Without a fee nothing is paid, and the discard wins.
        if (await discarded(record)) {
          if (fee.kind === "fee-free") throw new Error("The saved creation was discarded.");
          await session.store.reserve(record);
          retainPointer();
        }
        const result = await deliverPreparedConditionRegistrationFee(fee, feeInput(record));
        session.requireBinding();
        return result;
      },
      async lookupEngine(record) {
        session.requireBinding();
        const result = await fetchMarketRegistrationForRecovery(record.announcement.conditionId);
        session.requireBinding();
        return result;
      },
      async createEngine(record, request) {
        session.requireBinding();
        return createPreparedMarket(
          record.announcement.conditionId,
          request,
          session.requireBinding,
        );
      },
    },
    preparation,
    session.binding,
  );
}

function registrationRequest(record: MarketCreationPreparation): ConditionRegistrationRequest {
  return {
    tags: [
      ["title", record.metadata.title],
      ["description", record.metadata.description],
      ...(record.metadata.categoryTags ?? []).map((tag) => ["t", tag]),
    ],
    announcementHex: record.announcement.announcementTlvHex,
    collateral: record.registration.feeUnit,
    outcomeCollections: record.registration.outcomeCollections,
  };
}
