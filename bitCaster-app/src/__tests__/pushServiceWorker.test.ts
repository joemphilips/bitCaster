// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { APP_LANGUAGE_CACHE, APP_LANGUAGE_KEY } from "@/lib/serviceWorkerLanguage";

// The build imports this classic script into the Workbox service worker (vite.config.ts).
const WORKER_SCRIPT = readFileSync("public/push-sw.js", "utf8");
const ORIGIN = "https://app.example";
const CONDITION_ID = "0a".repeat(32);
const MARKET_URL = `${ORIGIN}/markets/${CONDITION_ID}`;
const HOME_URL = `${ORIGIN}/`;
// The members of the worker scope that the handlers can use. No network. The only storage that
// the worker reads is the app language entry in Cache Storage.
const ALLOWED_SCOPE_MEMBERS = [
  "addEventListener",
  "caches",
  "clients",
  "location",
  "navigator",
  "registration",
];

type Shown = {
  title: string;
  options: { body?: string; tag?: string; data?: unknown; lang?: string };
};
type Listener = (event: object) => void;

class FakeWindow {
  readonly calls: string[] = [];
  constructor(
    public url: string,
    private readonly navigateFails = false,
  ) {}
  async focus() {
    this.calls.push("focus");
    return this;
  }
  async navigate(url: string) {
    this.calls.push(`navigate ${url}`);
    if (this.navigateFails) throw new TypeError("not controlled");
    this.url = url;
    return this;
  }
}

const NOW = Date.UTC(2027, 0, 7, 12);
class FixedDate extends Date {
  static now() {
    return NOW;
  }
}

// Runs the script in its own context with a fake worker scope. The context has no
// indexedDB, fetch or localStorage, and the scope records each member read. Cache Storage holds
// only the app language that the app wrote, if any.
function startWorker({
  languages = ["en-US"],
  appLanguage = undefined as string | undefined,
  windows = [] as FakeWindow[],
  showRefused = false,
} = {}) {
  const listeners = new Map<string, Listener>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const scopeReads = new Set<string>();
  const scope = {
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    location: new URL(`${ORIGIN}/sw.js`),
    navigator: { language: languages[0], languages },
    caches: {
      match: async (key: string, options?: { cacheName?: string }) =>
        appLanguage !== undefined &&
        key === APP_LANGUAGE_KEY &&
        options?.cacheName === APP_LANGUAGE_CACHE
          ? new Response(appLanguage)
          : undefined,
    },
    registration: {
      showNotification: async (title: string, options: Shown["options"]) => {
        shown.push({ title, options });
        if (showRefused) throw new TypeError("No notification permission.");
      },
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url: string) => {
        opened.push(url);
        return null;
      },
    },
  };
  const self = new Proxy(scope, {
    get(target, key) {
      scopeReads.add(String(key));
      return Reflect.get(target, key);
    },
  });
  runInNewContext(WORKER_SCRIPT, { self, URL, Date: FixedDate });

  // Dispatches like the browser: a listener must not throw, and the work that it passes
  // to waitUntil must settle without a rejection.
  async function dispatch(type: string, event: object) {
    const listener = listeners.get(type);
    if (!listener) throw new Error(`no ${type} listener`);
    const work: Promise<unknown>[] = [];
    listener({ ...event, waitUntil: (promise: Promise<unknown>) => work.push(promise) });
    await Promise.all(work);
  }
  const push = (text?: string) =>
    dispatch("push", { data: text === undefined ? null : { text: () => text } });
  const click = (data: unknown) => {
    const notification = { data, closed: false, close: () => (notification.closed = true) };
    return dispatch("notificationclick", { notification }).then(() => notification);
  };
  return { shown, opened, scopeReads, push, click };
}

const payload = (fields: Record<string, unknown>) => JSON.stringify(fields);
const resolved = {
  noticeId: `${CONDITION_ID}-resolved`,
  kind: "resolved",
  title: "Rain?",
  outcome: "Yes",
  conditionId: CONDITION_ID,
};
const created = {
  noticeId: `${CONDITION_ID}-created`,
  kind: "created",
  conditionId: CONDITION_ID,
  title: "Rain?",
  creatorName: "alice",
};

const ended = {
  noticeId: `${CONDITION_ID}-ended`,
  kind: "ended",
  conditionId: CONDITION_ID,
  feed: "usd1",
  slot: "n10",
  reason: "knock-out",
};
const successor = {
  noticeId: `${CONDITION_ID}-successor`,
  kind: "successor",
  conditionId: CONDITION_ID,
  feed: "gold1",
  slot: "w202703261500",
};

describe("push", () => {
  it.each([
    [ended, "US dollar 10x ended early", "米ドル 10xのマーケットが早期終了しました"],
    [
      { ...ended, feed: "eth12", slot: "n20", reason: "end-date" },
      "Ether 5x ended",
      "イーサ 5xのマーケットが終了しました",
    ],
    [{ ...ended, reason: "outage" }, "US dollar 10x ended", "米ドル 10xのマーケットが終了しました"],
    [{ ...ended, reason: null }, "US dollar 10x ended", "米ドル 10xのマーケットが終了しました"],
    [successor, "The next Gold 1x market is open", "次の金 1xのマーケットが始まりました"],
    [
      { ...successor, slot: "n10" },
      "The next Gold 10x market is open",
      "次の金 10xのマーケットが始まりました",
    ],
    [
      { ...successor, slot: "n20" },
      "The next Gold 5x market is open",
      "次の金 5xのマーケットが始まりました",
    ],
  ])("shows a Futures notice and opens its market: %j", async (notice, english, japanese) => {
    for (const [appLanguage, title] of [
      ["en", english],
      ["ja", japanese],
    ]) {
      const worker = startWorker({ appLanguage });
      await worker.push(payload(notice));
      expect(worker.shown[0].title).toBe(title);
      expect(worker.shown[0].options.tag).toBe(notice.noticeId);
      await worker.click(worker.shown[0].options.data);
      expect(worker.opened).toEqual([MARKET_URL]);
    }
  });

  it.each([
    ["en", "Gold 10x ends Jan 8, 12:00 PM", "Positions can now move to the next market."],
    ["ja", "金 10xは1月8日 12:00に終了します", "ポジションを次のマーケットに移せます。"],
  ])("says in %s that a position can move, and opens the portfolio", async (lang, title, body) => {
    const worker = startWorker({ appLanguage: lang });
    const previousEndsAt = new Date(2027, 0, 8, 12).toISOString();
    await worker.push(payload({ ...successor, slot: "n10", previousEndsAt }));
    expect(worker.shown[0]).toMatchObject({ title, options: { body, tag: successor.noticeId } });
    await worker.click(worker.shown[0].options.data);
    expect(worker.opened).toEqual([`${ORIGIN}/portfolio`]);
  });

  it.each([null, "soon", 4102444800000, { toString: 0 }, new Date(NOW).toISOString()])(
    "names only the next market when no position can move: %s",
    async (previousEndsAt) => {
      const worker = startWorker();
      await worker.push(payload({ ...successor, previousEndsAt }));
      expect(worker.shown[0].title).toBe("The next Gold 1x market is open");
      expect(worker.shown[0].options.body).toBeUndefined();
      await worker.click(worker.shown[0].options.data);
      expect(worker.opened).toEqual([MARKET_URL]);
    },
  );

  it("shows a resolution with its title and outcome, tagged with the notice ID", async () => {
    const worker = startWorker();
    await worker.push(payload({ ...resolved, title: "Rain in Tokyo?", outcome: "Yes" }));
    expect(worker.shown).toHaveLength(1);
    expect(worker.shown[0].title).toBe("Resolved: Rain in Tokyo? - YES");
    expect(worker.shown[0].options.tag).toBe(`${CONDITION_ID}-resolved`);
  });

  it("shows a creation with the creator name and the title", async () => {
    const worker = startWorker();
    await worker.push(payload({ ...created, title: "Rain in Tokyo?", creatorName: "alice" }));
    expect(worker.shown[0].title).toBe("alice created Rain in Tokyo?");
    expect(worker.shown[0].options.tag).toBe(`${CONDITION_ID}-created`);
  });

  it("uses one tag for a repeated notice, so the repeat replaces it", async () => {
    const worker = startWorker();
    await worker.push(payload(resolved));
    await worker.push(payload({ ...resolved, title: "Rain in Tokyo?", outcome: "Yes" }));
    expect(worker.shown.map((notice) => notice.options.tag)).toEqual([
      `${CONDITION_ID}-resolved`,
      `${CONDITION_ID}-resolved`,
    ]);
  });

  it("cuts untrusted text to 100 characters on one line", async () => {
    const worker = startWorker();
    await worker.push(payload({ ...resolved, title: `a\nb${"x".repeat(150)}`, outcome: "Yes" }));
    expect(worker.shown[0].title).toBe(`Resolved: a b${"x".repeat(97)} - YES`);
  });

  it("shows Japanese text when the browser prefers Japanese", async () => {
    const worker = startWorker({ languages: ["fr-FR", "ja-JP", "en-US"] });
    await worker.push(payload({ ...resolved, title: "東京は雨?", outcome: "Yes" }));
    await worker.push(payload({ ...created, title: "東京は雨?", creatorName: "alice" }));
    await worker.push("not json");
    expect(worker.shown.map((notice) => notice.title)).toEqual([
      "結果判定済み: 東京は雨? - YES",
      "alice が「東京は雨?」を作成しました",
      "bitCaster に新しいお知らせがあります",
    ]);
  });

  it("shows the language that the user chose in the app before the browser language", async () => {
    const japanese = startWorker({ languages: ["en-US"], appLanguage: "ja" });
    await japanese.push(payload(resolved));
    expect(japanese.shown[0].title).toBe("結果判定済み: Rain? - YES");
    expect(japanese.shown[0].options.lang).toBe("ja");

    const english = startWorker({ languages: ["ja-JP"], appLanguage: "en" });
    await english.push(payload(created));
    expect(english.shown[0].title).toBe("alice created Rain?");
    expect(english.shown[0].options.lang).toBe("en");
  });

  it("uses the browser languages for an app language that it does not have", async () => {
    const worker = startWorker({ languages: ["ja-JP"], appLanguage: "fr" });
    await worker.push(payload(resolved));
    expect(worker.shown[0].title).toBe("結果判定済み: Rain? - YES");
  });

  it("shows English text for a browser language that the app does not have", async () => {
    const worker = startWorker({ languages: ["fr-FR", "de"] });
    await worker.push(payload(resolved));
    expect(worker.shown[0].title).toBe("Resolved: Rain? - YES");
  });

  it.each([
    ["no payload", undefined],
    ["a missing outcome", payload({ ...resolved, outcome: undefined })],
    ["a blank title", payload({ ...created, title: " " })],
    ["a numeric name", payload({ ...created, creatorName: 7 })],
    ["text that is not JSON", "{not json"],
    ["JSON null", "null"],
    ["a JSON array", "[]"],
    ["a JSON number", "42"],
    ["an empty object", "{}"],
    ["an unknown kind", payload({ ...resolved, kind: "won", noticeId: `${CONDITION_ID}-won` })],
    [
      "an upper-case condition ID",
      payload({ ...resolved, conditionId: CONDITION_ID.toUpperCase() }),
    ],
    ["a short condition ID", payload({ ...resolved, conditionId: "0a" })],
    ["a path as condition ID", payload({ ...resolved, conditionId: "../settings" })],
    ["a numeric condition ID", payload({ ...resolved, conditionId: 1 })],
    ["an unknown feed", payload({ ...ended, feed: "silver1" })],
    ["a feed name of the object prototype", payload({ ...ended, feed: "constructor" })],
    ["a feed that is not text", payload({ ...ended, feed: 1 })],
    ["no slot", payload({ ...successor, slot: undefined })],
    ["an unknown range", payload({ ...ended, slot: "n30" })],
    ["a range that is not text", payload({ ...ended, slot: ["n10"] })],
    ["an end date with letters", payload({ ...successor, slot: "wToday" })],
    ["no notice ID", payload({ kind: "resolved", conditionId: CONDITION_ID })],
    ["a notice ID of another kind", payload({ ...resolved, noticeId: `${CONDITION_ID}-created` })],
  ])("shows a generic notice for %s, and its click opens the home page", async (_name, text) => {
    const worker = startWorker();
    await worker.push(text);
    expect(worker.shown).toHaveLength(1);
    expect(worker.shown[0].title).toBe("bitCaster has a new notice");
    expect(worker.shown[0].options.tag).toBe("bitcaster-notice");

    await worker.click(worker.shown[0].options.data);
    expect(worker.opened).toEqual([HOME_URL]);
  });

  it("settles when the browser refuses to show the notice", async () => {
    // A revoked permission makes showNotification reject.
    const worker = startWorker({ showRefused: true });
    await expect(worker.push(payload(resolved))).resolves.toBeUndefined();
    expect(worker.shown).toHaveLength(1);
  });
});

describe("notificationclick", () => {
  async function clickOn(text: string, windows: FakeWindow[] = []) {
    const worker = startWorker({ windows });
    await worker.push(text);
    const notification = await worker.click(worker.shown[0].options.data);
    expect(notification.closed).toBe(true);
    return worker;
  }

  it("opens the market page of the notice when no app window is open", async () => {
    const worker = await clickOn(payload(resolved));
    expect(worker.opened).toEqual([MARKET_URL]);
  });

  it("focuses an open app window, then shows the market page in it", async () => {
    const open = new FakeWindow(`${ORIGIN}/portfolio`);
    const worker = await clickOn(payload(created), [open]);
    expect(open.calls).toEqual(["focus", `navigate ${MARKET_URL}`]);
    expect(worker.opened).toEqual([]);
  });

  it("only focuses a window that already shows the market page", async () => {
    const other = new FakeWindow(`${ORIGIN}/portfolio`);
    const market = new FakeWindow(`${MARKET_URL}?tab=trade`);
    const worker = await clickOn(payload(resolved), [other, market]);
    expect(market.calls).toEqual(["focus"]);
    expect(other.calls).toEqual([]);
    expect(worker.opened).toEqual([]);
  });

  it("opens a new window when the open window cannot navigate", async () => {
    const open = new FakeWindow(`${ORIGIN}/portfolio`, true);
    const worker = await clickOn(payload(resolved), [open]);
    expect(worker.opened).toEqual([MARKET_URL]);
  });

  it.each([
    ["no data", null],
    ["an absolute URL", { conditionId: "https://attacker.example/" }],
    ["a route in place of a condition ID", { conditionId: "/settings" }],
    ["a route field", { route: "/settings", url: "https://attacker.example/" }],
  ])("opens the home page for a notice with %s", async (_name, data) => {
    const worker = startWorker();
    const notification = await worker.click(data);
    expect(notification.closed).toBe(true);
    expect(worker.opened).toEqual([HOME_URL]);
  });
});

it("reads no member of the worker scope beyond notices, windows and its language", async () => {
  const worker = startWorker({ windows: [new FakeWindow(`${ORIGIN}/`)], appLanguage: "ja" });
  await worker.push(payload({ ...resolved, title: "Rain in Tokyo?", outcome: "Yes" }));
  await worker.push("{not json");
  await worker.click(worker.shown[0].options.data);
  await worker.click(null);
  expect(worker.scopeReads).toContain("registration");
  expect([...worker.scopeReads].filter((key) => !ALLOWED_SCOPE_MEMBERS.includes(key))).toEqual([]);
});
