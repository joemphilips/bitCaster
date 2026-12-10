import { useSettingsStore } from "@/stores/settings";

/** The hex public key of the connected signer, also for a key without a relay profile. */
export function useConnectedSignerPubkey(): string | null {
  return useSettingsStore((s) =>
    s.signerConnectionStatus === "connected" ? s.signerPublicKey : null,
  );
}
