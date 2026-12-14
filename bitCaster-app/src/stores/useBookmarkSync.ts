import { useEffect } from "react";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { useBookmarkStore } from "./bookmarks";

/**
 * Reads the engine bookmarks of the logged-in account at login and when the
 * tab becomes visible again, so an automatic bookmark or a change in another
 * browser shows (ADR-059 decision 1). A logout clears the list. Mount this once
 * at the application root.
 */
export function useBookmarkSync(): void {
  const subject = useConnectedSignerPubkey();
  useEffect(() => {
    const load = () => void useBookmarkStore.getState().load(subject);
    load();
    if (subject === null) return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [subject]);
}
