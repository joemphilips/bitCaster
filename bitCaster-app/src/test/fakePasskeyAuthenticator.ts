import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { vi } from "vitest";
import { RecoveryIndexFakeEngine } from "../../../bitcaster-client-sdk/test/support/recoveryIndexFakeEngine";
import { createPasskeyVaultRuntime, type PasskeyVaultRuntime } from "@/lib/browserPasskeyVault";

/** One failure of the next `get()`. */
export type FakePasskeyGetFailure =
  | "cancelled"
  | "no-prf"
  | "other-credential"
  | "no-user-verification";

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;

/**
 * A stand-in for `navigator.credentials` with one PRF secret for each passkey.
 * Each passkey gives one fixed PRF output, because the app evaluates one fixed
 * input. It keeps no state that the app could read.
 */
export class FakePasskeyAuthenticator {
  /** The PRF output of each passkey, by credential id in hexadecimal. */
  readonly prfOutputs = new Map<string, Uint8Array>();
  nextGetFailure: FakePasskeyGetFailure | null = null;
  /** The PRF result buffer of each assertion, as the browser gave it. */
  readonly prfResults: ArrayBuffer[] = [];
  /** Runs while the user approves a `get()`, for example a change in the app. */
  duringGet: (() => void) | null = null;
  /** The passkey that the user picks in a `get()` without `allowCredentials`. */
  pickedPasskey: string | null = null;

  readonly container = {
    create: vi.fn(async (_options: CredentialCreationOptions): Promise<Credential | null> => {
      const id = hexToBytes(this.addPasskey());
      return { type: "public-key", rawId: id.slice().buffer } as unknown as Credential;
    }),
    get: vi.fn(async (options: CredentialRequestOptions): Promise<Credential | null> => {
      const failure = this.nextGetFailure;
      this.nextGetFailure = null;
      if (failure === "cancelled") throw new DOMException("cancelled", "NotAllowedError");
      const allowed = options.publicKey?.allowCredentials?.[0]?.id as Uint8Array | undefined;
      const id =
        failure === "other-credential"
          ? crypto.getRandomValues(new Uint8Array(16))
          : (allowed ?? hexToBytes(this.pickedPasskey ?? ""));
      this.duringGet?.();
      const prf = (this.prfOutputs.get(bytesToHex(id)) ?? new Uint8Array(32)).slice().buffer;
      this.prfResults.push(prf);
      const authenticatorData = new Uint8Array(37);
      authenticatorData[32] =
        failure === "no-user-verification" ? USER_PRESENT : USER_PRESENT | USER_VERIFIED;
      return {
        type: "public-key",
        rawId: id.slice().buffer,
        response: { authenticatorData: authenticatorData.buffer },
        getClientExtensionResults: () =>
          failure === "no-prf" ? {} : { prf: { results: { first: prf } } },
      } as unknown as Credential;
    }),
  };

  /** A passkey in the provider, for example one that another device created. */
  addPasskey(): string {
    const id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    this.prfOutputs.set(id, crypto.getRandomValues(new Uint8Array(32)));
    return id;
  }

  /** The PRF output of the only passkey or of the passkey with this id. */
  prfOutput(credentialIdHex?: string): Uint8Array {
    const id = credentialIdHex ?? [...this.prfOutputs.keys()].at(-1);
    const output = id === undefined ? undefined : this.prfOutputs.get(id);
    if (output === undefined) throw new Error("the fake authenticator has no such passkey");
    return output;
  }
}

/** An engine store whose clock follows `Date.now`, so that request times always match. */
export function fakeVaultEngine(baseUrl: string): RecoveryIndexFakeEngine {
  const engine = new RecoveryIndexFakeEngine("bitcaster-local", baseUrl);
  Object.defineProperty(engine, "nowSeconds", { get: () => Math.floor(Date.now() / 1000) });
  return engine;
}

/** A vault runtime over the fake authenticator and a fake engine. */
export function fakePasskeyRuntime(
  authenticator: FakePasskeyAuthenticator,
  engine: RecoveryIndexFakeEngine,
  { prf = true }: { readonly prf?: boolean } = {},
): PasskeyVaultRuntime {
  return createPasskeyVaultRuntime({
    environment: { realm: "bitcaster-local", rpId: "localhost" },
    credentials: authenticator.container,
    publicKeyCredential: { getClientCapabilities: async () => ({ "extension:prf": prf }) },
    engineBaseUrl: engine.baseUrl,
    fetchImpl: engine.fetch,
  });
}

/**
 * A stand-in for `navigator.locks` with exclusive locks. Each request waits
 * until the callback of the previous request settles. `pause()` holds the
 * grants until its resume.
 */
export class FakeLockManager {
  /** "grant n" and "done n" for each request, in order. */
  readonly log: string[] = [];
  private tail: Promise<unknown> = Promise.resolve();
  private paused: Promise<void> = Promise.resolve();
  private count = 0;

  pause(): () => void {
    let resume!: () => void;
    this.paused = new Promise((resolve) => (resume = resolve));
    return resume;
  }

  request(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => unknown,
  ): Promise<unknown> {
    const n = ++this.count;
    const paused = this.paused;
    const granted = this.tail
      .then(() => paused)
      .then(async () => {
        this.log.push(`grant ${n} ${name} ${options.mode}`);
        try {
          return await callback({ name, mode: options.mode ?? "exclusive" });
        } finally {
          this.log.push(`done ${n}`);
        }
      });
    this.tail = granted.catch(() => undefined);
    return granted;
  }
}

/** Install a fake `navigator.locks`. jsdom has no Web Locks. */
export function installFakeLocks(): FakeLockManager {
  const locks = new FakeLockManager();
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  return locks;
}
