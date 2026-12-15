// The push handlers of the app service worker. The Workbox service worker that the build makes
// imports this classic script beside its precache (vite.config.ts, workbox.importScripts).
//
// The worker has no wallet access: it makes no network request, and the only browser storage
// that it reads is the app language entry that the app writes (src/lib/serviceWorkerLanguage.ts).
// The push payload is untrusted. A payload that does not name a known notice shows a generic
// notice. A click opens only a market route that this script builds from a valid condition
// ID, else the home page.
(() => {
  const CONDITION_ID = /^[0-9a-f]{64}$/;
  const KINDS = ["resolved", "created"];
  const GENERIC_TAG = "bitcaster-notice";
  // The engine cuts titles and names to 100 characters. This script cuts them again.
  const TEXT_LENGTH_MAX = 100;

  // The app languages (src/i18n).
  const TEXT = {
    en: {
      resolved: (title, outcome) => `Resolved: ${title} - ${outcome}`,
      resolvedPlain: "A bookmarked market resolved",
      created: (name, title) => `${name} created ${title}`,
      createdPlain: "A user you follow created a market",
      generic: "bitCaster has a new notice",
    },
    ja: {
      resolved: (title, outcome) => `結果判定済み: ${title} - ${outcome}`,
      resolvedPlain: "ブックマークしたマーケットの結果が判定されました",
      created: (name, title) => `${name} が「${title}」を作成しました`,
      createdPlain: "フォロー中のユーザーがマーケットを作成しました",
      generic: "bitCaster に新しいお知らせがあります",
    },
  };

  // The language that the user chose in the app. The app writes it to this Cache Storage entry.
  const APP_LANGUAGE_CACHE = "bitcaster-app-language";
  const APP_LANGUAGE_KEY = "/app-language";

  // Without an app language, the browser languages, as the app does when the user chose none.
  const browserLanguage = () => {
    const { languages, language: first } = self.navigator;
    for (const tag of languages?.length ? languages : [first]) {
      const primary = String(tag).toLowerCase().split("-")[0];
      if (Object.hasOwn(TEXT, primary)) return primary;
    }
    return "en";
  };

  const language = async () => {
    try {
      const entry = await self.caches.match(APP_LANGUAGE_KEY, { cacheName: APP_LANGUAGE_CACHE });
      const chosen = await entry?.text();
      if (typeof chosen === "string" && Object.hasOwn(TEXT, chosen)) return chosen;
    } catch {
      // Use the browser languages.
    }
    return browserLanguage();
  };

  // One line of at most TEXT_LENGTH_MAX characters, or undefined.
  const plainText = (value) => {
    if (typeof value !== "string") return undefined;
    const line = value.replace(/\p{Cc}+/gu, " ").trim();
    return Array.from(line).slice(0, TEXT_LENGTH_MAX).join("").trim() || undefined;
  };

  const readPayload = (data) => {
    try {
      const payload = JSON.parse(data?.text() ?? "");
      return payload !== null && typeof payload === "object" && !Array.isArray(payload)
        ? payload
        : {};
    } catch {
      return {};
    }
  };

  const noticeOf = (payload, text) => {
    const { noticeId, kind, conditionId } = payload;
    if (
      !KINDS.includes(kind) ||
      typeof conditionId !== "string" ||
      !CONDITION_ID.test(conditionId) ||
      noticeId !== `${conditionId}-${kind}`
    )
      return { title: text.generic, tag: GENERIC_TAG, data: {} };
    // Titles come only with the titles setting of the account. Both parts or none show.
    const title = plainText(payload.title);
    const detail = plainText(kind === "resolved" ? payload.outcome : payload.creatorName);
    const heading =
      kind === "resolved"
        ? title && detail
          ? text.resolved(title, detail)
          : text.resolvedPlain
        : title && detail
          ? text.created(detail, title)
          : text.createdPlain;
    // The notice ID is the tag, so a repeat of the notice replaces it.
    return { title: heading, tag: noticeId, data: { conditionId } };
  };

  self.addEventListener("push", (event) => {
    event.waitUntil(
      (async () => {
        const lang = await language();
        const notice = noticeOf(readPayload(event.data), TEXT[lang]);
        await self.registration.showNotification(notice.title, {
          tag: notice.tag,
          data: notice.data,
          lang,
          icon: "/pwa-192x192.png",
        });
      })().catch(() => undefined),
    );
  });

  const routeOf = (data) => {
    const conditionId = data?.conditionId;
    return typeof conditionId === "string" && CONDITION_ID.test(conditionId)
      ? `/markets/${conditionId}`
      : "/";
  };

  // Focus an app window: one that shows the route, else the last focused one, which then
  // navigates to the route. Open a window when none is open or the navigation fails.
  const openRoute = async (route) => {
    const url = new URL(route, self.location.origin).href;
    try {
      const windows = await self.clients.matchAll({ type: "window" });
      const atRoute = windows.find((client) => new URL(client.url).pathname === route);
      if (atRoute) {
        await atRoute.focus();
        return;
      }
      if (windows[0]) {
        const focused = await windows[0].focus();
        await focused.navigate(url);
        return;
      }
    } catch {
      // Open a new window below.
    }
    await self.clients.openWindow(url);
  };

  self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil(openRoute(routeOf(event.notification.data)).catch(() => undefined));
  });
})();
