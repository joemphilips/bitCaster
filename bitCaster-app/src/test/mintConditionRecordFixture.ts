import { decodeCtfEnumAttestation } from "@bitcaster/client-sdk/ctfConditionRegistration";
import {
  readMintConditionResolution,
  type ConditionResolution,
} from "@bitcaster/client-sdk/conditionResolution";

/**
 * The verified mint record of a one-oracle market, read from its NUT-CTF
 * condition info. Without an attestation, the mint has no result.
 */
export function mintConditionRecordFixture(
  conditionId: string,
  announcementTlvHex: string,
  attestation?: unknown,
): ConditionResolution {
  return readMintConditionResolution({
    condition: {
      condition_id: conditionId,
      threshold: 1,
      collateral: "msat",
      announcements: [announcementTlvHex],
      ...(attestation === undefined ? {} : { attestation }),
    },
    mintUrl: "https://mint.example",
    conditionId,
    allowInsecureLoopbackHttp: false,
  });
}

/** The NUT-CTF attestation of a mint that recorded this signed DLC attestation body. */
export function mintRecordedAttestationFixture(attestationHex: string) {
  const decoded = decodeCtfEnumAttestation(attestationHex);
  return {
    status: "attested",
    winning_outcome: decoded.outcome,
    oracle_sigs: [
      {
        oracle_pubkey: decoded.oraclePublicKey,
        oracle_sig: decoded.signature,
        outcome: decoded.outcome,
      },
    ],
  };
}
