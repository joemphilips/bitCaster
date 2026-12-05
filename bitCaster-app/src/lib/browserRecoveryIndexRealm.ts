import {
  isRecoveryIndexRealm,
  RECOVERY_INDEX_REALMS,
  type RecoveryIndexRealm,
} from "@bitcaster/client-sdk/recoveryIndexEngine";

/** The realm of this build. A development build without one uses the local realm. */
export function browserRecoveryIndexRealm(
  env: { readonly VITE_RECOVERY_INDEX_REALM?: string; readonly DEV?: boolean } = import.meta.env,
): RecoveryIndexRealm | null {
  const value = env.VITE_RECOVERY_INDEX_REALM;
  if (value === undefined || value === "")
    return env.DEV === true ? RECOVERY_INDEX_REALMS.local : null;
  return isRecoveryIndexRealm(value) ? value : null;
}
