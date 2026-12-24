// Workbox imports this script before it registers its own claim listener.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Before claim, only windows from the previous worker are controlled.
      // On the first installation this list is empty.
      const windows = await self.clients.matchAll({ type: "window" });
      await self.clients.claim();
      // Navigation waits for activation to finish. A window can close in the meantime.
      for (const client of windows) client.navigate(client.url).catch(() => null);
    })(),
  );
});
