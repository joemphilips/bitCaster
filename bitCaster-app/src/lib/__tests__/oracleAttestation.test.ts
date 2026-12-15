import { installCreatorDocumentLocks } from "@/test/creatorDocumentLocks";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { NDKEvent } from "@nostr-dev-kit/ndk";
import { nip19 } from "nostr-tools";
import { finalizeEvent } from "nostr-tools/pure";
import { hexToBytes } from "nostr-tools/utils";
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { deriveDlcConditionId } from "@bitcaster/client-sdk";
import type { ConditionResolution } from "@bitcaster/client-sdk/conditionResolution";
import {
  OracleFirstSigningRefusedError,
  oraclePublicationState,
  publishOracleOutcome,
  retryOraclePublication,
} from "@bitcaster/client-sdk/oraclePublication";
import { browserOraclePublicationRetry } from "../browserOraclePublicationRetry";
import {
  readSignedOracleEvent,
  createOracleExplanationTemplate,
  verifyOracleResolutionExplanation,
} from "@bitcaster/client-sdk/oracleResolutionExplanation";
import {
  createCreatorMarketsStore,
  creatorOraclePublicationStore,
  mergeCreatorMarket,
  type StoredCreatorMarket,
} from "@/stores/creatorMarkets";
import {
  publicCreatorMarket,
  fetchNip78CreatorMarkets,
  CREATOR_MARKETS_KIND,
  CREATOR_MARKETS_D_TAG,
} from "../nip78CreatorMarkets";
import { __setKormirModuleForTest } from "../kormir";
import * as wasm from "../kormir-wasm-pkg/kormir_wasm";
import {
  type OracleMintRecordReadPort,
  oracleEventToWire,
  oracleWireEventJson,
  retainedOracleAuthority as readRetainedOracleAuthority,
  verifyRetainedOracleAttestation as verifyOracleArtifact,
  publishBrowserOracleOutcome,
  readBrowserResolutionExplanation,
} from "../oracleAttestation";
import fixture from "./fixtures/oraclePublication.json";
import { fixtureOraclePrivateKey } from "@/test/creatorOracleFixture";
import {
  mintConditionRecordFixture,
  mintRecordedAttestationFixture,
} from "@/test/mintConditionRecordFixture";
import { useSettingsStore } from "@/stores/settings";
import { requestBrowserOracleBackup } from "../browserOracleBackupDelivery";

const { fetchAnnouncement, fetchCompanions } = vi.hoisted(() => ({
  fetchAnnouncement: vi.fn(),
  fetchCompanions: vi.fn(),
}));

vi.mock("../browserOracleBackupDelivery", () => ({
  requestBrowserOracleBackup: vi.fn(),
}));

vi.mock("../nostr", async () => {
  const { default: NDK } = await import("@nostr-dev-kit/ndk");
  const relayNdk = () =>
    Object.assign(new NDK({ explicitRelayUrls: [] }), {
      fetchEvent: fetchAnnouncement,
      fetchEvents: fetchCompanions,
    });
  return {
    withTemporaryRelayNdk: async (
      _options: unknown,
      _signer: unknown,
      action: (ndk: InstanceType<typeof NDK>) => Promise<unknown>,
    ) => action(relayNdk()),
    // Every selected relay connected, so the read result is authoritative.
    fetchTemporaryRelayRecord: async (
      _options: unknown,
      read: (ndk: InstanceType<typeof NDK>) => Promise<unknown>,
    ) => read(relayNdk()),
  };
});

const conditionId = deriveDlcConditionId({
  eventId: fixture.eventId,
  outcomeCount: 2,
  oraclePublicKeys: [fixture.oraclePubkey],
});
const binding = {
  conditionId,
  oracleEventId: fixture.eventId,
  oraclePubkey: fixture.oraclePubkey,
  outcomes: ["YES", "NO"],
  announcementEventJson: fixture.announcementEventJson,
};
const artifact = {
  attestationHex: fixture.attestationHex,
  eventJson: fixture.attestationEventJson,
};
const authoritySource = { announcementTlvHex: fixture.announcementHex };
const retainedOracleAuthority = (request: Parameters<typeof readRetainedOracleAuthority>[0]) =>
  readRetainedOracleAuthority(request, authoritySource);
const verifyRetainedOracleAttestation = (
  request: Parameters<typeof verifyOracleArtifact>[0],
  outcome: string,
  saved: typeof artifact,
) => verifyOracleArtifact(request, outcome, saved, authoritySource);
/** The verified mint record of the fixture market. */
const mintRecord = (attestation?: unknown) =>
  mintConditionRecordFixture(conditionId, fixture.announcementHex, attestation);
/** A mint record that holds the saved YES signature. */
const recordedYes = () => mintRecord(mintRecordedAttestationFixture(fixture.attestationHex));
let registeredAuthority: {
  eventId: string;
  outcomes: string[];
  threshold: number;
  oracles: { oraclePublicKey: string; noncePoint: string; announcementIdentity: string }[];
};

function market(): StoredCreatorMarket {
  return {
    conditionId,
    title: "Public DLC fixture",
    thumbnailUrl: null,
    createdAt: "2026-10-04T00:00:00.000Z",
    baseAsset: "sat",
    divisibility: 1000,
    creatorFeePercent: 0,
    oracle: {
      type: "self",
      eventId: fixture.eventId,
      outcomes: ["YES", "NO"],
      announcementHex: fixture.announcementHex,
      announcementEventId: JSON.parse(fixture.announcementEventJson).id,
      announcementEventJson: fixture.announcementEventJson,
      oraclePubkey: fixture.oraclePubkey,
      engineBaseUrl: "https://original-engine.example",
    },
  };
}

beforeAll(async () => {
  wasm.initSync({
    module: readFileSync("src/lib/kormir-wasm-pkg/kormir_wasm_bg.wasm"),
  });
  __setKormirModuleForTest(wasm);
  const authority = await retainedOracleAuthority(binding);
  registeredAuthority = {
    eventId: fixture.eventId,
    outcomes: authority.outcomes,
    threshold: authority.threshold,
    oracles: authority.oracles,
  };
});
beforeEach(async () => {
  vi.mocked(requestBrowserOracleBackup).mockClear();
  installCreatorDocumentLocks();
  localStorage.clear();
  useSettingsStore.setState({ nostrSignerMode: "none", nsecSecret: null });
  fetchAnnouncement.mockReset();
  fetchCompanions.mockReset();
});

describe("retained browser oracle authority", () => {
  it("reads only a verified same-oracle exact88-root/exact89-parent explanation", async () => {
    const context = {
      oraclePubkey: fixture.oraclePubkey,
      announcementEventJson: fixture.announcementEventJson,
      attestationEventJson: artifact.eventJson,
    };
    const template = createOracleExplanationTemplate(
      context,
      "<b>Public explanation</b>",
      1700000001,
    );
    const valid = finalizeEvent(structuredClone(template), hexToBytes("11".repeat(32)));
    const foreign = finalizeEvent(structuredClone(template), hexToBytes("22".repeat(32)));
    expect(
      verifyOracleResolutionExplanation(
        context,
        JSON.stringify(new NDKEvent(undefined, valid).rawEvent()),
      ).content,
    ).toBe("<b>Public explanation</b>");
    fetchAnnouncement.mockResolvedValue(
      new NDKEvent(undefined, JSON.parse(fixture.announcementEventJson)),
    );
    fetchCompanions.mockResolvedValue(
      new Set([new NDKEvent(undefined, foreign), new NDKEvent(undefined, valid)]),
    );
    const read = async () => ({
      conditionId,
      attestedOutcome: "YES",
      oracleWitness: {},
      registeredAuthority,
      attestationEvent: oracleEventToWire(artifact.eventJson),
    });
    await expect(
      readBrowserResolutionExplanation(conditionId, ["wss://relay.example"], read),
    ).resolves.toBe("<b>Public explanation</b>");
    // A result that the mint recorded without a kind-89 event has no explanation parent.
    await expect(
      readBrowserResolutionExplanation(conditionId, ["wss://relay.example"], async () => ({
        ...(await read()),
        attestationEvent: null,
      })),
    ).resolves.toBeNull();
    expect(fetchAnnouncement.mock.calls[0]?.[0]).toMatchObject({
      ids: [JSON.parse(fixture.announcementEventJson).id],
      kinds: [88],
      authors: [fixture.oraclePubkey],
      limit: 1,
    });
    expect(fetchCompanions.mock.calls[0]?.[0]).toMatchObject({
      "#e": [JSON.parse(artifact.eventJson).id],
      limit: 12,
    });
    for (const changed of [
      { ...template, kind: 1 },
      { ...template, content: "あ".repeat(1366) },
      {
        ...template,
        tags: template.tags.map((tag) =>
          tag[0] === "E" ? ["E", "00".repeat(32), "", fixture.oraclePubkey] : tag,
        ),
      },
      {
        ...template,
        tags: template.tags.map((tag) =>
          tag[0] === "e" ? ["e", "00".repeat(32), "", fixture.oraclePubkey] : tag,
        ),
      },
    ]) {
      fetchCompanions.mockResolvedValue(
        new Set([new NDKEvent(undefined, finalizeEvent(changed, hexToBytes("11".repeat(32))))]),
      );
      await expect(
        readBrowserResolutionExplanation(conditionId, ["wss://relay.example"], read),
      ).resolves.toBeNull();
    }
  });

  it("verifies independently generated real DLC and preserves exact wire event bytes", async () => {
    const verified = await verifyRetainedOracleAttestation(binding, "YES", artifact);
    expect(verified.attestationEventId).toBe(readSignedOracleEvent(artifact.eventJson, 89).id);
    const authority = await retainedOracleAuthority(binding);
    expect(authority.oracles[0]!.noncePoint).toHaveLength(64);
    expect(authority.oracles[0]!.announcementIdentity).toBe(
      createHash("sha256").update(Buffer.from(fixture.announcementHex, "hex")).digest("hex"),
    );
    expect(authority.oracles[0]!.announcementIdentity).not.toBe(
      JSON.parse(fixture.announcementEventJson).id,
    );
    expect(JSON.parse(oracleWireEventJson(oracleEventToWire(artifact.eventJson)))).toEqual(
      JSON.parse(artifact.eventJson),
    );
  });

  it.each([
    ["wrong condition", { ...binding, conditionId: "00".repeat(32) }, "YES"],
    ["wrong event", { ...binding, oracleEventId: "foreign" }, "YES"],
    ["wrong oracle", { ...binding, oraclePubkey: "00".repeat(32) }, "YES"],
    ["wrong outcomes", { ...binding, outcomes: ["A", "B"] }, "YES"],
    ["wrong choice", binding, "NO"],
  ] as const)("rejects %s without a new signing path", async (_name, request, outcome) => {
    await expect(verifyRetainedOracleAttestation(request, outcome, artifact)).rejects.toThrow();
  });
});

describe("production creator row and shared coordinator", () => {
  it("recovers a signed public pair with exact88 and exact89 before retry, without another signature", async () => {
    const restored = market();
    delete restored.oracle!.announcementEventJson;
    restored.oracle = {
      ...restored.oracle!,
      attestationHex: artifact.attestationHex,
      attestedOutcome: "YES",
      attestationEventJson: artifact.eventJson,
    };
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(restored);
    fetchAnnouncement.mockResolvedValue(
      new NDKEvent(undefined, JSON.parse(fixture.announcementEventJson)),
    );
    const publish = vi
      .spyOn(NDKEvent.prototype, "publish")
      .mockResolvedValue(new Set([{}]) as unknown as Awaited<ReturnType<NDKEvent["publish"]>>);
    const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new Error("lost response");
    });
    vi.stubGlobal("fetch", network);
    try {
      const result = await publishBrowserOracleOutcome(
        conditionId,
        "YES",
        undefined,
        ["wss://relay.example"],
        writer,
        async () => recordedYes(),
      );
      expect(result.failures).toEqual([]);
      expect(result.record.attestation).toEqual(artifact);
      expect(result.record.chosenOutcome).toBe("YES");
      expect(result.record.engineEvidence).not.toBeNull();
      expect((await result.completed).failures).toEqual([]);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(network).toHaveBeenCalledTimes(1);
      expect(String(network.mock.calls[0]?.[0])).toMatch(/^https:\/\/original-engine\.example\//);
      expect(fetchAnnouncement.mock.calls[0]?.[0]).toMatchObject({
        ids: [JSON.parse(fixture.announcementEventJson).id],
        kinds: [88],
        limit: 1,
      });
      const reader = createCreatorMarketsStore(() => localStorage);
      expect((await reader.getState().readOraclePublication(conditionId))?.attestation).toEqual(
        artifact,
      );
      const recoveredJson = JSON.stringify(
        new NDKEvent(undefined, JSON.parse(fixture.announcementEventJson)).rawEvent(),
      );
      expect(reader.getState().markets[0]?.oracle?.announcementEventJson).toBe(recoveredJson);
      expect(JSON.parse(recoveredJson)).toEqual(JSON.parse(fixture.announcementEventJson));
    } finally {
      publish.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("refuses a legacy row without its signed kind-89 event before any delivery", async () => {
    const restored = market();
    restored.oracle = {
      ...restored.oracle!,
      attestationHex: artifact.attestationHex,
      attestedOutcome: "YES",
    };
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(restored);
    const publish = vi.spyOn(NDKEvent.prototype, "publish");
    const network = vi.fn();
    const read = vi.fn<OracleMintRecordReadPort>();
    vi.stubGlobal("fetch", network);
    try {
      await expect(
        publishBrowserOracleOutcome(
          conditionId,
          "YES",
          undefined,
          ["wss://relay.example"],
          writer,
          read,
        ),
      ).rejects.toThrow(/Restore the exact previously signed attestation/);
      expect(network).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("does not send a public mirror row without a saved engine to this origin's engine", async () => {
    // A creator-market mirror has no saved engine. This origin can be another deployment.
    const mirror = market();
    delete mirror.oracle!.engineBaseUrl;
    mirror.oracle = {
      ...mirror.oracle!,
      attestationHex: artifact.attestationHex,
      attestationEventJson: artifact.eventJson,
      attestedOutcome: "YES",
    };
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(mirror);
    const publish = vi
      .spyOn(NDKEvent.prototype, "publish")
      .mockResolvedValue(new Set([{}]) as unknown as Awaited<ReturnType<NDKEvent["publish"]>>);
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    try {
      await expect(
        publishBrowserOracleOutcome(conditionId, "YES", undefined, ["wss://relay.example"], writer),
      ).rejects.toThrow(/engine/);
      expect(network).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      expect(fetchAnnouncement).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  describe("automatic retry of an interrupted signing", () => {
    async function interruptedChoice() {
      const writer = createCreatorMarketsStore(() => localStorage);
      await writer.getState().addCreatedMarket(market());
      await writer.getState().saveOraclePublication(conditionId, {
        binding,
        chosenOutcome: "YES",
        attestation: null,
        relayPublished: false,
        engineEvidence: null,
        explanationEventJson: null,
        explanationRelayPublished: false,
      });
      useSettingsStore.setState({
        nostrSignerMode: "nsec",
        nsecSecret: nip19.nsecEncode(fixtureOraclePrivateKey),
      });
      return writer;
    }
    const mintResult = async () => mintRecord({ status: "attested", winning_outcome: "NO" });
    const mintDown = async (): Promise<ConditionResolution> => {
      throw new Error("mint unavailable");
    };
    it.each([
      ["shows a result", mintResult],
      ["cannot be read", mintDown],
    ] as const)("does not sign the saved choice when the mint %s", async (_case, read) => {
      const writer = await interruptedChoice();
      // Signing starts by opening the private oracle core.
      const restore = vi.spyOn(wasm.Kormir, "restore").mockRejectedValue(new Error("signing"));
      const publish = vi.spyOn(NDKEvent.prototype, "publish");
      const network = vi.fn();
      vi.stubGlobal("fetch", network);
      try {
        await expect(
          publishBrowserOracleOutcome(
            conditionId,
            "YES",
            undefined,
            ["wss://relay.example"],
            writer,
            read,
          ),
        ).rejects.toBeInstanceOf(OracleFirstSigningRefusedError);
        expect(restore).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        expect(network).not.toHaveBeenCalled();
        const reader = createCreatorMarketsStore(() => localStorage);
        expect(
          (await reader.getState().readOraclePublication(conditionId))?.attestation,
        ).toBeNull();
        expect(reader.getState().markets[0]?.oracle?.publicationFailures).toEqual(["engine"]);
      } finally {
        restore.mockRestore();
        publish.mockRestore();
        vi.unstubAllGlobals();
      }
    });
    it("starts signing only after the mint shows no result", async () => {
      const writer = await interruptedChoice();
      const restore = vi.spyOn(wasm.Kormir, "restore").mockRejectedValue(new Error("signing"));
      const read = vi.fn(async (_conditionId: string) => mintRecord());
      try {
        await expect(
          publishBrowserOracleOutcome(
            conditionId,
            "YES",
            undefined,
            ["wss://relay.example"],
            writer,
            read,
          ),
        ).rejects.toThrow();
        expect(read).toHaveBeenCalledWith(conditionId);
        expect(restore).toHaveBeenCalledTimes(1);
        expect(read.mock.invocationCallOrder[0]).toBeLessThan(restore.mock.invocationCallOrder[0]!);
      } finally {
        restore.mockRestore();
      }
    });
  });
  describe("manual first-signing admission", () => {
    // The YES record holds verified signatures. The NO record has no signatures to verify.
    const result = (outcome: "YES" | "NO") =>
      outcome === "YES" ? recordedYes() : mintRecord({ status: "attested", winning_outcome: "NO" });
    it.each(["YES", "NO", "unavailable"] as const)(
      "refuses %s before saving a choice or draft, opening a signer, or publishing",
      async (observed) => {
        const retainedNsec = nip19.nsecEncode(fixtureOraclePrivateKey);
        useSettingsStore.setState({ nostrSignerMode: "nsec", nsecSecret: retainedNsec });
        const writer = createCreatorMarketsStore(() => localStorage);
        await writer.getState().addCreatedMarket(market());
        const draft = vi.spyOn(writer.getState(), "saveOracleExplanationDraft");
        const save = vi.spyOn(writer.getState(), "saveOraclePublication");
        const restore = vi.spyOn(wasm.Kormir, "restore");
        const publish = vi.spyOn(NDKEvent.prototype, "publish");
        const read = vi.fn(async () => {
          if (observed === "unavailable") throw new Error("mint unavailable");
          return result(observed);
        });
        try {
          await expect(
            publishBrowserOracleOutcome(
              conditionId,
              "YES",
              "New draft",
              ["wss://relay.example"],
              writer,
              read,
            ),
          ).rejects.toBeInstanceOf(OracleFirstSigningRefusedError);
          expect(read).toHaveBeenCalledWith(conditionId);
          // Compare as a boolean so a failure cannot print the retained private key.
          expect(useSettingsStore.getState().nsecSecret === retainedNsec).toBe(true);
          expect(useSettingsStore.getState().nostrSignerMode).toBe("nsec");
          expect(draft).not.toHaveBeenCalled();
          expect(save).not.toHaveBeenCalled();
          expect(restore).not.toHaveBeenCalled();
          expect(publish).not.toHaveBeenCalled();
          expect(await writer.getState().readOraclePublication(conditionId)).toBeNull();
        } finally {
          draft.mockRestore();
          save.mockRestore();
          restore.mockRestore();
          publish.mockRestore();
        }
      },
    );
    it("rechecks a result that arrived after the resolution dialog opened", async () => {
      const writer = createCreatorMarketsStore(() => localStorage);
      await writer.getState().addCreatedMarket(market());
      const read = vi
        .fn<OracleMintRecordReadPort>()
        .mockResolvedValueOnce(mintRecord())
        .mockResolvedValue(result("NO"));
      // The dialog's earlier public observation.
      expect((await read(conditionId)).state.status).toBe("pending");
      const restore = vi.spyOn(wasm.Kormir, "restore");
      try {
        await expect(
          publishBrowserOracleOutcome(conditionId, "YES", undefined, [], writer, read),
        ).rejects.toBeInstanceOf(OracleFirstSigningRefusedError);
        expect(read).toHaveBeenCalledTimes(2);
        expect(restore).not.toHaveBeenCalled();
        expect(await writer.getState().readOraclePublication(conditionId)).toBeNull();
      } finally {
        restore.mockRestore();
      }
    });
    it("permits manual signing only after a fresh empty result", async () => {
      const writer = createCreatorMarketsStore(() => localStorage);
      await writer.getState().addCreatedMarket(market());
      useSettingsStore.setState({
        nostrSignerMode: "nsec",
        nsecSecret: nip19.nsecEncode(fixtureOraclePrivateKey),
      });
      const read = vi.fn(async (_id: string) => mintRecord({ status: "pending" }));
      const restore = vi
        .spyOn(wasm.Kormir, "restore")
        .mockRejectedValue(new Error("signing reached"));
      try {
        await expect(
          publishBrowserOracleOutcome(conditionId, "YES", undefined, [], writer, read),
        ).rejects.toThrow();
        expect(read).toHaveBeenCalledWith(conditionId);
        expect(restore).toHaveBeenCalledTimes(1);
        expect(read.mock.invocationCallOrder[0]).toBeLessThan(restore.mock.invocationCallOrder[0]!);
      } finally {
        restore.mockRestore();
      }
    });
    it("retries an exact signed artifact even when the mint cannot be read", async () => {
      const writer = createCreatorMarketsStore(() => localStorage);
      await writer.getState().addCreatedMarket(market());
      await writer.getState().saveOraclePublication(conditionId, {
        binding,
        chosenOutcome: "YES",
        attestation: artifact,
        relayPublished: false,
        engineEvidence: null,
        explanationEventJson: null,
        explanationRelayPublished: false,
      });
      const read = vi.fn(async (): Promise<ConditionResolution> => {
        throw new Error("mint unavailable");
      });
      const restore = vi.spyOn(wasm.Kormir, "restore");
      const publish = vi
        .spyOn(NDKEvent.prototype, "publish")
        .mockResolvedValue(new Set([{}]) as unknown as Awaited<ReturnType<NDKEvent["publish"]>>);
      const network = vi.fn(async () => {
        throw new Error("engine unavailable");
      });
      vi.stubGlobal("fetch", network);
      try {
        const retried = await publishBrowserOracleOutcome(
          conditionId,
          "YES",
          undefined,
          ["wss://relay.example"],
          writer,
          read,
        );
        expect(retried.record.attestation).toEqual(artifact);
        expect(retried.failures).toEqual(["engine"]);
        expect((await retried.completed).failures).toEqual(["engine"]);
        expect(restore).not.toHaveBeenCalled();
        expect(publish).toHaveBeenCalledTimes(1);
      } finally {
        restore.mockRestore();
        publish.mockRestore();
        vi.unstubAllGlobals();
      }
    });
  });
  it("refuses the actual browser adapter before recovery or delivery when startup storage is unavailable", async () => {
    const store = createCreatorMarketsStore(() => {
      throw new Error("unavailable");
    });
    store.setState({ markets: [market()] });
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    try {
      await expect(
        publishBrowserOracleOutcome(conditionId, "YES", undefined, ["wss://relay.example"], store),
      ).rejects.toThrow(/storage/);
      expect(fetchAnnouncement).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("validates the real signed public mirror and discards only an invalid optional companion", async () => {
    const publicRecord = market();
    publicRecord.oracle = {
      ...publicRecord.oracle!,
      attestedOutcome: "YES",
      attestationHex: artifact.attestationHex,
      attestationEventJson: artifact.eventJson,
      explanationEventJson: "invalid",
    };
    const event = finalizeEvent(
      {
        kind: CREATOR_MARKETS_KIND,
        created_at: 1700000002,
        content: JSON.stringify({ markets: [publicRecord] }),
        tags: [["d", CREATOR_MARKETS_D_TAG]],
      },
      hexToBytes("11".repeat(32)),
    );
    fetchAnnouncement.mockResolvedValue(new NDKEvent(undefined, event));
    const received = await fetchNip78CreatorMarkets(fixture.oraclePubkey, {
      relays: ["wss://relay.example"],
    });
    expect(received).toHaveLength(1);
    expect(received?.[0]?.oracle?.attestationEventJson).toBe(artifact.eventJson);
    expect(received?.[0]?.oracle?.explanationEventJson).toBeUndefined();
    expect(received?.[0]?.oracle?.chosenOutcome).toBeUndefined();
    fetchAnnouncement.mockResolvedValue(new NDKEvent(undefined, { ...event, content: "changed" }));
    await expect(
      fetchNip78CreatorMarkets(fixture.oraclePubkey, { relays: ["wss://relay.example"] }),
    ).resolves.toBeNull();
  });
  it("browser adapter reconciles a lost engine response by the mint record, starts the terminal backup, and cold-retries exact89 without a signer", async () => {
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(market());
    await writer.getState().saveOraclePublication(conditionId, {
      binding,
      chosenOutcome: "YES",
      attestation: artifact,
      relayPublished: false,
      engineEvidence: null,
      explanationEventJson: null,
      explanationRelayPublished: false,
    });
    const publish = vi
      .spyOn(NDKEvent.prototype, "publish")
      .mockRejectedValueOnce(new Error("relay down"));
    const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      throw new Error("lost POST response");
    });
    vi.stubGlobal("fetch", network);
    try {
      const first = await publishBrowserOracleOutcome(
        conditionId,
        "YES",
        undefined,
        ["wss://relay.example"],
        writer,
        async () => recordedYes(),
      );
      // The close ends at the mint record. The failed relay copy is saved after it.
      expect(first.failures).toEqual([]);
      expect(first.record.engineEvidence).not.toBeNull();
      expect((await first.completed).failures).toEqual(["relay"]);
      // A mint record of the saved signature makes the result public. The relay copy is optional.
      expect(requestBrowserOracleBackup).toHaveBeenCalledWith(conditionId, { store: writer });
      expect(network).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(network.mock.calls[0]?.[1]?.body))).toEqual(
        oracleEventToWire(artifact.eventJson),
      );
      publish.mockResolvedValueOnce(
        new Set([{}]) as unknown as Awaited<ReturnType<NDKEvent["publish"]>>,
      );
      const reader = createCreatorMarketsStore(() => localStorage);
      const resumed = await publishBrowserOracleOutcome(
        conditionId,
        "YES",
        undefined,
        ["wss://relay.example"],
        reader,
        async () => recordedYes(),
      );
      expect(resumed.failures).toEqual([]);
      expect((await resumed.completed).failures).toEqual([]);
      expect(requestBrowserOracleBackup).toHaveBeenLastCalledWith(conditionId, { store: reader });
      expect(network).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledTimes(2);
      expect((await reader.getState().readOraclePublication(conditionId))?.attestation).toEqual(
        artifact,
      );
    } finally {
      publish.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["another outcome", () => mintRecord({ status: "attested", winning_outcome: "NO" })],
    ["no result", () => mintRecord({ status: "pending" })],
  ] as const)(
    "does not publish when the engine answers a conflict and the mint record shows %s",
    async (_case, record) => {
      const writer = createCreatorMarketsStore(() => localStorage);
      await writer.getState().addCreatedMarket(market());
      await writer.getState().saveOraclePublication(conditionId, {
        binding,
        chosenOutcome: "YES",
        attestation: artifact,
        relayPublished: true,
        engineEvidence: null,
        explanationEventJson: null,
        explanationRelayPublished: false,
      });
      const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json(
          { type: "/errors/oracle-attestation-conflict", status: 409 },
          { status: 409 },
        ),
      );
      const read = vi.fn(async (_id: string) => record());
      vi.stubGlobal("fetch", network);
      try {
        const result = await publishBrowserOracleOutcome(
          conditionId,
          "YES",
          undefined,
          ["wss://relay.example"],
          writer,
          read,
        );
        expect(result.failures).toEqual(["engine"]);
        expect(result.record.engineEvidence).toBeNull();
        expect(network).toHaveBeenCalledTimes(1);
        // The mint record, not the HTTP status, decides publication.
        expect(read).toHaveBeenCalledWith(conditionId);
        expect(network.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]!);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("ends delivery when the verified mint record holds another outcome", async () => {
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(market());
    await writer.getState().saveOraclePublication(conditionId, {
      binding,
      chosenOutcome: "YES",
      attestation: artifact,
      relayPublished: true,
      engineEvidence: null,
      explanationEventJson: null,
      explanationRelayPublished: false,
    });
    // The adapter decides from the verified state. The SDK tests verify the signatures.
    const recordedNo = (): ConditionResolution => ({
      ...mintRecord(),
      state: { status: "resolved", attestedOutcome: "NO", oracleWitness: { oracle_sigs: [] } },
    });
    const network = vi.fn(async () =>
      Response.json({ type: "/errors/oracle-attestation-conflict", status: 409 }, { status: 409 }),
    );
    vi.stubGlobal("fetch", network);
    try {
      const result = await publishBrowserOracleOutcome(
        conditionId,
        "YES",
        undefined,
        ["wss://relay.example"],
        writer,
        async () => recordedNo(),
      );
      expect(result.failures).toEqual(["conflict"]);
      expect(result.record.engineEvidence).toBeNull();
      const owner = await writer.getState().readOracleOwner(conditionId);
      if (owner?.kind !== "created") throw new Error("Created oracle owner required.");
      expect(owner.market.oracle?.publicationFailures).toEqual(["conflict"]);
      expect(oraclePublicationState(result.record, ["conflict"])).toBe("conflict");
      // A later wake does not send the saved event again.
      expect(browserOraclePublicationRetry(owner, null)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries exact resolution after optional companion preparation failed without requiring a signer", async () => {
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(market());
    await writer.getState().saveOracleExplanationDraft(conditionId, "Original public explanation.");
    const oracleSign = vi.fn(async () => artifact);
    const evidence = await verifyRetainedOracleAttestation(binding, "YES", artifact);
    const relay = vi.fn(async (json: string) => ({ eventId: JSON.parse(json).id as string }));
    const ports = {
      store: creatorOraclePublicationStore(writer),
      prepareAttestation: oracleSign,
      verifyAttestation: verifyRetainedOracleAttestation,
      publishRelay: relay,
      submitEngine: async () => evidence,
      prepareExplanation: async () => {
        throw new Error("companion preparation interrupted");
      },
    };
    const first = await publishOracleOutcome(ports, binding, "YES", "Original public explanation.");
    expect(first.failures).toEqual(["explanation-preparation"]);
    useSettingsStore.setState({ nostrSignerMode: "none", nsecSecret: null });
    const reader = createCreatorMarketsStore(() => localStorage);
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const publish = vi
      .spyOn(NDKEvent.prototype, "publish")
      .mockResolvedValue(new Set([{}]) as unknown as Awaited<ReturnType<NDKEvent["publish"]>>);
    try {
      const resumed = await publishBrowserOracleOutcome(
        conditionId,
        "YES",
        "Changed input must not replace draft",
        ["wss://relay.example"],
        reader,
      );
      expect(resumed.failures).toEqual([]);
      expect(resumed.record.attestation).toEqual(artifact);
      expect(resumed.record.explanationEventJson).toBeNull();
      expect(await reader.getState().readOracleExplanationDraft(conditionId)).toBe(
        "Original public explanation.",
      );
      const json = resumed.record.explanationEventJson;
      await publishBrowserOracleOutcome(
        conditionId,
        "YES",
        undefined,
        ["wss://relay.example"],
        createCreatorMarketsStore(() => localStorage),
      );
      expect(
        (await reader.getState().readOraclePublication(conditionId))?.explanationEventJson,
      ).toBe(json);
      expect(oracleSign).toHaveBeenCalledTimes(1);
      expect(publish).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("cold-reads the exact saved event and retries only the unconfirmed destination", async () => {
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(market());
    const prepare = vi.fn(async () => {
      const saved = JSON.parse(localStorage.getItem("bitcaster-creator-markets")!).state.markets[0]
        .oracle;
      expect(saved.chosenOutcome).toBe("YES");
      expect(saved.attestationEventJson).toBeUndefined();
      return artifact;
    });
    const relay = vi.fn(async () => ({
      eventId: readSignedOracleEvent(artifact.eventJson, 89).id,
    }));
    const engine = vi.fn(async () => {
      throw new Error("network unavailable");
    });
    const base = {
      prepareAttestation: prepare,
      verifyAttestation: verifyRetainedOracleAttestation,
      publishRelay: relay,
      submitEngine: engine,
      prepareExplanation: vi.fn(),
    };
    const first = await publishOracleOutcome(
      { ...base, store: creatorOraclePublicationStore(writer) },
      binding,
      "YES",
    );
    expect(first.failures).toEqual(["engine"]);
    expect(first.record.relayPublished).toBe(true);
    const reader = createCreatorMarketsStore(() => localStorage);
    const recovered = await reader.getState().readOraclePublication(conditionId);
    expect(recovered?.attestation).toEqual(artifact);
    const evidence = await verifyRetainedOracleAttestation(binding, "YES", artifact);
    const resumedEngine = vi.fn(async (_binding: typeof binding, _json: string) => evidence);
    const resumed = await retryOraclePublication(
      {
        ...base,
        store: creatorOraclePublicationStore(reader),
        submitEngine: resumedEngine,
      },
      binding,
    );
    expect(resumed.failures).toEqual([]);
    expect(resumed.record.engineEvidence).toEqual(evidence);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(relay).toHaveBeenCalledTimes(1);
    expect(resumedEngine.mock.calls[0]?.[1]).toBe(artifact.eventJson);
    await expect(
      publishOracleOutcome(
        { ...base, store: creatorOraclePublicationStore(reader) },
        binding,
        "NO",
      ),
    ).rejects.toThrow();
  });

  it("attempts the engine despite relay and optional explanation failure", async () => {
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(market());
    const evidence = await verifyRetainedOracleAttestation(binding, "YES", artifact);
    const engine = vi.fn(async () => evidence);
    const result = await publishOracleOutcome(
      {
        store: creatorOraclePublicationStore(writer),
        prepareAttestation: async () => artifact,
        verifyAttestation: verifyRetainedOracleAttestation,
        publishRelay: async () => {
          throw new Error("relay down");
        },
        submitEngine: engine,
        prepareExplanation: async () => {
          throw new Error("companion failure");
        },
      },
      binding,
      "YES",
      "optional public text",
    );
    expect(result.failures).toEqual(["explanation-preparation", "relay"]);
    expect(engine).toHaveBeenCalledTimes(1);
    expect(result.record.engineEvidence).toEqual(evidence);
  });

  it.each(["startup getter", "choice write", "signed-event write"])(
    "fails closed on %s failure before external delivery",
    async (failure) => {
      const prepare = vi.fn(async () => artifact);
      const relay = vi.fn();
      const engine = vi.fn();
      let writes = 0;
      const storage = {
        getItem: (key: string) => localStorage.getItem(key),
        removeItem: (key: string) => localStorage.removeItem(key),
        setItem(key: string, value: string) {
          writes++;
          if (writes === (failure === "signed-event write" ? 3 : 2))
            throw new Error("storage refused");
          localStorage.setItem(key, value);
        },
      };
      const store = createCreatorMarketsStore(() => {
        if (failure === "startup getter") throw new Error("storage unavailable");
        return storage;
      });
      if (failure === "startup getter") store.setState({ markets: [market()] });
      else await store.getState().addCreatedMarket(market());
      await expect(
        publishOracleOutcome(
          {
            store: creatorOraclePublicationStore(store),
            prepareAttestation: prepare,
            verifyAttestation: verifyRetainedOracleAttestation,
            publishRelay: relay,
            submitEngine: engine,
            prepareExplanation: vi.fn(),
          },
          binding,
          "YES",
        ),
      ).rejects.toThrow();
      expect(prepare).toHaveBeenCalledTimes(failure === "signed-event write" ? 1 : 0);
      expect(relay).not.toHaveBeenCalled();
      expect(engine).not.toHaveBeenCalled();
    },
  );

  it("publishes a strict public projection and preserves local immutable recovery on merge", () => {
    const local = market();
    local.oracle = {
      ...local.oracle!,
      chosenOutcome: "YES",
      chosenAt: "private",
      explanationDraft: "private draft",
      publicationFailures: ["engine"],
      relayPublished: true,
      engineBaseUrl: "https://private.example",
    };
    const projected = publicCreatorMarket(local);
    expect(JSON.stringify(projected)).not.toMatch(
      /private|chosenOutcome|publicationFailures|relayPublished|engineBaseUrl/,
    );
    const remote = {
      ...market(),
      createdAt: "2099-01-01T00:00:00Z",
      oracle: { ...market().oracle!, outcomes: ["A", "B"] },
    };
    expect(mergeCreatorMarket(local, remote).oracle).toEqual(local.oracle);
  });
});

/** A promise that the test settles. */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("close at the mint record", () => {
  const relayAck = new Set([{}]) as unknown as Awaited<ReturnType<NDKEvent["publish"]>>;
  /** A mint record that holds another outcome. */
  const recordedNo = (): ConditionResolution => ({
    ...mintRecord(),
    state: { status: "resolved", attestedOutcome: "NO", oracleWitness: { oracle_sigs: [] } },
  });

  async function savedSignedResult() {
    const writer = createCreatorMarketsStore(() => localStorage);
    await writer.getState().addCreatedMarket(market());
    await writer.getState().saveOraclePublication(conditionId, {
      binding,
      chosenOutcome: "YES",
      attestation: artifact,
      relayPublished: false,
      engineEvidence: null,
      explanationEventJson: null,
      explanationRelayPublished: false,
    });
    return writer;
  }

  /** Each relay copy waits until the test settles it. */
  function heldRelays() {
    const slots: { started: ReturnType<typeof deferred>; copy: ReturnType<typeof deferred> }[] = [];
    const slot = (index: number) => (slots[index] ??= { started: deferred(), copy: deferred() });
    let calls = 0;
    const publish = vi.spyOn(NDKEvent.prototype, "publish").mockImplementation(async () => {
      const current = slot(calls++);
      current.started.resolve();
      await current.copy.promise;
      return relayAck;
    });
    onTestFinished(() => {
      for (const current of slots) current.copy.resolve();
      publish.mockRestore();
      vi.unstubAllGlobals();
    });
    return {
      /** Wait until relay copy `index` starts. Return its settlement. */
      async copy(index: number) {
        const current = slot(index);
        await current.started.promise;
        return current.copy;
      },
    };
  }

  async function savedFailures(store: ReturnType<typeof createCreatorMarketsStore>) {
    const owner = await store.getState().readOracleOwner(conditionId);
    if (owner?.kind !== "created") throw new Error("Created oracle owner required.");
    return owner.market.oracle?.publicationFailures;
  }

  it.each([
    ["acknowledges", [] as string[]],
    ["fails", ["relay"]],
  ] as const)(
    "ends the close at the mint record while the relay copy waits, then saves that the copy %s",
    async (relayResult, failures) => {
      const writer = await savedSignedResult();
      const relays = heldRelays();
      const network = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({}),
      );
      vi.stubGlobal("fetch", network);
      const closed = await publishBrowserOracleOutcome(
        conditionId,
        "YES",
        undefined,
        ["wss://relay.example"],
        writer,
        async () => recordedYes(),
      );
      expect(closed.failures).toEqual([]);
      expect(closed.record.engineEvidence).not.toBeNull();
      expect(closed.record.relayPublished).toBe(false);
      expect(await savedFailures(writer)).toEqual([]);
      // The verified mint record makes the result public, so the terminal backup starts now.
      expect(requestBrowserOracleBackup).toHaveBeenCalledTimes(1);
      const copy = await relays.copy(0);
      if (relayResult === "acknowledges") copy.resolve();
      else copy.reject(new Error("relay down"));
      const completed = await closed.completed;
      expect(completed.failures).toEqual(failures);
      expect(completed.record.relayPublished).toBe(relayResult === "acknowledges");
      expect(completed.record.engineEvidence).toEqual(closed.record.engineEvidence);
      expect(await savedFailures(writer)).toEqual(failures);
      const saved = await writer.getState().readOraclePublication(conditionId);
      expect(saved?.relayPublished).toBe(relayResult === "acknowledges");
      expect(saved?.engineEvidence).toEqual(closed.record.engineEvidence);
      expect(requestBrowserOracleBackup).toHaveBeenCalledTimes(1);
      expect(network).toHaveBeenCalledTimes(1);
    },
  );

  it("starts the terminal backup when a late relay copy makes the result public", async () => {
    const writer = await savedSignedResult();
    const relays = heldRelays();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("engine unavailable");
      }),
    );
    const closed = await publishBrowserOracleOutcome(
      conditionId,
      "YES",
      undefined,
      ["wss://relay.example"],
      writer,
      async () => mintRecord(),
    );
    expect(closed.failures).toEqual(["engine"]);
    expect(await savedFailures(writer)).toEqual(["engine"]);
    expect(requestBrowserOracleBackup).not.toHaveBeenCalled();
    (await relays.copy(0)).resolve();
    const completed = await closed.completed;
    expect(completed.failures).toEqual(["engine"]);
    expect(completed.record.relayPublished).toBe(true);
    expect(await savedFailures(writer)).toEqual(["engine"]);
    expect(requestBrowserOracleBackup).toHaveBeenCalledTimes(1);
    expect(requestBrowserOracleBackup).toHaveBeenCalledWith(conditionId, { store: writer });
  });

  it("keeps the failures of a later attempt when an earlier relay copy ends", async () => {
    const writer = await savedSignedResult();
    const relays = heldRelays();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("engine unavailable");
      }),
    );
    const earlier = await publishBrowserOracleOutcome(
      conditionId,
      "YES",
      undefined,
      ["wss://relay.example"],
      writer,
      async () => mintRecord(),
    );
    expect(earlier.failures).toEqual(["engine"]);
    const pending = publishBrowserOracleOutcome(
      conditionId,
      "YES",
      undefined,
      ["wss://relay.example"],
      writer,
      async () => recordedNo(),
    );
    (await relays.copy(1)).resolve();
    const later = await pending;
    expect(later.failures).toEqual(["conflict"]);
    expect((await later.completed).failures).toEqual(["conflict"]);
    expect(await savedFailures(writer)).toEqual(["conflict"]);
    (await relays.copy(0)).reject(new Error("relay down"));
    expect((await earlier.completed).failures).toEqual(["relay", "engine"]);
    // The later attempt read the mint record last. Its saved failures stay.
    expect(await savedFailures(writer)).toEqual(["conflict"]);
  });

  it("rejects a stopped close only after its started relay copy settles", async () => {
    const writer = await savedSignedResult();
    const relays = heldRelays();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
    const readStarted = deferred();
    const readHeld = deferred();
    let stopped = false;
    const pending = publishBrowserOracleOutcome(
      conditionId,
      "YES",
      undefined,
      ["wss://relay.example"],
      writer,
      async () => {
        readStarted.resolve();
        await readHeld.promise;
        return recordedYes();
      },
      {
        requireCurrent: () => {
          if (stopped) throw new Error("The close stopped.");
        },
      },
    );
    pending.catch(() => undefined);
    const copy = await relays.copy(0);
    await readStarted.promise;
    stopped = true;
    readHeld.resolve();
    copy.resolve();
    await expect(pending).rejects.toThrow("The close stopped.");
    // The acknowledged copy is saved before the close rejects. No stage runs after it.
    const saved = await writer.getState().readOraclePublication(conditionId);
    expect(saved?.relayPublished).toBe(true);
    expect(saved?.engineEvidence).toBeNull();
    expect(requestBrowserOracleBackup).not.toHaveBeenCalled();
  });

  it("does not write the saved announcement again before the close", async () => {
    const writer = await savedSignedResult();
    const retain = vi.fn(writer.getState().retainOraclePreparation);
    writer.setState({ retainOraclePreparation: retain });
    const publish = vi.spyOn(NDKEvent.prototype, "publish").mockResolvedValue(relayAck);
    onTestFinished(() => {
      publish.mockRestore();
      vi.unstubAllGlobals();
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
    const closed = await publishBrowserOracleOutcome(
      conditionId,
      "YES",
      undefined,
      ["wss://relay.example"],
      writer,
      async () => recordedYes(),
    );
    expect(closed.failures).toEqual([]);
    expect(retain).not.toHaveBeenCalled();
    expect(fetchAnnouncement).not.toHaveBeenCalled();
  });
});
