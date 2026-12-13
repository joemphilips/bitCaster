import { type NDKKind } from "@nostr-dev-kit/ndk";
import { Mint } from "@cashu/cashu-ts";
import { finalizeEvent } from "nostr-tools/pure";
import { hexToBytes } from "nostr-tools/utils";
import {
  BitcasterEngineClient,
  deriveDlcConditionId,
  verifyDlcOracleResolution,
  submitOracleAttestationViaEngine,
  type ConditionAttestationResponse,
} from "@bitcaster/client-sdk";
import {
  assertOracleFirstSigningAllowed,
  mintRecordPublicationEvidence,
  OraclePublicationConflictError,
  oraclePublicationTerminal,
  startOraclePublication,
  startOraclePublicationRetry,
  type OraclePublicationBinding,
  type OraclePublicationDelivery,
  type OraclePublicationResult,
  type PreparedOracleAttestation,
  type VerifiedOraclePublicationEvidence,
  type OraclePublicationOptions,
} from "@bitcaster/client-sdk/oraclePublication";
import {
  recordedConditionResult,
  type ConditionResolution,
} from "@bitcaster/client-sdk/conditionResolution";
import {
  createOracleExplanationTemplate,
  readSignedOracleEvent,
  verifyOracleResolutionExplanation,
  type OracleExplanationContext,
} from "@bitcaster/client-sdk/oracleResolutionExplanation";
import type { components } from "@/generated/api";
import {
  creatorOraclePublicationStore,
  useCreatorMarketsStore,
  type StoredCreatorMarket,
} from "@/stores/creatorMarkets";
import { useSettingsStore } from "@/stores/settings";
import {
  decodeOracleAnnouncement,
  decodeOracleAttestation,
  prepareEnumAttestation,
  prepareBrowserOracleMutation,
  type BrowserOracleMutation,
} from "./kormir";
import { browserOracleOwnerAuthority, reconcileLockedBrowserOracle } from "./browserOracleBackup";
import { resolveNsecIdentity } from "./identityOps";
import { requirePersistedSignerPair } from "./persistedWalletSecrets";
import {
  boundedOracleRelay as boundedRelay,
  publishRetainedOracleEvent,
} from "./oracleRelayTransport";
export { publishRetainedOracleEvent } from "./oracleRelayTransport";
import { requestBrowserOracleBackup } from "./browserOracleBackupDelivery";
import {
  browserOracleSavedEngineUrl,
  browserOracleSavedMintUrl,
} from "./browserOraclePublicationRetry";
import { readBrowserMintConditionRecord } from "./browserConditionOracleEvidence";
import { sha256Hex } from "./markets";
import { announcementContentFromTlv } from "@bitcaster/client-sdk/oracleAnnouncementEncoding";

export type OracleNostrEvent = components["schemas"]["OracleNostrEvent"];
type RegisteredAuthority = components["schemas"]["RegisteredConditionAuthority"];
type OracleAuthoritySource =
  | { readonly announcementTlvHex: string }
  | { readonly registeredAuthority: unknown };
/** The verified mint record of one condition. The mint record decides publication. */
export type OracleMintRecordReadPort = (conditionId: string) => Promise<ConditionResolution>;
/** The engine read of a result. A result that the mint recorded without an event has none. */
type EngineAttestationReadPort = (
  conditionId: string,
) => Promise<ConditionAttestationResponse | null>;

export function oracleEventToWire(eventJson: string): OracleNostrEvent {
  const event = readSignedOracleEvent(eventJson, 89);
  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    kind: 89,
    tags: event.tags.map((tag) => [...tag]),
    content: event.content,
    sig: event.sig,
  };
}

export function oracleWireEventJson(event: OracleNostrEvent): string {
  const json = JSON.stringify({
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.createdAt,
    kind: event.kind,
    tags: event.tags,
    content: event.content,
    sig: event.sig,
  });
  readSignedOracleEvent(json, 89);
  return json;
}

function artifactHex(content: string): string {
  if (content.length > 64 * 1024) throw new Error("Oracle artifact exceeds the local limit.");
  return Array.from(atob(content), (byte) => byte.charCodeAt(0).toString(16).padStart(2, "0")).join(
    "",
  );
}

/** Decode the original signed commitment. The attestation cannot supply authority. */
export async function retainedOracleAuthority(
  binding: OraclePublicationBinding,
  source: OracleAuthoritySource,
) {
  const event = readSignedOracleEvent(binding.announcementEventJson, 88);
  const hex = artifactHex(event.content);
  const announcement = await decodeOracleAnnouncement(hex);
  if (
    event.pubkey !== binding.oraclePubkey ||
    announcement.oraclePubkey !== binding.oraclePubkey ||
    announcement.eventId !== binding.oracleEventId ||
    JSON.stringify(announcement.outcomes) !== JSON.stringify(binding.outcomes) ||
    announcement.noncePoints.length !== 1 ||
    deriveDlcConditionId({
      eventId: announcement.eventId,
      outcomeCount: announcement.outcomes.length,
      oraclePublicKeys: [announcement.oraclePubkey],
    }) !== binding.conditionId
  )
    throw new Error("Original oracle announcement does not match this market.");
  const noncePoint = announcement.noncePoints[0]!.replace(/^(02|03)(?=[0-9a-f]{64}$)/, "");
  const announcementIdentity = await registeredAnnouncementIdentity(
    binding,
    event.content,
    noncePoint,
    source,
  );
  return {
    announcementEventId: event.id,
    outcomes: announcement.outcomes,
    threshold: 1,
    oracles: [
      {
        oraclePublicKey: announcement.oraclePubkey,
        noncePoint,
        announcementIdentity,
      },
    ],
  };
}

async function registeredAnnouncementIdentity(
  binding: OraclePublicationBinding,
  content: string,
  noncePoint: string,
  source: OracleAuthoritySource,
): Promise<string> {
  if ("announcementTlvHex" in source) {
    if (announcementContentFromTlv(source.announcementTlvHex) !== content)
      throw new Error("Original announcement bytes do not match the signed announcement.");
    return sha256Hex(new Uint8Array(hexToBytes(source.announcementTlvHex)));
  }
  const value = source.registeredAuthority;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Registered oracle authority is unavailable.");
  const registered = value as Partial<RegisteredAuthority>;
  const oracle =
    Array.isArray(registered.oracles) && registered.oracles.length === 1
      ? registered.oracles[0]
      : undefined;
  if (
    registered.eventId !== binding.oracleEventId ||
    registered.threshold !== 1 ||
    JSON.stringify(registered.outcomes) !== JSON.stringify(binding.outcomes) ||
    !oracle ||
    typeof oracle !== "object" ||
    oracle.oraclePublicKey !== binding.oraclePubkey ||
    oracle.noncePoint !== noncePoint ||
    typeof oracle.announcementIdentity !== "string" ||
    !/^[0-9a-f]{64}$/.test(oracle.announcementIdentity)
  )
    throw new Error("Registered oracle authority does not match the original signed announcement.");
  return oracle.announcementIdentity;
}

export async function verifyRetainedOracleAttestation(
  binding: OraclePublicationBinding,
  outcome: string,
  artifact: PreparedOracleAttestation,
  source: OracleAuthoritySource,
): Promise<VerifiedOraclePublicationEvidence> {
  const authority = await retainedOracleAuthority(binding, source);
  const event = readSignedOracleEvent(artifact.eventJson, 89);
  const decoded = await decodeOracleAttestation(artifact.attestationHex);
  if (
    event.pubkey !== binding.oraclePubkey ||
    artifactHex(event.content) !== artifact.attestationHex ||
    event.tags.length !== 1 ||
    JSON.stringify(event.tags[0]) !== JSON.stringify(["e", authority.announcementEventId]) ||
    decoded.eventId !== binding.oracleEventId ||
    decoded.oraclePubkey !== binding.oraclePubkey ||
    decoded.outcomes.length !== 1 ||
    decoded.outcomes[0] !== outcome ||
    decoded.signatures.length !== 1
  )
    throw new Error("Saved oracle attestation does not match the original announcement.");
  verifyDlcOracleResolution(authority, {
    schemaVersion: 1,
    source: "dlc-oracle-attestation",
    resolvedOutcome: outcome,
    attestations: [
      {
        oraclePublicKey: decoded.oraclePubkey,
        signature: decoded.signatures[0]!,
      },
    ],
  });
  return {
    conditionId: binding.conditionId,
    oracleEventId: binding.oracleEventId,
    oraclePubkey: binding.oraclePubkey,
    outcome,
    announcementEventId: authority.announcementEventId,
    attestationEventId: event.id,
  };
}

async function withOracleEngine<T>(
  action: (client: BitcasterEngineClient) => Promise<T>,
  baseUrl = window.location.origin,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const client = new BitcasterEngineClient({
      baseUrl,
      fetchImpl: (input, init) =>
        fetch(input, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([init.signal, controller.signal])
            : controller.signal,
        }),
    });
    return await action(client);
  } finally {
    clearTimeout(timer);
  }
}

const readEngineAttestation: EngineAttestationReadPort = (conditionId) =>
  withOracleEngine((client) => client.getConditionAttestation(conditionId));

async function recoverAnnouncement(market: StoredCreatorMarket, relays: string[]) {
  const oracle = market.oracle;
  if (!oracle?.announcementEventId || !oracle.announcementHex)
    throw new Error(
      "Restore the original signed oracle announcement before resolving this market.",
    );
  if (oracle.announcementEventJson) return oracle.announcementEventJson;
  const json = await boundedRelay(relays, async (ndk) => {
    const event = await ndk.fetchEvent({
      ids: [oracle.announcementEventId!],
      kinds: [88 as NDKKind],
      limit: 1,
    });
    return event ? JSON.stringify(event.rawEvent()) : null;
  });
  if (
    !json ||
    readSignedOracleEvent(json, 88).id !== oracle.announcementEventId ||
    readSignedOracleEvent(json, 88).content !== announcementContentFromTlv(oracle.announcementHex)
  )
    throw new Error(
      "The original signed oracle announcement is unavailable. Retry recovery without changing the outcome.",
    );
  return json;
}

function browserOracleAdapters(
  binding: OraclePublicationBinding,
  announcementHex: string,
  relays: string[],
  store: ReturnType<typeof creatorOraclePublicationStore>,
  read: OracleMintRecordReadPort,
  owner: typeof useCreatorMarketsStore,
  engineUrl: string,
  privateAdmission?: BrowserOracleMutation,
  requireOperationCurrent?: () => void,
) {
  const requireCurrent = () => {
    requireOperationCurrent?.();
    privateAdmission?.requireCurrent();
  };
  const requireSigner = () => {
    const settings = useSettingsStore.getState();
    const identity = resolveNsecIdentity(settings.nsecSecret);
    if (
      !identity ||
      settings.nostrSignerMode !== "nsec" ||
      identity.publicKey !== binding.oraclePubkey
    )
      throw new Error("Use the original oracle key to sign this outcome.");
    return identity;
  };
  return {
    store,
    async prepareAttestation(saved: OraclePublicationBinding, chosen: string) {
      requireCurrent();
      requireSigner();
      const admission = await prepareBrowserOracleMutation(saved.oraclePubkey);
      const result = await owner.getState().withOracleMutation((locked) => {
        requireCurrent();
        return admission.withCoreLocked(async (core) => {
          const reconciled = await reconcileLockedBrowserOracle(
            locked,
            saved,
            announcementHex,
            core,
          );
          if (reconciled.publication?.chosenOutcome !== chosen)
            throw new Error("The saved oracle outcome cannot change.");
          if (reconciled.publication.attestation) return reconciled.publication.attestation;
          const artifact = await prepareEnumAttestation(
            core,
            saved.oracleEventId,
            chosen,
            saved.announcementEventJson,
            announcementHex,
          );
          const exact = await reconcileLockedBrowserOracle(locked, saved, announcementHex, core, {
            ...reconciled.publication,
            attestation: { attestationHex: artifact.artifactHex, eventJson: artifact.eventJson },
          });
          if (!exact.publication?.attestation)
            throw new Error("Exact oracle preparation is unavailable.");
          return exact.publication.attestation;
        });
      });
      admission.requireCurrent();
      requireCurrent();
      return result;
    },
    verifyAttestation: (
      saved: OraclePublicationBinding,
      chosen: string,
      artifact: PreparedOracleAttestation,
    ) =>
      verifyRetainedOracleAttestation(saved, chosen, artifact, {
        announcementTlvHex: announcementHex,
      }),
    publishRelay: async (json: string) => {
      requireCurrent();
      return { eventId: await publishRetainedOracleEvent(relays, json) };
    },
    async submitEngine(saved: OraclePublicationBinding, json: string) {
      requireCurrent();
      const artifact = {
        attestationHex: artifactHex(readSignedOracleEvent(json, 89).content),
        eventJson: json,
      };
      const outcome = (await decodeOracleAttestation(artifact.attestationHex)).outcomes[0]!;
      requireCurrent();
      // The engine submits the event to the mint. The verified mint record, not an HTTP status,
      // decides the result: a lost response, a conflict, or an unavailable engine.
      try {
        await withOracleEngine(
          (client) =>
            submitOracleAttestationViaEngine(client, binding.conditionId, oracleEventToWire(json)),
          engineUrl,
        );
      } catch {
        // The mint record below decides.
      }
      requireCurrent();
      const record = await read(saved.conditionId);
      requireCurrent();
      // The mint record wins. Sending the saved event again cannot change it.
      if (record.state.status === "resolved" && record.state.attestedOutcome !== outcome)
        throw new OraclePublicationConflictError();
      return mintRecordPublicationEvidence(saved, artifact, outcome, record);
    },
    async prepareExplanation(context: OracleExplanationContext, text: string) {
      requireCurrent();
      const signer = requireSigner();
      requirePersistedSignerPair(signer.publicKey);
      return JSON.stringify(
        finalizeEvent(
          createOracleExplanationTemplate(context, text, Math.floor(Date.now() / 1000)),
          hexToBytes(signer.privateKeyHex),
        ),
      );
    },
  };
}

/** A close that ended at the mint stage. The relay copies can still run. */
export interface BrowserOraclePublication extends OraclePublicationResult {
  /**
   * Settles after every stage settles and its failures are saved. It rejects only when the
   * operation stops being current.
   */
  readonly completed: Promise<OraclePublicationResult>;
}

/** The latest delivery of each condition in this tab. Only it saves the failures of late stages. */
const latestDeliveries = new Map<string, symbol>();

/**
 * Close a market with the oracle's choice. The verified mint record publishes the result, so the
 * close ends when the mint stage settles. The relay copies continue in the background (ADR-010).
 */
export async function publishBrowserOracleOutcome(
  conditionId: string,
  outcome: string,
  explanation: string | undefined,
  relays: string[],
  store = useCreatorMarketsStore,
  read?: OracleMintRecordReadPort,
  options: OraclePublicationOptions & { requireCurrent?: () => void } = {},
): Promise<BrowserOraclePublication> {
  options.requireCurrent?.();
  if (!store.getState().hasOraclePersistence())
    throw new Error("Durable creator storage is unavailable.");
  let owner = await store.getState().readOracleOwner(conditionId);
  if (!owner) throw new Error("Creator oracle record is unavailable.");
  options.requireCurrent?.();
  // A creator-market mirror has no saved engine. The engine of this origin can belong to another
  // deployment, so it does not replace the original engine.
  const engineUrl = browserOracleSavedEngineUrl(owner);
  if (engineUrl === null)
    throw new Error("The original engine of this market is unknown. Restore its oracle backup.");
  const mintUrl = browserOracleSavedMintUrl(owner);
  if (owner.kind === "created") {
    const market = owner.market;
    if (!market.oracle) throw new Error("Creator oracle record is unavailable.");
    const announcementEventJson = await recoverAnnouncement(
      market,
      market.oracle.destinations ? [...market.oracle.destinations.relayUrls] : relays,
    );
    options.requireCurrent?.();
    const oraclePubkey = readSignedOracleEvent(announcementEventJson, 88).pubkey;
    // A saved announcement and key need no second write.
    if (
      market.oracle.announcementEventJson !== announcementEventJson ||
      market.oracle.oraclePubkey !== oraclePubkey
    ) {
      await store.getState().retainOraclePreparation(conditionId, {
        ...market.oracle,
        oraclePubkey,
        announcementEventJson,
      });
      owner = await store.getState().readOracleOwner(conditionId);
      if (!owner) throw new Error("Creator oracle record is unavailable.");
    }
  }
  const { binding, announcementHex, destinations } = browserOracleOwnerAuthority(owner);
  const announcementEventJson = binding.announcementEventJson;
  const announcement = readSignedOracleEvent(announcementEventJson, 88);
  await retainedOracleAuthority(binding, { announcementTlvHex: announcementHex });
  const legacy = owner.kind === "created" ? owner.market.oracle : undefined;
  if (legacy && announcement.id !== legacy.announcementEventId)
    throw new Error("Original oracle preparation does not match this destination.");
  const originalRelays = destinations ? [...destinations.relayUrls] : relays;
  // The market's mint records the result. A mirror row without its mint cannot check it.
  const readOriginal: OracleMintRecordReadPort = async (id) => {
    options.requireCurrent?.();
    if (read) return read(id);
    if (mintUrl === null)
      throw new Error("The original mint of this market is unknown. Restore its oracle backup.");
    return readBrowserMintConditionRecord({ mintUrl, conditionId: id, mint: new Mint(mintUrl) });
  };
  if (legacy?.attestationHex && (!legacy.attestationEventJson || !legacy.chosenOutcome)) {
    // An already-published legacy envelope must be recovered, never signed again.
    if (!legacy.attestationEventJson || !legacy.attestedOutcome)
      throw new Error("Restore the exact previously signed attestation before retrying delivery.");
    const artifact = {
      attestationHex: legacy.attestationHex,
      eventJson: legacy.attestationEventJson,
    };
    await verifyRetainedOracleAttestation(binding, legacy.attestedOutcome, artifact, {
      announcementTlvHex: announcementHex,
    });
    await store.getState().saveOraclePublication(conditionId, {
      binding,
      chosenOutcome: legacy.attestedOutcome,
      attestation: artifact,
      relayPublished: false,
      engineEvidence: null,
      explanationEventJson: null,
      explanationRelayPublished: false,
    });
  }
  const publicationStore = creatorOraclePublicationStore(store);
  let retained = await publicationStore.read(conditionId);
  if (retained && retained.chosenOutcome !== outcome)
    throw new Error("The saved oracle outcome cannot change.");
  const exactRetry = retained?.attestation !== null && retained?.attestation !== undefined;
  let privateAdmission: BrowserOracleMutation | undefined;
  options.requireCurrent?.();
  if (!exactRetry) {
    // A dialog or a saved unsigned choice can predate another profile's public result.
    // Recheck the mint before retaining new intent or opening the private signing core.
    try {
      await assertOracleFirstSigningAllowed(async () =>
        recordedConditionResult(await readOriginal(conditionId)),
      );
    } catch (error) {
      options.requireCurrent?.();
      await store.getState().saveOraclePublicationFailures(conditionId, ["engine"]);
      throw error;
    }
    options.requireCurrent?.();
  }
  if (retained === null && explanation !== undefined)
    await store.getState().saveOracleExplanationDraft(conditionId, explanation);
  const originalDraft = await store.getState().readOracleExplanationDraft(conditionId);
  if (!exactRetry) {
    privateAdmission = await prepareBrowserOracleMutation(binding.oraclePubkey);
    const admission = privateAdmission;
    await store.getState().withOracleMutation((locked) => {
      options.requireCurrent?.();
      return admission.withCoreLocked(async (core) => {
        await reconcileLockedBrowserOracle(locked, binding, announcementHex, core, {
          binding,
          chosenOutcome: outcome,
          attestation: null,
          relayPublished: false,
          engineEvidence: null,
          explanationEventJson: null,
          explanationRelayPublished: false,
        });
      });
    });
    admission.requireCurrent();
    retained = await publicationStore.read(conditionId);
  }
  const adapters = browserOracleAdapters(
    binding,
    announcementHex,
    originalRelays,
    publicationStore,
    readOriginal,
    store,
    engineUrl,
    privateAdmission,
    options.requireCurrent,
  );
  const delivery =
    exactRetry || retained?.attestation
      ? await startOraclePublicationRetry(adapters, binding, options)
      : await startOraclePublication(
          adapters,
          binding,
          outcome,
          originalDraft?.trim() ? originalDraft : undefined,
          options,
        );
  const attempt = Symbol(conditionId);
  latestDeliveries.set(conditionId, attempt);
  const requireCurrent = () => {
    options.requireCurrent?.();
    privateAdmission?.requireCurrent();
  };
  const backup = () =>
    // A relay copy or the verified mint record makes the result public. The nonce-free
    // backup can then replace the nonce copy. Its failure does not undo the result.
    requestBrowserOracleBackup(conditionId, { store, requireCurrent: options.requireCurrent });
  let recorded: OraclePublicationResult;
  try {
    recorded = await delivery.recorded;
    requireCurrent();
    await store.getState().saveOraclePublicationFailures(conditionId, recorded.failures);
    requireCurrent();
  } catch (error) {
    // A stopped close rejects only after its started stages settle.
    await delivery.completed;
    if (latestDeliveries.get(conditionId) === attempt) latestDeliveries.delete(conditionId);
    throw error;
  }
  if (oraclePublicationTerminal(recorded.record)) backup();
  const completed = finishBrowserDelivery(
    conditionId,
    attempt,
    recorded,
    delivery,
    store,
    requireCurrent,
    backup,
  );
  // A caller can end at the mint stage and never read the relay result.
  completed.catch(() => undefined);
  return { ...recorded, completed };
}

/** Save the failures of the relay copies, and start the backup if a relay copy made the result public. */
async function finishBrowserDelivery(
  conditionId: string,
  attempt: symbol,
  recorded: OraclePublicationResult,
  delivery: OraclePublicationDelivery,
  store: typeof useCreatorMarketsStore,
  requireCurrent: () => void,
  backup: () => void,
): Promise<OraclePublicationResult> {
  const completed = await delivery.completed;
  const latest = latestDeliveries.get(conditionId) === attempt;
  if (latest) latestDeliveries.delete(conditionId);
  requireCurrent();
  // A later attempt in this tab owns the saved failures.
  if (latest && JSON.stringify(completed.failures) !== JSON.stringify(recorded.failures)) {
    await store.getState().saveOraclePublicationFailures(conditionId, completed.failures);
    requireCurrent();
  }
  if (oraclePublicationTerminal(completed.record) && !oraclePublicationTerminal(recorded.record))
    backup();
  return completed;
}

/** This optional read runs after first paint and never supplies trading authority. */
export async function readBrowserResolutionExplanation(
  conditionId: string,
  relays: string[],
  read = readEngineAttestation,
): Promise<string | null> {
  const response = await read(conditionId);
  if (!response?.attestationEvent || response.conditionId !== conditionId) return null;
  const eventJson = oracleWireEventJson(response.attestationEvent);
  const attestation = readSignedOracleEvent(eventJson, 89);
  const parent = attestation.tags.find((tag) => tag[0] === "e")?.[1];
  if (!parent) return null;
  return (
    (await boundedRelay(relays, async (ndk) => {
      const original = await ndk.fetchEvent({
        ids: [parent],
        authors: [attestation.pubkey],
        kinds: [88 as NDKKind],
        limit: 1,
      });
      if (!original) return null;
      const announcementEventJson = JSON.stringify(original.rawEvent());
      const decoded = await decodeOracleAnnouncement(
        artifactHex(readSignedOracleEvent(announcementEventJson, 88).content),
      );
      const binding = {
        conditionId,
        oracleEventId: decoded.eventId,
        oraclePubkey: attestation.pubkey,
        outcomes: decoded.outcomes,
        announcementEventJson,
      };
      await verifyRetainedOracleAttestation(
        binding,
        response.attestedOutcome,
        {
          attestationHex: artifactHex(attestation.content),
          eventJson,
        },
        { registeredAuthority: response.registeredAuthority },
      );
      const context = {
        oraclePubkey: attestation.pubkey,
        announcementEventJson,
        attestationEventJson: eventJson,
      };
      const events = await ndk.fetchEvents({
        kinds: [1111],
        authors: [attestation.pubkey],
        "#e": [attestation.id],
        limit: 12,
      });
      const candidates = [];
      for (const event of events) {
        if (candidates.length === 12) break;
        candidates.push(event);
      }
      for (const event of candidates.sort(
        (a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || a.id.localeCompare(b.id),
      )) {
        try {
          return verifyOracleResolutionExplanation(context, JSON.stringify(event.rawEvent()))
            .content;
        } catch {
          /* A foreign companion is not resolution evidence. */
        }
      }
      return null;
    })) ?? null
  );
}
