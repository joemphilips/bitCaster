import { safeNostrDataImageUrl } from "@bitcaster/client-sdk/nostrProfilePage";
import { useSettingsStore } from "@/stores/settings";

/** A refresh keeps the cached avatar only for the same signer. */
export function useOwnAvatarLoading(pubkey: string | null, loading?: boolean) {
  return useSettingsStore((s) => {
    const status = s.nostrProfileFetchStatus;
    const pending = loading ?? (status === "fetching" || status === "idle");
    return pending && (!pubkey || s.nostrProfile?.pubkey !== pubkey);
  });
}

/**
 * The image URL of the user's own profile, or undefined.
 *
 * Only the key owner signs that profile, so any absolute http or https URL is
 * accepted, also a local or private host. A `data:` image URI follows the SDK
 * rule for every profile picture. Other schemes and URLs with credentials are
 * refused. Use `safeNostrProfilePictureUrl` for another user's profile.
 */
export function ownProfileImageUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const input = value.trim();
  if (!/^https?:\/\//i.test(input)) return safeNostrDataImageUrl(input) ?? undefined;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}
