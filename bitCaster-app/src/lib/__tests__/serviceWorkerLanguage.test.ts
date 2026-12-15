import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { APP_LANGUAGE_CACHE, APP_LANGUAGE_KEY } from "../serviceWorkerLanguage";

// ADR-059 decision 6: the push service worker shows a notice in the app language. The worker cannot
// read localStorage, so the app keeps its language in Cache Storage, which the worker reads
// (src/__tests__/pushServiceWorker.test.ts reads the same entry).

function fakeCaches() {
  const stored = new Map<string, string>();
  let wrote = () => {};
  vi.stubGlobal("caches", {
    open: async (name: string) => ({
      put: async (key: string, response: Response) => {
        stored.set(`${name} ${key}`, await response.text());
        wrote();
      },
    }),
  });
  return {
    read: () => stored.get(`${APP_LANGUAGE_CACHE} ${APP_LANGUAGE_KEY}`),
    /** Settles at the next completed write. */
    nextWrite: () => new Promise<void>((resolve) => (wrote = resolve)),
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await i18n.changeLanguage("en");
});

it("gives the service worker the language that the user chooses in the app", async () => {
  const storage = fakeCaches();
  for (const language of ["ja", "en"]) {
    const written = storage.nextWrite();
    await i18n.changeLanguage(language);
    await written;
    expect(storage.read()).toBe(language);
  }
});
