import { secp256k1 } from "@noble/curves/secp256k1.js";
import { bytesToHex } from "@noble/curves/utils.js";
import {
  createBlindSignature,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveKeysetId,
  hashToCurve,
  pointFromHex,
  type CounterSource,
  type MintKeys,
  type OutputData,
  type Proof,
} from "@cashu/cashu-ts";
import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from "../../../../../bitcaster-client-sdk/test/support/mintDenominationKeys";
import { deriveRootCtfOutcomeCollectionId } from "@bitcaster/client-sdk/durableCtfRangeOperation";
import { BROWSER_D4_CONDITION } from "../../../test/browserD4OracleFixture";
import { readPreparedDurableCtfRedeemRequest } from "@bitcaster/client-sdk/ctfRedeem";
import { assertDurableCustodyMintOperationAuthority } from "@bitcaster/client-sdk/durableCustodyMintResult";
import { createBrowserProofBackupAuthorityRow } from "../../../stores/browser-proof-backup-authority";
import {
  BrowserDurableCustodyAdapter,
  createBrowserCustodyProofRow,
} from "../../../stores/durable-custody-db";
import {
  BrowserWalletCounterDexieStore,
  BrowserWalletCounterSource,
} from "../../../stores/browser-wallet-counter-db";
import type { BrowserCustodyConditionalKeysetAuthority } from "../../../stores/durable-custody-types";
import { BitcasterDB } from "../../../stores/proof-db";
import { activeBrowserWalletScopeId, browserWalletDatabaseName } from "../../browserWalletProfile";
import { browserWalletScope } from "../../browserCtfRangeOrderSource";
import {
  bindBrowserCanonicalCtfRedeemLeg,
  type BrowserCanonicalCtfRedeemBindingInput,
} from "../../browserCtfRedeemCoordinator";
import {
  readBrowserCanonicalCtfRedeemLegs,
  type BrowserCtfRedeemLeg,
} from "../../browserCtfRedeemSelection";

export const MINT = "https://mint.example";
export const CONDITION = BROWSER_D4_CONDITION;
export const OUTCOME = "Alpha";
export const OUTCOME_ID = deriveRootCtfOutcomeCollectionId({
  conditionId: CONDITION,
  outcomeCollection: OUTCOME,
});
export const SEED = new Uint8Array(64).fill(7);
export const INPUT_Y = hashToCurve(new TextEncoder().encode("ctf-input")).toHex(true);
export const MINT_PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 1]);
export const MINT_PUBLIC_KEY = bytesToHex(secp256k1.getPublicKey(MINT_PRIVATE_KEY, true));
export const KEYS = { "1": MINT_PUBLIC_KEY };
export const CONDITIONAL_KEYSET_ID = deriveConditionalKeysetId({
  keys: KEYS,
  unit: "msat",
  input_fee_ppk: 0,
  conditionId: CONDITION,
  outcomeCollectionId: OUTCOME_ID,
});
export function conditionalKeysetIdFor(index: number): string {
  return deriveConditionalKeysetId({
    keys: KEYS,
    unit: "msat",
    input_fee_ppk: index,
    conditionId: CONDITION,
    outcomeCollectionId: OUTCOME_ID,
  });
}
export const REGULAR_KEYSET: MintKeys = {
  id: deriveKeysetId(KEYS, { unit: "msat", input_fee_ppk: 0, versionByte: 1 }),
  unit: "msat",
  active: true,
  keys: KEYS,
  input_fee_ppk: 0,
};

/** A payout keyset with more denominations, so that a large payout has few outputs. */
const PAYOUT_KEYS = mintDenominationKeys(
  MINT_PRIVATE_KEY,
  Array.from({ length: 11 }, (_, power) => String(2 ** power)),
);
export const PAYOUT_KEYSET: MintKeys = {
  id: deriveKeysetId(PAYOUT_KEYS, { unit: "msat", input_fee_ppk: 0, versionByte: 1 }),
  unit: "msat",
  active: true,
  keys: PAYOUT_KEYS,
  input_fee_ppk: 0,
};

export const immediateLockManager = {
  request: (async (_name: string, _options: LockOptions, action: LockGrantedCallback<unknown>) =>
    action(null)) as LockManager["request"],
};

export interface BrowserCtfRedeemFixture {
  readonly database: BitcasterDB;
  readonly adapter: BrowserDurableCustodyAdapter;
  readonly seed: Uint8Array;
  readonly scope: ReturnType<typeof browserWalletScope>;
  readonly proof: Awaited<ReturnType<typeof createBrowserCustodyProofRow>>;
  readonly proofs: readonly Awaited<ReturnType<typeof createBrowserCustodyProofRow>>[];
  readonly legs: readonly BrowserCtfRedeemLeg[];
  readonly counters: CounterSource;
  readonly counterStore: BrowserWalletCounterDexieStore;
  readonly owner: Awaited<ReturnType<BrowserDurableCustodyAdapter["claimScope"]>>;
  readonly bind: () => ReturnType<typeof bindBrowserCanonicalCtfRedeemLeg>;
  readonly bindLeg: (
    leg: BrowserCtfRedeemLeg,
  ) => ReturnType<typeof bindBrowserCanonicalCtfRedeemLeg>;
}

const fixtureDatabases: BitcasterDB[] = [];

export async function fixture(
  input: {
    readonly keyset?: BrowserCustodyConditionalKeysetAuthority;
    readonly amounts?: readonly number[];
    readonly counterSource?: "memory" | "browser";
    readonly databaseName?: string;
    readonly seed?: Uint8Array;
    /** Put every proof in one keyset. Without it each proof has its own keyset. */
    readonly oneKeyset?: boolean;
  } = {},
): Promise<BrowserCtfRedeemFixture> {
  const conditionId = input.keyset?.conditionId ?? CONDITION;
  const outcomeCollection = input.keyset?.outcomeCollection ?? OUTCOME;
  const amounts = input.amounts ?? [1];
  const seed = input.seed ?? SEED;
  const scope = browserWalletScope(seed);
  const database = new BitcasterDB(input.databaseName ?? browserWalletDatabaseName(scope.scopeId));
  fixtureDatabases.push(database);
  const proofs = amounts.map((amount, index) =>
    createBrowserCustodyProofRow({
      scopeId: scope.scopeId,
      normalizedMint: MINT,
      unit: "msat",
      proof: {
        id: input.keyset?.keysetId ?? conditionalKeysetIdFor(input.oneKeyset === true ? 0 : index),
        amount: amount as never,
        secret: index === 0 ? "ctf-input" : `ctf-input-${index}`,
        C: MINT_PUBLIC_KEY,
      },
      asset: { kind: "conditional", conditionId, outcomeCollection },
      receivedAtMs: 1,
    }),
  );
  for (const proof of proofs) {
    await database.custodyProofs.put(proof);
    await database.custodyProofBackupAuthorities.put(
      createBrowserProofBackupAuthorityRow(proof, 2, null, "ctf-receive"),
    );
  }
  if (input.keyset) {
    await database.custodyConditionalKeysets.put({ ...input.keyset, scopeId: scope.scopeId });
  } else {
    for (const [index] of (input.oneKeyset === true ? [1] : amounts).entries()) {
      await database.custodyConditionalKeysets.put({
        schemaVersion: 1,
        scopeId: scope.scopeId,
        normalizedMint: MINT,
        unit: "msat",
        keysetId: conditionalKeysetIdFor(index),
        denominationPublicKeys: KEYS,
        inputFeePpk: index,
        conditionId,
        outcomeCollection,
        outcomeCollectionId: OUTCOME_ID,
        registeredAtUnixSeconds: 0,
        finalExpiryUnixSeconds: null,
        curve: "secp256k1",
      });
    }
  }
  const adapter = new BrowserDurableCustodyAdapter(database);
  const owner = await adapter.claimScope(scope, {
    incarnationId: "ctf-redeem-test",
    observedAtMs: 3,
    leaseExpiresAtMs: 100_000,
  });
  const legs: BrowserCtfRedeemLeg[] = [];
  for await (const leg of readBrowserCanonicalCtfRedeemLegs({
    scopeId: scope.scopeId,
    mintUrl: MINT,
    conditionId,
    outcomeCollection,
    database,
  })) {
    legs.push(leg);
  }
  if (legs.length === 0) throw new Error("CTF redeem test leg is missing");
  const profile = {
    database,
    scopeId: scope.scopeId,
    ...(input.counterSource === "browser"
      ? { isCurrentProfile: () => activeBrowserWalletScopeId() === scope.scopeId }
      : {}),
  };
  const counterStore = new BrowserWalletCounterDexieStore(profile);
  const counters = new BrowserWalletCounterSource(profile, { mintUrl: MINT, unit: "msat" });
  if (input.counterSource !== "browser") {
    await counterStore.restoreInContext(
      { mintUrl: MINT, unit: "msat" },
      REGULAR_KEYSET.id,
      0,
      false,
      () => undefined,
    );
    await counterStore.restoreInContext(
      { mintUrl: MINT, unit: "msat" },
      PAYOUT_KEYSET.id,
      0,
      false,
      () => undefined,
    );
  }
  const bindInput = (leg: BrowserCtfRedeemLeg): BrowserCanonicalCtfRedeemBindingInput => ({
    seed,
    mintUrl: MINT,
    conditionId,
    outcomeCollection,
    oracleWitness: '{"oracle_sig":"test"}',
    leg,
    regularKeyset: REGULAR_KEYSET,
    counterStore,
    database,
    adapter,
    owner,
    lockManager: immediateLockManager,
  });
  return {
    database,
    adapter,
    seed,
    scope,
    proof: proofs[0]!,
    proofs,
    legs,
    counters,
    counterStore,
    owner,
    bind: () => bindBrowserCanonicalCtfRedeemLeg(bindInput(legs[0]!)),
    bindLeg: (leg) => bindBrowserCanonicalCtfRedeemLeg(bindInput(leg)),
  };
}

export async function signedPayout(
  adapter: BrowserDurableCustodyAdapter,
  scope: ReturnType<typeof browserWalletScope>,
  operationId: string,
): Promise<Proof[]> {
  const snapshot = await adapter.readOperationSnapshot(scope, operationId);
  if (!snapshot) throw new Error("CTF redeem test operation is missing");
  const exactAuthority = snapshot.artifacts.find(
    ({ reference }) =>
      reference.artifactId ===
      snapshot.record.operation.privateMaterial.exactPrivateMaterial.artifactId,
  )?.artifact;
  if (!exactAuthority) throw new Error("CTF redeem test authority is missing");
  const authority = assertDurableCustodyMintOperationAuthority(snapshot.record, exactAuthority);
  return readPreparedDurableCtfRedeemRequest({
    operation: authority.operation,
    seed: SEED,
    regularKeyset: REGULAR_KEYSET,
  }).outputs.map(signOutput);
}

export function signOutputs(outputs: readonly OutputData[]): Proof[] {
  return outputs.map(signOutput);
}

function signOutput(output: OutputData): Proof {
  const signature = createBlindSignature(
    pointFromHex(output.blindedMessage.B_),
    MINT_PRIVATE_KEY,
    output.blindedMessage.id,
  );
  const dleq = createDLEQProof(pointFromHex(output.blindedMessage.B_), MINT_PRIVATE_KEY);
  return output.toProof(
    {
      id: signature.id,
      amount: output.blindedMessage.amount,
      C_: signature.C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    },
    REGULAR_KEYSET,
  );
}

export function signPayoutOutputs(outputs: readonly OutputData[]): Proof[] {
  return outputs.map((output) => {
    const key = mintDenominationPrivateKey(
      MINT_PRIVATE_KEY,
      output.blindedMessage.amount.toString(),
    );
    const point = pointFromHex(output.blindedMessage.B_);
    const dleq = createDLEQProof(point, key);
    return output.toProof(
      {
        id: PAYOUT_KEYSET.id,
        amount: output.blindedMessage.amount,
        C_: createBlindSignature(point, key, PAYOUT_KEYSET.id).C_.toHex(true),
        dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
      },
      PAYOUT_KEYSET,
    );
  });
}

export async function disposeFixtures(): Promise<void> {
  for (const database of fixtureDatabases.splice(0)) await database.delete();
}
