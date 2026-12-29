import {
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveKeysetId,
  hashToCurve,
  pointFromHex,
} from "@cashu/cashu-ts";
import { bytesToHex } from "@noble/curves/utils.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { deriveRootCtfOutcomeCollectionId } from "@bitcaster/client-sdk/durableCtfRangeOperation";
import {
  deriveRecoveryIndexKeys,
  sealRecoveryIndexDocument,
  type RecoveryIndexEntry,
} from "@bitcaster/client-sdk/recoveryIndexDocument";
import {
  createRecoveryIndexEngineStore,
  RECOVERY_INDEX_REALMS,
} from "@bitcaster/client-sdk/recoveryIndexEngine";
import { RecoveryIndexFakeEngine } from "../../../bitcaster-client-sdk/test/support/recoveryIndexFakeEngine";
import { toSeed } from "@/lib/bip39";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { db } from "@/stores/proof-db";

// A fake mint at the HTTP boundary for the seed restore tests (ADR-039,
// amendment 2026-11-09). It signs deterministic NUT-13 outputs of one seed and
// lists conditional keysets only on the NUT-CTF endpoint, as the production
// mint does. The app origin serves the engine recovery index (the SDK fake
// engine, which checks each request signature) and the public market
// catalogue. Other engine routes answer 404.

export const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
export const SEED = toSeed(MNEMONIC.split(/\s+/));
export const MINT_URL = "https://mint.example";
export const APP_ORIGIN = "https://app.example";
const RECOVERY_INDEX_REALM = RECOVERY_INDEX_REALMS.local;

/** The recovery index entry of a fake keyset. */
export function indexEntry(keyset: FakeKeyset): RecoveryIndexEntry {
  return keyset.conditional === undefined
    ? { kind: "regular", mintUrl: MINT_URL, keysetId: keyset.id }
    : {
        kind: "conditional",
        mintUrl: MINT_URL,
        keysetId: keyset.id,
        conditionId: keyset.conditional.conditionId,
        outcomeCollectionId: keyset.conditional.outcomeCollectionId,
      };
}

export interface FakeKeyset {
  readonly id: string;
  readonly active: boolean;
  readonly unit: string;
  readonly keys: Record<string, string>;
  readonly privateKeys: ReadonlyMap<number, Uint8Array>;
  readonly inputFeePpk?: number;
  readonly conditional?: {
    readonly conditionId: string;
    readonly outcomeCollection: string;
    readonly outcomeCollectionId: string;
    readonly registeredAt: number;
  };
}

let keySalt = 0;

function privateKeysFor(salt: number, amounts = [1, 2, 4, 8]): Map<number, Uint8Array> {
  return new Map(
    amounts.map((amount) => [
      amount,
      Uint8Array.from({ length: 32 }, (_, index) => ((index + amount * 7 + salt * 31) % 250) + 1),
    ]),
  );
}

function publicKeys(privateKeys: ReadonlyMap<number, Uint8Array>): Record<string, string> {
  return Object.fromEntries(
    [...privateKeys].map(([amount, key]) => [
      String(amount),
      bytesToHex(secp256k1.getPublicKey(key, true)),
    ]),
  );
}

/** A regular msat keyset. Another salt gives other keys, for a keyset of another mint. */
export function regularKeyset(salt = 1, amounts?: number[], inputFeePpk = 0): FakeKeyset {
  const privateKeys = privateKeysFor(salt, amounts);
  const keys = publicKeys(privateKeys);
  return {
    id: deriveKeysetId(keys, { unit: "msat", input_fee_ppk: inputFeePpk, versionByte: 1 }),
    active: true,
    unit: "msat",
    keys,
    privateKeys,
    inputFeePpk,
  };
}

export function conditionalKeyset(input: {
  conditionId: string;
  outcomeCollection: string;
  active: boolean;
  unit?: string;
}): FakeKeyset {
  keySalt += 1;
  const privateKeys = privateKeysFor(keySalt + 1);
  const keys = publicKeys(privateKeys);
  const unit = input.unit ?? "msat";
  const outcomeCollectionId = deriveRootCtfOutcomeCollectionId({
    conditionId: input.conditionId,
    outcomeCollection: input.outcomeCollection,
  });
  return {
    id: deriveConditionalKeysetId({
      keys,
      unit,
      conditionId: input.conditionId,
      outcomeCollectionId,
    }),
    active: input.active,
    unit,
    keys,
    privateKeys,
    conditional: {
      conditionId: input.conditionId,
      outcomeCollection: input.outcomeCollection,
      outcomeCollectionId,
      registeredAt: 1_700_000_000 + keySalt,
    },
  };
}

/** The keysets of one binary market under the production one-vs-rest policy. */
export function binaryMarket(conditionId: string, active = true) {
  return {
    yes: conditionalKeyset({ conditionId, outcomeCollection: "YES", active }),
    no: conditionalKeyset({ conditionId, outcomeCollection: "NO", active }),
  };
}

export type ProofState = "UNSPENT" | "PENDING" | "SPENT";

interface SignedOutput {
  readonly keyset: FakeKeyset;
  readonly counter: number;
  readonly amount: number;
  readonly state: ProofState;
}

export interface MintRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  readonly body: string;
}

/** The blinded message of one NUT-13 counter. It does not depend on the amount. */
export function blindedOutput(keyset: FakeKeyset, counter: number): string {
  return OutputData.createSingleDeterministicData(0, SEED, counter, keyset.id).blindedMessage.B_;
}

const secretY = (secret: string) => hashToCurve(new TextEncoder().encode(secret)).toHex(true);

interface SwapRequest {
  readonly inputs: { secret: string; amount: number }[];
  readonly outputs: { B_: string; amount: number }[];
}

const ECHO_REQUESTS_MAX = 60;

export class FakeMint {
  readonly requests: MintRequest[] = [];
  /** A failing NUT-07 check stops each scan before admission. */
  failCheckstate = false;
  /** A failing NUT-09 restore stops every probe and scan. */
  failRestore = false;
  /** A hostile mint reports every queried output as signed. */
  echoRestore = false;
  /** Runs once at the next NUT-07 check, between a scan and its admission. */
  onCheckstate: (() => Promise<void>) | null = null;
  /** Keysets whose NUT-01 keys request fails with 503. */
  readonly failKeys = new Set<string>();
  /** Conditions whose filtered keyset listing fails. */
  readonly failConditionListing = new Set<string>();
  /**
   * The public engine catalogue at the app origin. Null answers 404. A seed
   * restore must never read it (ADR-039, amendment 2026-11-09).
   */
  catalogue: readonly { conditionId: string; outcomes: readonly string[] }[] | null = null;
  /** The regular keysets before a rotation. The mint still lists them, as inactive. */
  readonly retired: FakeKeyset[] = [];
  /** The engine recovery index routes at the app origin. */
  readonly index = new RecoveryIndexFakeEngine(RECOVERY_INDEX_REALM, APP_ORIGIN);
  /** The engine cannot be reached: each recovery index request fails as a network error. */
  indexUnreachable = false;
  readonly #signatures = new Map<
    string,
    { id: string; amount: number; C_: string; dleq: { e: string; s: string } }
  >();
  readonly #states = new Map<string, ProofState>();
  readonly #keysetOfY = new Map<string, string>();
  /** Keysets whose NUT-07 answer is not a known state: a mint answer that fails a check. */
  readonly unknownStateKeysets = new Set<string>();
  #echoes = 0;

  constructor(
    public regular: FakeKeyset,
    readonly conditional: readonly FakeKeyset[],
    /** The origin of this mint. A test of two wallet mints routes each request by origin. */
    readonly url: string = MINT_URL,
  ) {}

  sign(output: SignedOutput): void {
    const data = OutputData.createSingleDeterministicData(
      0,
      SEED,
      output.counter,
      output.keyset.id,
    );
    this.signBlinded(output.keyset, data.blindedMessage.B_, output.amount);
    this.setState(output.keyset, output.counter, output.state);
  }

  signBlinded(keyset: FakeKeyset, B_: string, amount: number) {
    const blindedMessage = pointFromHex(B_);
    const privateKey = keyset.privateKeys.get(amount);
    if (privateKey === undefined) throw new Error("fake mint amount key is missing");
    const dleq = createDLEQProof(blindedMessage, privateKey);
    const signature = {
      id: keyset.id,
      amount,
      C_: createBlindSignature(blindedMessage, privateKey, keyset.id).C_.toHex(true),
      dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
    };
    this.#signatures.set(B_, signature);
    return signature;
  }

  setSecretState(secret: string, state: ProofState): void {
    this.#states.set(secretY(secret), state);
  }

  secretState(secret: string): ProofState {
    return this.#states.get(secretY(secret)) ?? "UNSPENT";
  }

  /** One NUT-03 swap: each input once, and the exact amount less the input fee. */
  #swap({ inputs, outputs }: SwapRequest): Response {
    if (inputs.some(({ secret }) => this.secretState(secret) !== "UNSPENT"))
      return json({ detail: "Token is already spent.", code: 11001 }, 400);
    const sum = (rows: { amount: number }[]) => rows.reduce((total, row) => total + row.amount, 0);
    const fee = Math.ceil((inputs.length * (this.regular.inputFeePpk ?? 0)) / 1000);
    if (sum(inputs) - fee !== sum(outputs))
      return json({ detail: "Transaction is not balanced", code: 11002 }, 400);
    const signatures = outputs.map(({ B_, amount }) => this.signBlinded(this.regular, B_, amount));
    for (const { secret } of inputs) this.setSecretState(secret, "SPENT");
    return json({ signatures });
  }

  setState(keyset: FakeKeyset, counter: number, state: ProofState): void {
    const data = OutputData.createSingleDeterministicData(0, SEED, counter, keyset.id);
    const Y = hashToCurve(data.secret).toHex(true);
    this.#states.set(Y, state);
    this.#keysetOfY.set(Y, keyset.id);
  }

  /** Store a recovery index of the seed that lists these keysets, as another browser did. */
  async listInIndex(keysets: readonly FakeKeyset[]): Promise<void> {
    const keys = deriveRecoveryIndexKeys(SEED, RECOVERY_INDEX_REALM);
    const store = createRecoveryIndexEngineStore({
      engineBaseUrl: APP_ORIGIN,
      realm: RECOVERY_INDEX_REALM,
      keys,
      fetchImpl: async (input, init) => {
        this.index.nowSeconds = Math.floor(Date.now() / 1000);
        return this.index.fetch(input, init);
      },
    });
    const { version } = await store.read();
    const written = await store.write(
      sealRecoveryIndexDocument({
        keys,
        entries: keysets.map(indexEntry),
        writtenVersion: version + 1,
      }),
      version,
    );
    if (written.status !== "written") throw new Error("fake index write conflicted");
  }

  /** Requests of the restore that would walk the catalogue or the whole mint listing. */
  catalogueRequests(): MintRequest[] {
    return this.requests.filter(
      ({ url }) =>
        url.pathname === "/api/v1/markets/query" ||
        (url.origin === this.url &&
          url.pathname === "/v1/conditional_keysets" &&
          url.searchParams.get("condition_id") === null),
    );
  }

  /** Whether a NUT-09 request asked about any of the first counters of a keyset. */
  scanned(keyset: FakeKeyset, counters = 3): boolean {
    const asked = new Set(this.restoredOutputs().flat());
    return Array.from({ length: counters }, (_, counter) => blindedOutput(keyset, counter)).some(
      (output) => asked.has(output),
    );
  }

  requestsTo(path: string): MintRequest[] {
    return this.requests.filter(({ url }) => url.origin === this.url && url.pathname === path);
  }

  /** The blinded messages of each NUT-09 request, in request order. */
  restoredOutputs(): string[][] {
    return this.requestsTo("/v1/restore").map(({ body }) =>
      ((JSON.parse(body) as { outputs: { B_: string }[] }).outputs ?? []).map(({ B_ }) => B_),
    );
  }

  readonly fetch = async (request: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof request === "string" ? request : request instanceof URL ? request.href : request.url,
    );
    const method = (
      init?.method ?? (request instanceof Request ? request.method : "GET")
    ).toUpperCase();
    const body = String(init?.body ?? "");
    this.requests.push({ method, url, headers: new Headers(init?.headers), body });
    if (url.origin === APP_ORIGIN && url.pathname === "/api/v1/recovery-index") {
      if (this.indexUnreachable) throw new TypeError("Failed to fetch");
      this.index.nowSeconds = Math.floor(Date.now() / 1000);
      return this.index.fetch(request instanceof Request ? request.url : String(request), init);
    }
    if (url.origin !== this.url) return this.#engine(url);
    const regular = [this.regular, ...this.retired.map((old) => ({ ...old, active: false }))];
    const allKeysets = [...regular, ...this.conditional];
    const parsed = () => JSON.parse(body || "{}") as Record<string, unknown>;
    if (method === "GET" && url.pathname === "/v1/info") {
      return json({
        name: "fake mint",
        version: "cdk-mintd/0.18.2",
        nuts: {
          "4": { methods: [], disabled: false },
          "5": { methods: [], disabled: false },
          "7": { supported: true },
          "9": { supported: true },
          "12": { supported: true },
          CTF: { supported: true, condition_keyset_filter: true },
        },
      });
    }
    if (method === "GET" && url.pathname === "/v1/keysets") {
      return json({
        keysets: regular.map((keyset) => ({ ...keysResponse(keyset), keys: undefined })),
      });
    }
    if (method === "GET" && url.pathname === "/v1/keys") {
      return json({ keysets: [keysResponse(this.regular)] });
    }
    if (method === "GET" && url.pathname.startsWith("/v1/keys/")) {
      const keysetId = url.pathname.slice("/v1/keys/".length);
      if (this.failKeys.has(keysetId)) return json({ detail: "unavailable" }, 503);
      const keyset = allKeysets.find(({ id }) => id === keysetId);
      return keyset === undefined
        ? json({ detail: "unknown keyset", code: 12001 }, 400)
        : json({ keysets: [keysResponse(keyset)] });
    }
    if (method === "GET" && url.pathname === "/v1/conditional_keysets") {
      const conditionId = url.searchParams.get("condition_id");
      if (conditionId !== null && this.failConditionListing.has(conditionId)) {
        return json({ detail: "unavailable" }, 503);
      }
      const keysets = this.conditional.filter(
        (keyset) => conditionId === null || keyset.conditional!.conditionId === conditionId,
      );
      return json({ keysets: keysets.map(descriptor), next_cursor: null });
    }
    if (method === "POST" && url.pathname === "/v1/swap") {
      return this.#swap(parsed() as unknown as SwapRequest);
    }
    if (method === "POST" && url.pathname === "/v1/restore" && this.failRestore) {
      return json({ detail: "unavailable" }, 503);
    }
    if (method === "POST" && url.pathname === "/v1/restore" && this.echoRestore) {
      // A test bound: an unbounded client scan fails here instead of running forever.
      this.#echoes += 1;
      if (this.#echoes > ECHO_REQUESTS_MAX) return json({ detail: "echo bound" }, 503);
      const outputs = (parsed().outputs ?? []) as { B_: string; id: string }[];
      // Zero-amount signatures with a valid point are enough to echo each output.
      return json({
        outputs,
        signatures: outputs.map(({ id, B_ }) => ({ id, amount: 0, C_: B_ })),
      });
    }
    if (method === "POST" && url.pathname === "/v1/restore") {
      const outputs = (parsed().outputs ?? []) as { B_: string }[];
      const matched = outputs.filter(({ B_ }) => this.#signatures.has(B_));
      return json({
        outputs: matched,
        signatures: matched.map(({ B_ }) => this.#signatures.get(B_)),
      });
    }
    if (method === "POST" && url.pathname === "/v1/checkstate" && this.failCheckstate) {
      return json({ detail: "unavailable" }, 503);
    }
    if (method === "POST" && url.pathname === "/v1/checkstate") {
      const hook = this.onCheckstate;
      this.onCheckstate = null;
      await hook?.();
      const Ys = (parsed().Ys ?? []) as string[];
      return json({
        states: Ys.map((Y) => ({
          Y,
          state: this.unknownStateKeysets.has(this.#keysetOfY.get(Y) ?? "")
            ? "UNKNOWN"
            : (this.#states.get(Y) ?? "UNSPENT"),
          witness: null,
        })),
      });
    }
    return json({ detail: "not found" }, 404);
  };

  // The app origin serves the public market catalogue, one market for each page.
  #engine(url: URL): Response {
    if (url.pathname !== "/api/v1/markets/query" || this.catalogue === null) {
      return json({ detail: "not found" }, 404);
    }
    const requested = url.searchParams.get("cursor");
    const index = requested === null ? 0 : Number(requested.slice("page-".length));
    const market = this.catalogue[index];
    return json({
      markets: market === undefined ? [] : [{ ...market, outcomes: [...market.outcomes] }],
      nextCursor: index + 1 < this.catalogue.length ? `page-${index + 1}` : null,
      lastSuccessfulRefreshAt: "2026-11-04T00:00:00Z",
    });
  }
}

function keysResponse(keyset: FakeKeyset) {
  return {
    id: keyset.id,
    unit: keyset.unit,
    active: keyset.active,
    input_fee_ppk: keyset.inputFeePpk ?? 0,
    keys: keyset.keys,
  };
}

function descriptor(keyset: FakeKeyset) {
  return {
    id: keyset.id,
    unit: keyset.unit,
    active: keyset.active,
    input_fee_ppk: 0,
    condition_id: keyset.conditional!.conditionId,
    outcome_collection: keyset.conditional!.outcomeCollection,
    outcome_collection_id: keyset.conditional!.outcomeCollectionId,
    registered_at: keyset.conditional!.registeredAt,
  };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The selection keyset of a fake keyset, as an order preparation names it. */
export function activeKeyset(keyset: FakeKeyset) {
  return {
    canonicalMintUrl: MINT_URL,
    id: keyset.id,
    unit: "msat" as const,
    keys: keyset.keys,
    inputFeePpk: 0,
    finalExpiry: null,
    active: true as const,
    ...(keyset.conditional === undefined ? {} : keyset.conditional),
  };
}

/** The condition binding of a conditional fake keyset. */
export function conditionalAsset(keyset: FakeKeyset) {
  return {
    conditionId: keyset.conditional!.conditionId,
    outcomeCollection: keyset.conditional!.outcomeCollection,
  };
}

export function scopeId(): string {
  const value = browserWalletScopeIdFromMnemonic(MNEMONIC);
  if (value === null) throw new Error("test wallet scope is invalid");
  return value;
}

export interface Holding {
  assetKind: string;
  conditionId: string | null;
  outcomeCollection: string | null;
  keysetId: string;
  amount: number;
}

export function byKeysetAndAmount(left: Holding, right: Holding): number {
  return left.keysetId.localeCompare(right.keysetId) || left.amount - right.amount;
}

export async function selectableHoldings(database = db): Promise<Holding[]> {
  return (await database.custodyProofs.toArray())
    .filter(({ selectability }) => selectability === "selectable")
    .map(({ assetKind, conditionId, outcomeCollection, keysetId, amount }) => ({
      assetKind,
      conditionId,
      outcomeCollection,
      keysetId,
      amount: Number(amount),
    }))
    .sort(byKeysetAndAmount);
}

export function position(keyset: FakeKeyset, amount: number): Holding {
  return {
    assetKind: "conditional",
    conditionId: keyset.conditional!.conditionId,
    outcomeCollection: keyset.conditional!.outcomeCollection,
    keysetId: keyset.id,
    amount,
  };
}

export function regularHolding(keyset: FakeKeyset, amount: number): Holding {
  return {
    assetKind: "regular",
    conditionId: null,
    outcomeCollection: null,
    keysetId: keyset.id,
    amount,
  };
}

export async function associationComplete(keysetId: string): Promise<boolean | undefined> {
  return (await db.walletCounterAssociations.get([scopeId(), MINT_URL, "msat", keysetId]))
    ?.recoveryComplete;
}

export async function cursor(keysetId: string): Promise<number | undefined> {
  return (await db.walletCounterCursors.get([scopeId(), keysetId]))?.next;
}

/** Serializes each named lock in memory, as the Web Locks API does in one tab. */
export function installLockManager(): void {
  const tails = new Map<string, Promise<unknown>>();
  const locks = {
    request: (name: string, _options: unknown, action: () => Promise<unknown>) => {
      const previous = tails.get(name) ?? Promise.resolve();
      const result = previous.then(action, action);
      tails.set(
        name,
        result.then(
          () => undefined,
          () => undefined,
        ),
      );
      return result;
    },
  };
  Object.defineProperty(globalThis.navigator, "locks", { configurable: true, value: locks });
}
