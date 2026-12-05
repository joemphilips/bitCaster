import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import type { NostrSignerMode } from "@/types/settings";
import { generateSecretKey, nip19 } from "nostr-tools";
import {
  disconnectNostrSigner,
  hasInstalledNostrSigner,
  fetchAndStoreNostrProfile,
  loginWithExtension,
  loginWithNsec,
  loginWithNsecOrNcryptsec,
  rehydrateNostrSigner,
} from "@/lib/nostr";

import {
  beginNostrIdentityAttempt,
  captureNostrIdentityAttempt,
  type NostrIdentityAttempt,
} from "./nostrIdentityAttempt";
import type { NostrIdentityState } from "@/stores/settings";
import { nsecIdentity } from "./nsecIdentity";

export { resolveNsecIdentity } from "./nsecIdentity";

export interface IdentityActionResult {
  superseded?: boolean;
  ok: boolean;
  error?: string;
}

export interface CreatorPubkeyInput {
  nostrSignerMode: NostrSignerMode;
  nsecSecret: string | null | undefined;
  nostrProfilePubkey?: string | null | undefined;
}

let rehydratePromise: Promise<void> | null = null;

export function resolveCreatorPubkey(input: CreatorPubkeyInput): string | null {
  return resolveSignerPubkey(input);
}

function resolveSignerPubkey(input: CreatorPubkeyInput): string | null {
  if (input.nostrSignerMode === "nsec" && input.nsecSecret) {
    try {
      return nsecIdentity(input.nsecSecret).publicKey;
    } catch {
      return normalizePubkey(input.nostrProfilePubkey);
    }
  }

  if (input.nostrSignerMode === "nip07") {
    return normalizePubkey(input.nostrProfilePubkey);
  }

  return null;
}

function normalizePubkey(pubkey: string | null | undefined): string | null {
  const normalized = pubkey?.trim().toLowerCase();
  return normalized && /^[0-9a-f]{64}$/.test(normalized) ? normalized : null;
}

function waitForSettingsHydration(): Promise<void> {
  if (useSettingsStore.persist.hasHydrated()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const unsubscribe = useSettingsStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

export function rehydratePersistedNostrIdentity(): Promise<void> {
  // Capture before hydration: a later explicit user action takes precedence.
  if (!rehydratePromise) {
    const attempt = captureNostrIdentityAttempt();
    rehydratePromise = waitForSettingsHydration().then(() => {
      if (attempt.isCurrent()) return rehydrateNostrSigner(attempt);
    });
  }
  return rehydratePromise;
}

/**
 * A browser-local key without a backup has no other copy. Removing the
 * identity deletes it, so the user must confirm first.
 */
export function nostrLogoutNeedsBackupConfirmation(
  identity: Pick<NostrIdentityState, "nostrSignerMode" | "signerBackupState">,
): boolean {
  return identity.nostrSignerMode === "nsec" && identity.signerBackupState === "needs_backup";
}

export function disconnectNostrIdentity(): void {
  disconnectNostrSigner();
  useSettingsStore.getState().commitNostrIdentity(
    {
      nostrSignerMode: "none",
      nsecSecret: null,
      signerSource: "none",
      signerBackupState: "none",
    },
    null,
  );
}

export async function refreshNostrProfile(): Promise<void> {
  await fetchAndStoreNostrProfile();
}

async function connectIdentity(
  install: (
    attempt: NostrIdentityAttempt,
    commit: (nsec: string | null, publicKey: string) => void,
  ) => Promise<unknown>,
  identity: Omit<NostrIdentityState, "nsecSecret">,
  error: string,
): Promise<IdentityActionResult> {
  const attempt = beginNostrIdentityAttempt();
  const settings = useSettingsStore.getState();
  settings.setSignerConnectionStatus("connecting");
  try {
    await install(attempt, (nsecSecret, publicKey) => {
      attempt.requireCurrent();
      useSettingsStore.getState().commitNostrIdentity({ ...identity, nsecSecret }, publicKey);
    });
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    void refreshNostrProfile();
    return { ok: true };
  } catch {
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    // A refused replacement does not delete the previous key or provenance.
    useSettingsStore
      .getState()
      .setSignerConnectionStatus(hasInstalledNostrSigner() ? "connected" : "disconnected");
    return { ok: false, error };
  }
}

export async function userConnectNostrSignerMode(
  mode: NostrSignerMode,
): Promise<IdentityActionResult> {
  switch (mode) {
    case "nip07":
      return connectIdentity(
        (attempt, onCommit) => loginWithExtension({ attempt, onCommit }),
        { nostrSignerMode: "nip07", signerSource: "nip07", signerBackupState: "confirmed" },
        "Failed to connect with NIP-07 extension",
      );
    case "none":
      disconnectNostrIdentity();
      return { ok: true };
    case "nsec":
      return { ok: false, error: "A private key is required." };
    default:
      throw new Error("Unsupported signer mode.");
  }
}

export async function userConnectNsecIdentity(
  nsec: string,
  passphrase?: string,
): Promise<IdentityActionResult> {
  return connectIdentity(
    (attempt, onCommit) => loginWithNsecOrNcryptsec(nsec, passphrase, { attempt, onCommit }),
    { nostrSignerMode: "nsec", signerSource: "user-nsec", signerBackupState: "confirmed" },
    "Invalid private key or connection failed",
  );
}

export async function createGeneratedNostrIdentity(): Promise<IdentityActionResult> {
  return connectIdentity(
    (attempt, onCommit) =>
      loginWithNsec(nip19.nsecEncode(generateSecretKey()), { attempt, onCommit }),
    {
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
    },
    "Failed to create Nostr key",
  );
}

/**
 * Store the key of a passkey vault (ADR-055). The caller checks the device in
 * the same task. This changes no live signer: `installPasskeyNostrKey` then
 * installs it, as a page load does. A restored key needs a written backup, so
 * Settings shows its backup section as for a generated key.
 */
export function commitPasskeyNostrKey(nsec: string, publicKey: string): NostrIdentityAttempt {
  // Earlier identity work in this tab stops, so it cannot replace the restored key.
  const attempt = beginNostrIdentityAttempt();
  const settings = useSettingsStore.getState();
  // A restored secret gets no backup dialog (ADR-017 amendment 2026-12-05).
  settings.recordSignerBackupDialogShown(publicKey);
  settings.commitNostrIdentity(
    {
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
      nsecSecret: nsec,
    },
    publicKey,
  );
  settings.setSignerConnectionStatus("connecting");
  return attempt;
}

/** Install the signer of a key that `commitPasskeyNostrKey` stored. A failure keeps the stored key. */
export async function installPasskeyNostrKey(
  nsec: string,
  attempt: NostrIdentityAttempt,
): Promise<void> {
  try {
    await loginWithNsec(nsec, {
      attempt,
      onCommit: (_nsec, publicKey) => useSettingsStore.getState().confirmNostrIdentity(publicKey),
    });
    if (attempt.isCurrent()) void refreshNostrProfile();
  } catch {
    if (attempt.isCurrent()) useSettingsStore.getState().setSignerConnectionStatus("disconnected");
  }
}

/** The public key that the NIP-07 extension gives now, or null when it gives none. */
export async function currentExtensionPublicKey(): Promise<string | null> {
  const extension = (window as { nostr?: { getPublicKey?: () => Promise<unknown> } }).nostr;
  try {
    const publicKey = await extension?.getPublicKey?.();
    return normalizePubkey(typeof publicKey === "string" ? publicKey : null);
  } catch {
    return null;
  }
}

export async function createImplicitWalletAndNostrIdentity(): Promise<IdentityActionResult> {
  const wallet = useWalletStore.getState();
  const attempt = captureNostrIdentityAttempt();
  try {
    await wallet.ensureImplicitWallet();
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    if (useSettingsStore.getState().nostrSignerMode === "none") {
      const result = await createGeneratedNostrIdentity();
      if (!result.ok) return result;
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to create local wallet",
    };
  }
}
