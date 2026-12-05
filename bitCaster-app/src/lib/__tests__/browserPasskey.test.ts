import { describe, expect, it, vi } from "vitest";
import {
  browserPasskeyEnvironment,
  createPasskeyCeremonies,
  PasskeyCeremonyError,
  type PasskeyCeremonies,
  type PasskeyCeremonyFailure,
  type PasskeyEnvironment,
} from "../browserPasskey";

const ENVIRONMENT: PasskeyEnvironment = { realm: "bitcaster-local", rpId: "localhost" };
const CREATED_ID = Uint8Array.of(0xc1, 0xc2, 0xc3);
const OTHER_ID = Uint8Array.of(0x0d);
const PRF_OUTPUT = new Uint8Array(32).fill(0x5a);
const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
/** A browser with `PublicKeyCredential` but no capability probe. */
const NO_PROBE = {};

function assertion({
  id = CREATED_ID,
  rawId = id.slice().buffer,
  flags = USER_PRESENT | USER_VERIFIED,
  prf = PRF_OUTPUT,
  dataBytes = 37,
}: {
  id?: Uint8Array;
  rawId?: unknown;
  flags?: number;
  prf?: Uint8Array | null;
  dataBytes?: number;
} = {}): Credential {
  const authenticatorData = new Uint8Array(dataBytes);
  authenticatorData[32] = flags;
  return {
    type: "public-key",
    rawId,
    response: { authenticatorData: authenticatorData.buffer },
    getClientExtensionResults: () =>
      prf === null ? {} : { prf: { results: { first: prf.slice().buffer } } },
  } as unknown as Credential;
}

function fakeCredentials(
  get: () => Promise<Credential | null>,
  create: () => Promise<Credential | null> = async () =>
    ({ type: "public-key", rawId: CREATED_ID.slice().buffer }) as unknown as Credential,
) {
  return {
    create: vi.fn(async (_options: CredentialCreationOptions) => create()),
    get: vi.fn(async (_options: CredentialRequestOptions) => get()),
  };
}

/** Enrollment: create(), then a get() bound to the new credential. */
async function enroll(credentials: ReturnType<typeof fakeCredentials>) {
  const ceremonies = createPasskeyCeremonies(ENVIRONMENT, credentials, NO_PROBE);
  const { credentialId } = await ceremonies.create({
    userName: "bitCaster",
    excludeCredentialIds: [],
  });
  return ceremonies.get({ credentialId });
}

async function failure(ceremony: Promise<unknown>): Promise<PasskeyCeremonyFailure> {
  const error: unknown = await ceremony.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(PasskeyCeremonyError);
  return (error as PasskeyCeremonyError).failure;
}

/** The failures of create() and of a restore get(). */
async function failures(ceremonies: PasskeyCeremonies): Promise<PasskeyCeremonyFailure[]> {
  return [
    await failure(ceremonies.create({ userName: "bitCaster", excludeCredentialIds: [] })),
    await failure(ceremonies.get({ credentialId: null })),
  ];
}

/** The expected PRF extension input, written out here so the test does not reuse the SDK. */
function prfEval(realm: string) {
  return {
    prf: { eval: { first: new TextEncoder().encode(`bitcaster/passkey-vault/v1/prf/${realm}`) } },
  };
}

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

  it("uses the local realm only for a development build without a realm", () => {
    expect(browserPasskeyEnvironment({ DEV: true })).toEqual({
      realm: "bitcaster-local",
      rpId: "localhost",
    });
    expect(browserPasskeyEnvironment({ DEV: false })).toBeNull();
    expect(browserPasskeyEnvironment({ VITE_RECOVERY_INDEX_REALM: "bitcaster.market" })).toBeNull();
  });
});

describe("passkey ceremonies", () => {
  it("creates a discoverable credential with the PRF extension and required user verification", async () => {
    const credentials = fakeCredentials(async () => assertion());
    const ceremonies = createPasskeyCeremonies(ENVIRONMENT, credentials, NO_PROBE);

    const created = await ceremonies.create({
      userName: "bitCaster npub1abc",
      excludeCredentialIds: [OTHER_ID],
    });
    await ceremonies.create({ userName: "bitCaster npub1abc", excludeCredentialIds: [] });

    expect(created.credentialId).toEqual(CREATED_ID);
    const [first, second] = credentials.create.mock.calls.map(([options]) => options.publicKey!);
    expect(first!.rp).toEqual({ id: "localhost", name: "bitCaster" });
    expect(first!.user.name).toBe("bitCaster npub1abc");
    expect((first!.user.id as Uint8Array).byteLength).toBe(16);
    expect(first!.user.id).not.toEqual(second!.user.id);
    expect(first!.authenticatorSelection).toEqual({
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    });
    expect(first!.excludeCredentials).toEqual([{ type: "public-key", id: OTHER_ID }]);
    expect(first!.extensions).toEqual({ prf: {} });
    expect(credentials.get).not.toHaveBeenCalled();
  });

  it("returns the PRF output of a get() bound to the new credential", async () => {
    const credentials = fakeCredentials(async () => assertion());

    const result = await enroll(credentials);

    expect(result.credentialId).toEqual(CREATED_ID);
    expect(result.prfOutput).toEqual(PRF_OUTPUT);
    const options = credentials.get.mock.calls[0]![0].publicKey!;
    expect(options.rpId).toBe("localhost");
    expect(options.userVerification).toBe("required");
    expect(options.allowCredentials).toEqual([{ type: "public-key", id: CREATED_ID }]);
    expect(options.extensions).toEqual(prfEval("bitcaster-local"));
  });

  it("asks a restore get() for any discoverable credential with the same PRF input", async () => {
    const credentials = fakeCredentials(async () => assertion({ id: OTHER_ID }));
    const ceremonies = createPasskeyCeremonies(
      { realm: "bitcaster-production", rpId: "bitcaster.market" },
      credentials,
      NO_PROBE,
    );

    const result = await ceremonies.get({ credentialId: null });

    expect(result).toEqual({ credentialId: OTHER_ID, prfOutput: PRF_OUTPUT });
    const options = credentials.get.mock.calls[0]![0].publicKey!;
    expect(options).not.toHaveProperty("allowCredentials");
    expect(options.rpId).toBe("bitcaster.market");
    expect(options.userVerification).toBe("required");
    expect(options.extensions).toEqual(prfEval("bitcaster-production"));
  });

  it("offers no enrollment without a PRF result or without the user verification flag", async () => {
    const withoutPrf = fakeCredentials(async () => assertion({ prf: null }));
    const withoutUv = fakeCredentials(async () => assertion({ flags: USER_PRESENT }));

    expect(await failure(enroll(withoutPrf))).toBe("no-prf");
    expect(await failure(enroll(withoutUv))).toBe("no-user-verification");
  });

  it.each([
    ["another credential", { id: OTHER_ID }],
    ["a credential id that is not a buffer", { rawId: "wcLD" }],
    ["authenticator data shorter than 37 bytes", { dataBytes: 36 }],
    ["a PRF output of another length", { prf: new Uint8Array(31) }],
  ] as const)("refuses an assertion with %s", async (_case, fault) => {
    expect(await failure(enroll(fakeCredentials(async () => assertion(fault))))).toBe("other");
  });

  it.each([
    ["NotAllowedError", "cancelled"],
    ["AbortError", "cancelled"],
    ["NotSupportedError", "not-supported"],
    ["SecurityError", "other"],
    ["InvalidStateError", "other"],
  ] as const)("maps the browser failure %s to %s", async (name, expected) => {
    const rejecting = async (): Promise<Credential | null> => {
      throw new DOMException("", name);
    };
    const ceremonies = createPasskeyCeremonies(
      ENVIRONMENT,
      fakeCredentials(rejecting, rejecting),
      NO_PROBE,
    );

    expect(await failures(ceremonies)).toEqual([expected, expected]);
  });

  it("maps another error and a missing credential to other", async () => {
    const typeError = async (): Promise<Credential | null> => {
      throw new TypeError("");
    };
    const missing = async () => null;

    expect(
      await failures(
        createPasskeyCeremonies(ENVIRONMENT, fakeCredentials(typeError, typeError), NO_PROBE),
      ),
    ).toEqual(["other", "other"]);
    expect(
      await failures(
        createPasskeyCeremonies(ENVIRONMENT, fakeCredentials(missing, missing), NO_PROBE),
      ),
    ).toEqual(["other", "other"]);
  });

  it("is not supported without an RP ID, the credentials API, or PublicKeyCredential", async () => {
    const credentials = fakeCredentials(async () => assertion());
    const unsupported = [
      createPasskeyCeremonies(null, credentials, NO_PROBE),
      createPasskeyCeremonies(ENVIRONMENT, undefined, NO_PROBE),
      createPasskeyCeremonies(ENVIRONMENT, credentials, undefined),
    ];

    expect(createPasskeyCeremonies(ENVIRONMENT, credentials, NO_PROBE).supported).toBe(true);
    for (const ceremonies of unsupported) {
      expect(ceremonies.supported).toBe(false);
      expect(await ceremonies.offersEnrollment()).toBe(false);
      expect(await failures(ceremonies)).toEqual(["not-supported", "not-supported"]);
    }
    expect(credentials.create).not.toHaveBeenCalled();
    expect(credentials.get).not.toHaveBeenCalled();
  });

  const probe = (capabilities: () => Promise<Record<string, boolean>>) => ({
    getClientCapabilities: capabilities,
  });
  it.each([
    ["no capability probe", NO_PROBE, true],
    ["a PRF capability", probe(async () => ({ "extension:prf": true })), true],
    ["no PRF entry", probe(async () => ({})), true],
    ["a failed probe", probe(() => Promise.reject(new Error("probe"))), true],
    // A desktop without platform UV can still use a phone through hybrid transport.
    [
      "no platform UV",
      probe(async () => ({ "extension:prf": true, userVerifyingPlatformAuthenticator: false })),
      true,
    ],
    ["a PRF capability of false", probe(async () => ({ "extension:prf": false })), false],
  ] as const)(
    "decides the enrollment offer with %s",
    async (_case, publicKeyCredential, offered) => {
      const credentials = fakeCredentials(async () => assertion());
      const ceremonies = createPasskeyCeremonies(ENVIRONMENT, credentials, publicKeyCredential);

      expect(await ceremonies.offersEnrollment()).toBe(offered);
      expect(credentials.create).not.toHaveBeenCalled();
    },
  );
});
