import { useEffect } from "react";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { syncPushRegistration } from "@/lib/pushRegistration";

/**
 * Check the push registration of the logged-in account at start and each time the tab shows
 * again (ADR-059 decision 9). One check runs at a time. A failure shows nothing; the next check
 * repeats the sequence.
 */
export function usePushRegistrationSync(): void {
  const subject = useConnectedSignerPubkey();

  useEffect(() => {
    const signer = getNdk().signer;
    if (subject === null || !signer) return;
    // The engine client signs with the signer whose key the check compares with the record.
    const account = { signer, engine: createAuthenticatedBrowserEngineClient(signer) };
    let running = false;
    const done = () => {
      running = false;
    };
    const check = () => {
      if (running || document.visibilityState === "hidden") return;
      running = true;
      syncPushRegistration(account).then(done, done);
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, [subject]);
}
