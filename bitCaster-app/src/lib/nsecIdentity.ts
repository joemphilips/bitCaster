import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";

export interface NsecIdentity {
  privateKeyHex: string;
  publicKey: string;
}

export function resolveNsecIdentity(nsec: string | null | undefined): NsecIdentity | null {
  if (!nsec) return null;
  try {
    return nsecIdentity(nsec);
  } catch {
    return null;
  }
}

export function nsecIdentity(nsec: string): NsecIdentity {
  const privateKey = privateKeyBytesFromNsec(nsec);
  return {
    privateKeyHex: bytesToHex(privateKey),
    publicKey: getPublicKey(privateKey),
  };
}

function privateKeyBytesFromNsec(nsec: string): Uint8Array {
  const trimmed = nsec.trim();
  if (trimmed.startsWith("nsec1")) {
    const decoded = nip19.decode(trimmed);
    if (decoded.type !== "nsec") throw new Error("Expected an nsec private key");
    return decoded.data;
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return hexToBytes(trimmed);
  }
  throw new Error("Expected an nsec1... or 64-character hex private key");
}
