import { useToastStore } from "@/stores/toast";

/** Copy the npub. Report success only after the clipboard write completes. */
export async function copyNpub(
  npub: string,
  copiedMessage: string,
  failedMessage: string,
): Promise<void> {
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
    await navigator.clipboard.writeText(npub);
    useToastStore.getState().addToast({ type: "success", message: copiedMessage });
  } catch {
    useToastStore.getState().addToast({ type: "error", message: failedMessage });
  }
}
