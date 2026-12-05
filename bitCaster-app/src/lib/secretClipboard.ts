const SECRET_CLIPBOARD_CLEAR_MS = 60_000;

/**
 * Copy a secret, and return whether the clipboard accepted it. After 60 s,
 * clear the clipboard if it still holds the secret. The clear does not depend
 * on the view that copied the secret.
 */
export async function copySecretToClipboard(secret: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(secret);
  } catch {
    return false;
  }
  window.setTimeout(() => void clearSecretFromClipboard(secret), SECRET_CLIPBOARD_CLEAR_MS);
  return true;
}

/**
 * A browser refuses clipboard access to a page without focus. Such a clear
 * waits for the next focus. A refusal to a focused page ends the clear, so a
 * paste prompt does not open at each focus.
 */
async function clearSecretFromClipboard(secret: string): Promise<void> {
  try {
    if ((await navigator.clipboard.readText()) === secret) {
      await navigator.clipboard.writeText("");
    }
  } catch {
    if (document.hasFocus()) return;
    window.addEventListener("focus", () => void clearSecretFromClipboard(secret), { once: true });
  }
}
