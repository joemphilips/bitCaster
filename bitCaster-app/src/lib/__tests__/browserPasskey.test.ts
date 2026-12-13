import { inspect } from "node:util";
import { bytesToHex } from "@noble/hashes/utils.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  derivePasskeyWrapKeys,
  PasskeyVaultFormatError,
  type PasskeyWrapKeys,
} from "@bitcaster/client-sdk/passkeyVault";
import {
  RecoveryIndexEngineError,
  type RecoveryIndexEngineErrorKind,
} from "@bitcaster/client-sdk/recoveryIndexEngine";
import {
  FakePasskeyAuthenticator,
  type FakePasskeyProvider,
} from "@/test/fakePasskeyAuthenticator";
import {
  browserPasskeyEnvironment,
  createPasskeyCeremonies,
  createPasskeySnapshotCeremonies,
  PASSKEY_FAILURE_KINDS,
  PasskeyActionError,
  PasskeyCeremonyError,
  passkeyFailure,
  passkeyFailureStyle,
  reportPasskeyFailure,
  zeroPasskeyWrapKeys,
  type PasskeyAssertion,
  type PasskeyEnvironment,
  type PasskeyFailureKind,
  type PasskeyStep,
} from "../browserPasskey";

// The real derivation, wrapped so that a test sees whether the adapter derived a key.
vi.mock("@bitcaster/client-sdk/passkeyVault", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@bitcaster/client-sdk/passkeyVault")>();
  return { ...actual, derivePasskeyWrapKeys: vi.fn(actual.derivePasskeyWrapKeys) };
});

const ENVIRONMENT: PasskeyEnvironment = { realm: "bitcaster-local", rpId: "localhost" };
/** The PRF input of the local realm, written out so that the test does not reuse the SDK. */
const PRF_INPUT = new TextEncoder().encode("bitcaster/passkey/v2/prf/bitcaster-local");
const STEPS: readonly PasskeyStep[] = ["create", "confirm", "grow", "restore", "remove", "discard"];

function setup(
  provider: Partial<FakePasskeyProvider> = {},
  environment: PasskeyEnvironment | null = ENVIRONMENT,
) {
  const fake = new FakePasskeyAuthenticator(provider);
  const ceremonies = createPasskeyCeremonies(
    environment,
    fake.credentials,
    fake.publicKeyCredential,
  );
  return { fake, ceremonies };
}

/** Enrollment: `create()`, then the `get()` bound to the new passkey. */
async function enroll(provider: Partial<FakePasskeyProvider> = {}) {
  const { fake, ceremonies } = setup(provider);
  const { credentialId } = await ceremonies.create({
    userName: "bitCaster npub1test",
    excludeCredentialIds: [],
  });
  vi.mocked(derivePasskeyWrapKeys).mockClear();
  const assertion = await ceremonies.get({ credentialId }).catch((error: unknown) => error);
  return { fake, ceremonies, credentialId, assertion };
}

/** The hexadecimal secrets of one passkey: its PRF output and the keys of the output. */
function secretsOf(fake: FakePasskeyAuthenticator, credentialIdHex: string): string[] {
  const output = fake.prfOutput(credentialIdHex, PRF_INPUT);
  const keys = derivePasskeyWrapKeys(output, ENVIRONMENT.realm);
  return [output, keys.wrappingKey, keys.locatorSecretKey].map(bytesToHex);
}

function expectNoSecret(value: unknown, secrets: readonly string[]): void {
  const shown =
    value instanceof Error
      ? `${String(value)}\n${value.stack ?? ""}\n${inspect(value)}`
      : inspect(value);
  for (const secret of secrets) expect(shown.includes(secret)).toBe(false);
}

function ceremonyKind(error: unknown): string | null {
  return error instanceof PasskeyCeremonyError ? error.kind : null;
}

function zeroed(buffer: ArrayBuffer): boolean {
  return new Uint8Array(buffer).every((byte) => byte === 0);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("browserPasskeyEnvironment", () => {
  it.each([
    ["bitcaster-production", "bitcaster.market"],
    ["bitcaster-staging", "frontend-bitcaster-staging.azurewebsites.net"],
    ["bitcaster-local", "localhost"],
  ] as const)("uses for the realm %s the RP ID %s", (realm, rpId) => {
    expect(browserPasskeyEnvironment({ VITE_RECOVERY_INDEX_REALM: realm })).toEqual({
      realm,
      rpId,
    });
  });

  it("has no environment for a build without a store realm", () => {
    expect(browserPasskeyEnvironment({ DEV: false })).toBeNull();
    expect(browserPasskeyEnvironment({ VITE_RECOVERY_INDEX_REALM: "bitcaster.market" })).toBeNull();
  });
});

describe("snapshot ceremonies", () => {
  const input = new TextEncoder().encode("bitcaster/passkey/v3/prf/bitcaster-local");
  const registration = {
    userName: "bitCaster",
    excludeCredentialIds: [],
    secrets: {
      recoveryEntropy: new Uint8Array(16).fill(0x22),
      nostrSecretKey: new Uint8Array(32).fill(0x11),
    },
  };

  function snapshots(provider: Partial<FakePasskeyProvider> = {}) {
    const fake = new FakePasskeyAuthenticator(provider);
    const ceremonies = createPasskeySnapshotCeremonies(
      ENVIRONMENT,
      fake.credentials,
      fake.publicKeyCredential,
    );
    return { fake, ceremonies };
  }

  it("uses the stable account handle and returns the creation PRF without another prompt", async () => {
    const { fake, ceremonies } = snapshots({ prfAtCreate: true, backupEligible: false });
    const excluded = Uint8Array.of(7);
    const created = ceremonies.create({ ...registration, excludeCredentialIds: [excluded] });
    expect(fake.credentials.create).toHaveBeenCalledOnce();
    const options = fake.credentials.create.mock.calls[0]![0].publicKey!;
    expect(options).toMatchObject({
      rp: { id: "localhost" },
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: [{ type: "public-key", id: excluded }],
      extensions: { prf: { eval: { first: input } } },
    });
    expect(bytesToHex(options.user.id as Uint8Array)).toBe(
      "8dd6efcece518e5d0e3b348004ef1ae8896b402e92c47ce45958ef516d988852",
    );
    const { credentialId, prfOutput, backupEligible } = await created;
    expect(backupEligible).toBe(false);
    expect(prfOutput).toEqual(fake.prfOutput(bytesToHex(credentialId), input));
    expect(fake.credentials.get).not.toHaveBeenCalled();
    const restored = await ceremonies.get({ credentialId: null });
    expect(restored).toEqual({ credentialId, prfOutput, backupEligible });
    const restore = fake.credentials.get.mock.calls[0]![0].publicKey!;
    expect(restore.allowCredentials).toBeUndefined();
    expect(restore.extensions?.prf?.eval?.first).toEqual(input);
    expect(fake.prfResults).toHaveLength(2);
    expect(fake.prfResults.every(zeroed)).toBe(true);
  });

  it("leaves the second ceremony to a separate click and binds it to the new credential", async () => {
    const { fake, ceremonies } = snapshots();
    const { credentialId, prfOutput } = await ceremonies.create(registration);
    expect(prfOutput).toBeNull();
    expect(fake.credentials.get).not.toHaveBeenCalled();
    const asserted = ceremonies.get({ credentialId });
    expect(fake.credentials.get).toHaveBeenCalledOnce();
    expect(fake.credentials.get.mock.calls[0]![0].publicKey).toMatchObject({
      allowCredentials: [{ type: "public-key", id: credentialId }],
      userVerification: "required",
      extensions: { prf: { eval: { first: input } } },
    });
    expect((await asserted).prfOutput).toEqual(fake.prfOutput(bytesToHex(credentialId), input));
    expect(fake.prfResults.every(zeroed)).toBe(true);
  });

  it("excludes known credentials and replaces the same handle on re-enrollment", async () => {
    const { fake, ceremonies } = snapshots();
    const { credentialId } = await ceremonies.create(registration);
    await expect(
      ceremonies.create({ ...registration, excludeCredentialIds: [credentialId] }),
    ).rejects.toMatchObject({ kind: "already-saved" });
    await ceremonies.create({ ...registration, userName: "new label" });
    expect(fake.passkeys.size).toBe(1);
    expect(fake.passkeys.has(bytesToHex(credentialId))).toBe(false);
    const other = await ceremonies.create({
      ...registration,
      secrets: { ...registration.secrets, nostrSecretKey: null },
    });
    expect(fake.passkeys.size).toBe(2);
    fake.picked = bytesToHex(other.credentialId);
    fake.ignoresAllowList = true;
    await expect(ceremonies.get({ credentialId })).rejects.toMatchObject({
      kind: "other-credential",
    });
    expect(fake.prfResults.every(zeroed)).toBe(true);
  });

  it.each([
    [{ userVerified: false }, "no-uv"],
    [{ authenticatorDataBytes: 36 }, "provider-error"],
    [{ zeroPrf: true }, "no-prf"],
    [{ prfBytes: 31 }, "no-prf"],
    [{ prfBytes: 33 }, "no-prf"],
  ] as const)(
    "rejects %o on both ceremonies and clears the original output",
    async (fault, kind) => {
      const { fake, ceremonies } = snapshots({ prfAtCreate: true, ...fault });
      await expect(ceremonies.create(registration)).rejects.toMatchObject({ kind });
      await expect(ceremonies.get({ credentialId: null })).rejects.toMatchObject({ kind });
      expect(fake.prfResults).toHaveLength(2);
      expect(fake.prfResults.every(zeroed)).toBe(true);
    },
  );

  it("requires UV even without creation PRF and refuses a missing assertion PRF", async () => {
    await expect(
      snapshots({ userVerified: false }).ceremonies.create(registration),
    ).rejects.toMatchObject({ kind: "no-uv" });
    const { ceremonies } = snapshots({ prf: false });
    const { credentialId } = await ceremonies.create(registration);
    await expect(ceremonies.get({ credentialId })).rejects.toMatchObject({ kind: "no-prf" });
  });

  it("reports cancellation without starting another ceremony", async () => {
    const { fake, ceremonies } = snapshots();
    fake.rejectNext("create", new DOMException("cancel", "NotAllowedError"));
    await expect(ceremonies.create(registration)).rejects.toMatchObject({ kind: "closed" });
    expect(fake.credentials.get).not.toHaveBeenCalled();
    const { credentialId } = await ceremonies.create(registration);
    fake.rejectNext("get", new DOMException("cancel", "AbortError"));
    await expect(ceremonies.get({ credentialId })).rejects.toMatchObject({ kind: "closed" });
    expect(fake.credentials.get).toHaveBeenCalledOnce();
  });
});

describe("passkey ceremonies", () => {
  it("creates a discoverable passkey with the PRF extension and required user verification", async () => {
    const { fake, ceremonies } = setup();
    const excluded = Uint8Array.of(9, 8, 7);
    await ceremonies.create({ userName: "bitCaster npub1a", excludeCredentialIds: [excluded] });
    await ceremonies.create({ userName: "bitCaster npub1a", excludeCredentialIds: [] });

    const [first, second] = fake.credentials.create.mock.calls.map(([options]) => options);
    expect(first!.publicKey).toMatchObject({
      rp: { id: "localhost", name: "bitCaster" },
      user: { name: "bitCaster npub1a", displayName: "bitCaster npub1a" },
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      excludeCredentials: [{ type: "public-key", id: excluded }],
      attestation: "none",
      // create() only enables the PRF: the keys come from the bound get().
      extensions: { prf: {} },
    });
    const userIds = [first!, second!].map(({ publicKey }) =>
      bytesToHex(publicKey!.user.id as Uint8Array),
    );
    expect(userIds.map((id) => id.length)).toEqual([32, 32]);
    expect(userIds[0]).not.toBe(userIds[1]);
  });

  it("binds the confirmation get() to the new passkey and gives keys only from its PRF output", async () => {
    const { fake, credentialId, assertion } = await enroll();
    const idHex = bytesToHex(credentialId);

    const options = fake.credentials.get.mock.calls[0]![0].publicKey!;
    expect(options).toMatchObject({ rpId: "localhost", userVerification: "required" });
    expect(options.allowCredentials).toEqual([{ type: "public-key", id: credentialId }]);
    expect(options.extensions!.prf!.eval!.first).toEqual(PRF_INPUT);

    const confirmed = assertion as PasskeyAssertion;
    const expected = derivePasskeyWrapKeys(fake.prfOutput(idHex, PRF_INPUT), ENVIRONMENT.realm);
    expect(bytesToHex(confirmed.credentialId)).toBe(idHex);
    expect(confirmed.wrapKeys.locatorPublicKey).toBe(expected.locatorPublicKey);
    expect(bytesToHex(confirmed.wrapKeys.wrappingKey)).toBe(bytesToHex(expected.wrappingKey));
    expect(confirmed.backupEligible).toBe(true);
    expect(fake.prfResults.every(zeroed)).toBe(true);
  });

  it("restores with a get() that names no passkey and gives the BE flag of the picked one", async () => {
    const { fake, ceremonies } = setup({ backupEligible: false });
    const { credentialId } = await ceremonies.create({
      userName: "bitCaster",
      excludeCredentialIds: [],
    });
    fake.picked = bytesToHex(credentialId);

    const restored = await ceremonies.get({ credentialId: null });

    const options = fake.credentials.get.mock.calls[0]![0].publicKey!;
    expect(options.allowCredentials).toBeUndefined();
    expect(options.extensions!.prf!.eval!.first).toEqual(PRF_INPUT);
    expect(bytesToHex(restored.credentialId)).toBe(fake.picked);
    // ADR-058 Q15i: a device-bound passkey is permitted, and the app shows that it is.
    expect(restored.backupEligible).toBe(false);
  });

  it("starts each ceremony call in the task of the click, with no await before it", async () => {
    const { fake, ceremonies } = setup();
    const created = ceremonies.create({ userName: "bitCaster", excludeCredentialIds: [] });
    expect(fake.credentials.create).toHaveBeenCalledTimes(1);
    const { credentialId } = await created;
    const confirmed = ceremonies.get({ credentialId });
    expect(fake.credentials.get).toHaveBeenCalledTimes(1);
    await confirmed;
  });

  it.each([
    ["no UV flag", { userVerified: false }, "no-uv"],
    ["a PRF result of 31 bytes", { prfBytes: 31 }, "no-prf"],
    ["a PRF result of 32 zero bytes", { zeroPrf: true }, "no-prf"],
  ] as const)(
    "refuses %s before it derives a key, and zeroes the PRF result",
    async (_, provider, kind) => {
      const { fake, credentialId, assertion } = await enroll(provider);

      expect(ceremonyKind(assertion)).toBe(kind);
      expect(derivePasskeyWrapKeys).not.toHaveBeenCalled();
      expect(fake.prfResults).toHaveLength(1);
      expect(fake.prfResults.every(zeroed)).toBe(true);
      expectNoSecret(assertion, secretsOf(fake, bytesToHex(credentialId)));
    },
  );

  it("refuses a provider that gives no PRF result", async () => {
    const { fake, assertion } = await enroll({ prf: false });

    expect(ceremonyKind(assertion)).toBe("no-prf");
    expect(derivePasskeyWrapKeys).not.toHaveBeenCalled();
    // The adapter asked for the PRF, and the provider gave no result.
    expect(fake.credentials.get.mock.calls[0]![0].publicKey!.extensions!.prf!.eval!.first).toEqual(
      PRF_INPUT,
    );
    expect(fake.prfResults).toHaveLength(0);
  });

  it.each([
    ["no credential", "null"],
    ["authenticator data shorter than 37 bytes", "short-data"],
  ] as const)("refuses %s as a provider error before it derives a key", async (_, answer) => {
    const { fake, ceremonies } = setup(
      answer === "short-data" ? { authenticatorDataBytes: 36 } : {},
    );
    const { credentialId } = await ceremonies.create({ userName: "a", excludeCredentialIds: [] });
    if (answer === "null") fake.credentials.get.mockResolvedValueOnce(null);
    vi.mocked(derivePasskeyWrapKeys).mockClear();

    const error = await ceremonies.get({ credentialId }).catch((reason: unknown) => reason);

    expect(passkeyFailure("confirm", error).code).toBe("PK-confirm-provider-error");
    expect(derivePasskeyWrapKeys).not.toHaveBeenCalled();
    expect(fake.prfResults.every(zeroed)).toBe(true);
  });

  it("refuses another passkey than the bound one", async () => {
    const { fake, ceremonies } = setup();
    const { credentialId } = await ceremonies.create({ userName: "a", excludeCredentialIds: [] });
    const other = await ceremonies.create({ userName: "b", excludeCredentialIds: [] });
    fake.picked = bytesToHex(other.credentialId);
    fake.ignoresAllowList = true;
    vi.mocked(derivePasskeyWrapKeys).mockClear();

    const error = await ceremonies.get({ credentialId }).catch((reason: unknown) => reason);

    expect(ceremonyKind(error)).toBe("other-credential");
    expect(derivePasskeyWrapKeys).not.toHaveBeenCalled();
    expect(fake.prfResults.every(zeroed)).toBe(true);
    expectNoSecret(error, secretsOf(fake, fake.picked));
  });

  it("refuses an excluded passkey at create() as already saved", async () => {
    const { ceremonies } = setup();
    const { credentialId } = await ceremonies.create({ userName: "a", excludeCredentialIds: [] });
    const error = await ceremonies
      .create({ userName: "a", excludeCredentialIds: [credentialId] })
      .catch((reason: unknown) => reason);
    expect(passkeyFailure("create", error).code).toBe("PK-create-already-saved-InvalidStateError");
  });

  it("offers passkeys unless the browser reports no PRF", async () => {
    const offered = async (
      provider: Partial<FakePasskeyProvider>,
      environment: PasskeyEnvironment | null = ENVIRONMENT,
    ) => setup(provider, environment).ceremonies.offersPasskeys();
    expect(await offered({ capabilities: { "extension:prf": false } })).toBe(false);
    expect(await offered({ capabilities: { "extension:prf": true } })).toBe(true);
    // A capability flag is not a promise, and an unknown one is not a refusal: the bound get() decides.
    expect(await offered({ capabilities: {} })).toBe(true);
    expect(await offered({ capabilities: null })).toBe(true);
    expect(await offered({}, null)).toBe(false);
    const noWebAuthn = createPasskeyCeremonies(ENVIRONMENT, undefined, undefined);
    expect(noWebAuthn.supported).toBe(false);
    expect(await noWebAuthn.offersPasskeys()).toBe(false);
    const error = await noWebAuthn
      .create({ userName: "a", excludeCredentialIds: [] })
      .catch((reason: unknown) => reason);
    expect(passkeyFailure("create", error).code).toBe("PK-create-not-supported");
  });

  it("signals an unknown passkey to a browser with the Signal API, and never fails", async () => {
    const { fake, ceremonies } = setup();
    await ceremonies.signalUnknown(Uint8Array.of(0xfb, 0xff, 0x01));
    expect(fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledWith({
      rpId: "localhost",
      credentialId: "-_8B",
    });

    fake.publicKeyCredential.signalUnknownCredential.mockRejectedValueOnce(
      new DOMException("refused", "SecurityError"),
    );
    await expect(ceremonies.signalUnknown(Uint8Array.of(1))).resolves.toBeUndefined();
    const withoutSignal = createPasskeyCeremonies(ENVIRONMENT, fake.credentials, {});
    await expect(withoutSignal.signalUnknown(Uint8Array.of(1))).resolves.toBeUndefined();
  });
});

describe("passkey failures", () => {
  /** [DOMException name, kind at create(), kind at get()]. */
  const BROWSER_FAILURES = [
    ["NotAllowedError", "closed", "closed"],
    ["AbortError", "closed", "closed"],
    ["InvalidStateError", "already-saved", "provider-error"],
    ["NotSupportedError", "not-supported", "not-supported"],
    ["ConstraintError", "not-supported", "not-supported"],
    ["SecurityError", "configuration", "configuration"],
    ["UnknownError", "provider-error", "provider-error"],
  ] as const;

  it.each(BROWSER_FAILURES)(
    "maps %s to one kind at create() and one at get()",
    async (name, createKind, getKind) => {
      const { fake, ceremonies } = setup();
      fake.rejectNext("create", new DOMException("refused", name));
      const created = await ceremonies
        .create({ userName: "a", excludeCredentialIds: [] })
        .catch((reason: unknown) => reason);
      expect(passkeyFailure("create", created)).toMatchObject({
        kind: createKind,
        code: `PK-create-${createKind}-${name}`,
      });

      fake.rejectNext("get", new DOMException("refused", name));
      const confirmed = await ceremonies
        .get({ credentialId: Uint8Array.of(1) })
        .catch((reason: unknown) => reason);
      expect(passkeyFailure("confirm", confirmed)).toMatchObject({
        kind: getKind,
        code: `PK-confirm-${getKind}-${name}`,
      });
    },
  );

  it("names a provider error only by a short safe name", async () => {
    const { fake, ceremonies } = setup();
    // A getter that gives a safe name to the first reads and other text to a later read.
    let reads = 0;
    const shifting = {
      get name() {
        reads += 1;
        return reads <= 2 ? "UnknownError" : "UnknownError nsec1secret";
      },
    };
    const thrown = [
      Object.assign(new Error("extension failed"), { name: "ProviderExtensionError" }),
      Object.assign(new Error("x"), { name: "Bad name; nsec1secret" }),
      "a provider threw a string",
      shifting,
    ];
    const codes = [];
    for (const value of thrown) {
      fake.rejectNext("get", value);
      const error = await ceremonies.get({ credentialId: null }).catch((reason: unknown) => reason);
      codes.push(passkeyFailure("restore", error).code);
    }
    expect(codes).toEqual([
      "PK-restore-provider-error-ProviderExtensionError",
      "PK-restore-provider-error",
      "PK-restore-provider-error",
      "PK-restore-provider-error-UnknownError",
    ]);
    expect(reads).toBe(1);
  });

  it.each([
    ["limited", "limit"],
    ["clock", "clock"],
    ["unauthenticated", "unauthenticated"],
    ["network", "network"],
    ["unavailable", "engine"],
    ["refused", "engine"],
    ["invalid-response", "engine"],
  ] satisfies [RecoveryIndexEngineErrorKind, PasskeyFailureKind][])(
    "maps the store kind %s to %s",
    (storeKind, kind) => {
      const error = new RecoveryIndexEngineError(storeKind, { retryAfterMs: 4_000 });
      expect(passkeyFailure("grow", error)).toEqual({
        step: "grow",
        kind,
        code: `PK-grow-${kind}`,
        retryAfterMs: kind === "limit" ? 4_000 : null,
      });
    },
  );

  it("maps each local kind of an action and a document that does not open", () => {
    const local = [
      "changed",
      "no-secret",
      "other-secret",
      "no-backup",
      "vault-unavailable",
      "device-secret",
      "conflict",
    ] as const;
    for (const kind of local) {
      expect(passkeyFailure("confirm", new PasskeyActionError(kind)).code).toBe(
        `PK-confirm-${kind}`,
      );
    }
    const unopened = new PasskeyVaultFormatError("wrap", "authentication");
    expect(passkeyFailure("restore", unopened).code).toBe("PK-restore-no-backup");
    expect(passkeyFailure("grow", unopened).code).toBe("PK-grow-internal");
  });

  it("gives PK-<step>-internal for any other throw", () => {
    for (const step of STEPS) {
      for (const thrown of [
        new TypeError("bug"),
        "text",
        undefined,
        null,
        { name: "NotAllowedError" },
      ]) {
        expect(passkeyFailure(step, thrown)).toEqual({
          step,
          kind: "internal",
          code: `PK-${step}-internal`,
          retryAfterMs: null,
        });
      }
    }
  });

  it("writes one console line with the code only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const other = [
      vi.spyOn(console, "error").mockImplementation(() => undefined),
      vi.spyOn(console, "log").mockImplementation(() => undefined),
      vi.spyOn(console, "info").mockImplementation(() => undefined),
    ];
    const { fake, ceremonies, credentialId } = await enroll();
    const secrets = secretsOf(fake, bytesToHex(credentialId));
    // A browser message is provider text. It goes to no thrown value and no log.
    fake.rejectNext("get", new DOMException(`refused ${secrets[0]}`, "NotAllowedError"));
    const closed = await ceremonies.get({ credentialId }).catch((reason: unknown) => reason);
    expectNoSecret(closed, secrets);

    const failures = [
      reportPasskeyFailure("confirm", closed),
      reportPasskeyFailure("grow", new Error(`bug with ${secrets.join(" ")}`)),
    ];

    expect(failures.map(({ code }) => code)).toEqual([
      "PK-confirm-closed-NotAllowedError",
      "PK-grow-internal",
    ]);
    expect(warn.mock.calls).toEqual([
      ["passkey action failed", "PK-confirm-closed-NotAllowedError"],
      ["passkey action failed", "PK-grow-internal"],
    ]);
    for (const spy of other) expect(spy).not.toHaveBeenCalled();
    expectNoSecret(failures, secrets);
  });

  it("shows a closed prompt as a notice, never as an error, and hides a save without a secret", () => {
    const styles = Object.fromEntries(
      PASSKEY_FAILURE_KINDS.map((kind) => [kind, passkeyFailureStyle(kind)]),
    );
    expect(styles).toMatchObject({ closed: "notice", "no-secret": "hidden" });
    const errors = PASSKEY_FAILURE_KINDS.filter(
      (kind) => kind !== "closed" && kind !== "no-secret",
    );
    expect(errors.map(passkeyFailureStyle)).toEqual(errors.map(() => "error"));
    expect(PASSKEY_FAILURE_KINDS).toHaveLength(22);
  });
});

describe("zeroPasskeyWrapKeys", () => {
  it("zeroes the wrapping key and the locator secret key", () => {
    const keys: PasskeyWrapKeys = derivePasskeyWrapKeys(
      new Uint8Array(32).fill(7),
      "bitcaster-local",
    );
    zeroPasskeyWrapKeys(keys);
    expect(keys.wrappingKey.every((byte) => byte === 0)).toBe(true);
    expect(keys.locatorSecretKey.every((byte) => byte === 0)).toBe(true);
  });
});
