/**
 * The app language for the push service worker (public/push-sw.js; ADR-059 decision 6). The worker
 * cannot read localStorage, where the app keeps the language that the user chose, so the app also
 * writes the language to one Cache Storage entry, which the worker reads. Workbox removes only its
 * own precache caches. The worker script repeats these two names.
 */
export const APP_LANGUAGE_CACHE = "bitcaster-app-language";
export const APP_LANGUAGE_KEY = "/app-language";

/** Without Cache Storage or after a failed write, the worker uses the browser languages. */
export async function shareAppLanguage(language: string): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const cache = await caches.open(APP_LANGUAGE_CACHE);
    await cache.put(APP_LANGUAGE_KEY, new Response(language));
  } catch {
    // The worker uses the browser languages.
  }
}
