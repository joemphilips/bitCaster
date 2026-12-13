import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { vi } from "vitest";

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const BACKUP_ELIGIBLE = 0x08;
const BACKED_UP = 0x10;
const AUTHENTICATOR_DATA_BYTES = 37;
const FLAGS_OFFSET = 32;

/** The behavior of the passkey provider. The defaults give a provider that works. */
export interface FakePasskeyProvider {
  /** The provider evaluates the PRF extension. */
  readonly prf: boolean;
  /** Some providers first evaluate PRF on an assertion. */
  readonly prfAtCreate: boolean;
  /** The provider sets the UV flag. */
  readonly userVerified: boolean;
  /** The BE flag of each passkey that the provider creates. */
  readonly backupEligible: boolean;
  /** The length of each PRF result. A correct provider gives 32 bytes. */
  readonly prfBytes: number;
  /** A faulty provider gives a PRF result of zero bytes only. */
  readonly zeroPrf: boolean;
  /** The length of the authenticator data. A correct provider gives at least 37 bytes. */
  readonly authenticatorDataBytes: number;
  /** The result of `getClientCapabilities()`, or null when the browser has no such method. */
  readonly capabilities: Record<string, boolean> | null;
}

interface FakePasskey {
  readonly rpId: string;
  readonly userId: string;
  readonly userName: string;
  readonly prfSecret: Uint8Array;
  readonly backupEligible: boolean;
}

type Ceremony = "create" | "get";

/**
 * A stand-in for `navigator.credentials` and the static `PublicKeyCredential`
 * members, with one PRF secret for each passkey. A PRF result is the CTAP
 * hmac-secret of WebAuthn L3 §10.1.4: HMAC-SHA-256 of the passkey secret and
 * SHA-256("WebAuthn PRF" || 0x00 || input). It verifies no signature.
 */
export class FakePasskeyAuthenticator {
  readonly provider: FakePasskeyProvider;
  /** The passkeys of the provider, by credential id in lowercase hexadecimal. */
  readonly passkeys = new Map<string, FakePasskey>();
  /** Each PRF result buffer, so that a test can check that it was zeroed. */
  readonly prfResults: ArrayBuffer[] = [];
  /** The passkey that the user picks when no allow list binds a `get()`. */
  picked: string | null = null;
  /** A faulty provider gives `picked` also for a bound `get()`. */
  ignoresAllowList = false;
  readonly #failures: Record<Ceremony, unknown[]> = { create: [], get: [] };

  constructor(provider: Partial<FakePasskeyProvider> = {}) {
    this.provider = {
      prf: true,
      prfAtCreate: false,
      userVerified: true,
      backupEligible: true,
      prfBytes: 32,
      zeroPrf: false,
      authenticatorDataBytes: AUTHENTICATOR_DATA_BYTES,
      capabilities: { "extension:prf": true },
      ...provider,
    };
  }

  readonly credentials = {
    create: vi.fn(async (options: CredentialCreationOptions): Promise<Credential | null> => {
      this.#throwNext("create");
      const publicKey = options.publicKey!;
      for (const excluded of publicKey.excludeCredentials ?? []) {
        // WebAuthn L3 §6.3.2: the provider refuses after consent when it holds an excluded passkey.
        if (this.passkeys.has(bytesToHex(bytesOf(excluded.id)))) {
          throw new DOMException("The provider holds an excluded passkey.", "InvalidStateError");
        }
      }
      const userId = bytesToHex(bytesOf(publicKey.user.id));
      for (const [id, existing] of this.passkeys) {
        if (existing.rpId === publicKey.rp.id && existing.userId === userId)
          this.passkeys.delete(id);
      }
      const id = crypto.getRandomValues(new Uint8Array(16));
      const passkey = {
        rpId: publicKey.rp.id!,
        userId,
        userName: publicKey.user.name,
        prfSecret: crypto.getRandomValues(new Uint8Array(32)),
        backupEligible: this.provider.backupEligible,
      };
      this.passkeys.set(bytesToHex(id), passkey);
      const input = this.provider.prfAtCreate ? publicKey.extensions?.prf?.eval?.first : undefined;
      const extensions = this.#extensions(bytesToHex(id), input);
      const data = this.#authenticatorData(passkey);
      return {
        type: "public-key",
        rawId: id.slice().buffer,
        response: { getAuthenticatorData: () => data.buffer },
        getClientExtensionResults: () => extensions,
      } as unknown as Credential;
    }),
    get: vi.fn(async (options: CredentialRequestOptions): Promise<Credential | null> => {
      this.#throwNext("get");
      const publicKey = options.publicKey!;
      const allowed = (publicKey.allowCredentials ?? []).map(({ id }) => bytesToHex(bytesOf(id)));
      const id =
        allowed.length > 0 && !this.ignoresAllowList
          ? allowed[0]!
          : (this.picked ?? [...this.passkeys.keys()].at(-1));
      const passkey = id === undefined ? undefined : this.passkeys.get(id);
      if (id === undefined || passkey === undefined || passkey.rpId !== publicKey.rpId) {
        throw new DOMException("No passkey.", "NotAllowedError");
      }
      const extensions = this.#extensions(id, publicKey.extensions?.prf?.eval?.first);
      return {
        type: "public-key",
        rawId: hexToBytes(id).buffer,
        response: { authenticatorData: this.#authenticatorData(passkey).buffer },
        getClientExtensionResults: () => extensions,
      } as unknown as Credential;
    }),
  };

  readonly publicKeyCredential = {
    getClientCapabilities: vi.fn(async () => {
      if (this.provider.capabilities === null) throw new TypeError("no capability probe");
      return this.provider.capabilities;
    }),
    signalUnknownCredential: vi.fn(
      async (_options: { readonly rpId: string; readonly credentialId: string }) => undefined,
    ),
  };

  /** The next call of `ceremony` rejects with `thrown`. */
  rejectNext(ceremony: Ceremony, thrown: unknown): void {
    this.#failures[ceremony].push(thrown);
  }

  /** The PRF output of one passkey for one input, as a browser computes it. */
  prfOutput(credentialIdHex: string, input: Uint8Array): Uint8Array {
    const passkey = this.passkeys.get(credentialIdHex);
    if (passkey === undefined) throw new Error("the fake provider has no such passkey");
    const salt = sha256(concatBytes(utf8ToBytes("WebAuthn PRF"), Uint8Array.of(0), input));
    return hmac(sha256, passkey.prfSecret, salt);
  }

  #throwNext(ceremony: Ceremony): void {
    if (this.#failures[ceremony].length > 0) throw this.#failures[ceremony].shift();
  }

  #extensions(id: string, input: BufferSource | undefined): AuthenticationExtensionsClientOutputs {
    if (!this.provider.prf || input === undefined) return { prf: { enabled: this.provider.prf } };
    const output = new Uint8Array(this.provider.prfBytes);
    if (!this.provider.zeroPrf)
      output.set(this.prfOutput(id, bytesOf(input)).subarray(0, output.length));
    this.prfResults.push(output.buffer);
    return { prf: { results: { first: output.buffer } } };
  }

  #authenticatorData(passkey: FakePasskey): Uint8Array {
    const data = new Uint8Array(this.provider.authenticatorDataBytes);
    data[FLAGS_OFFSET] =
      USER_PRESENT |
      (this.provider.userVerified ? USER_VERIFIED : 0) |
      (passkey.backupEligible ? BACKUP_ELIGIBLE | BACKED_UP : 0);
    return data;
  }
}

function bytesOf(value: BufferSource): Uint8Array {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}
