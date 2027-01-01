import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import NDK from "@nostr-dev-kit/ndk";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { FunderSharePaymentRequest } from "@bitcaster/client-sdk/engineClient";
import "@/index.css";
import i18n from "@/i18n";
import { storeBrowserAccount } from "@/test/secretWriterTabs";

// The real page, wallet, database, locks and signatures. Only the engine and the mint are fakes.
const mintUrl = "http://localhost:8085";
storeBrowserAccount({}, mintUrl);
vi.spyOn(NDK.prototype, "connect").mockResolvedValue(undefined);

const { FakeMint, blindedOutput, regularKeyset } = await import("@/test/seedRestoreFakeMint");
const keyset = regularKeyset(
  1,
  Array.from({ length: 22 }, (_, bit) => 2 ** bit),
);
const mint = new FakeMint(keyset, [], mintUrl);
const amountMsat = 1_234_000;
const titles = {
  en: ["Will the harbour bridge open to traffic before the end of March?", "Rain on Sunday"],
  ja: ["港の新しい橋は3月末までに開通しますか?", "日曜日は雨が降る"],
};
let language: "en" | "ja" = "en";
let shares: { conditionId: string; state: string; amountMsat: number }[] = [];
let losePayment = false;
const payments: string[] = [];

vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
  if (url.origin === mintUrl) return mint.fetch(input, init);
  if (url.pathname === "/api/v1/funder-shares/me")
    return Response.json({ shares, nextCursor: null });
  if (url.pathname === "/api/v1/markets/query") {
    const ids = url.searchParams.get("ids")?.split(",") ?? [];
    const markets = shares.flatMap(({ conditionId }, index) =>
      ids.includes(conditionId)
        ? [{ conditionId, title: titles[language][index], outcomes: ["YES", "NO"] }]
        : [],
    );
    return Response.json({ markets, nextCursor: null });
  }
  const paid = /^\/api\/v1\/markets\/([a-f0-9]+)\/funder-share\/payment$/.exec(url.pathname);
  if (!paid) return Response.json({ detail: "not found" }, { status: 404 });
  payments.push(String(init!.body));
  const { outputs }: FunderSharePaymentRequest = JSON.parse(String(init!.body));
  for (const { B_, amount } of outputs) {
    let counter = 0;
    while (blindedOutput(keyset, counter) !== B_) counter += 1;
    mint.sign({ keyset, counter, amount, state: "UNSPENT" });
  }
  shares = shares.map((s) => (s.conditionId === paid[1] ? { ...s, state: "paid" } : s));
  if (losePayment) {
    mint.failRestore = true;
    throw new TypeError("lost response");
  }
  const signed = await mint.fetch(`${mintUrl}/v1/restore`, {
    method: "POST",
    body: JSON.stringify({ outputs }),
  });
  const { signatures } = await signed.json();
  return Response.json({
    conditionId: paid[1],
    amountMsat,
    outputs: outputs.map((output, i) => ({ ...output, ...signatures[i] })),
  });
});

const { accountStart } = await import("@/components/login/AccountStart");
const { rehydratePersistedNostrIdentity } = await import("@/lib/identityOps");
const { PortfolioPage } = await import("@/pages/PortfolioPage");
const proofs = await import("@/stores/proof-db");
// Another test file in this browser can leave ecash of its own fake mint in this account.
for (const table of proofs.db.tables) await table.clear();
const balance = async () =>
  (await proofs.db.proofs.toArray()).reduce((sum, { amount }) => sum + Number(amount), 0);

let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  root?.unmount();
  host?.remove();
  losePayment = false;
  await i18n.changeLanguage("en");
});

async function openPortfolio(lang: "en" | "ja", width: number) {
  expect(await accountStart()).toBe("ready");
  await rehydratePersistedNostrIdentity();
  await page.viewport(width, 900);
  language = lang;
  await i18n.changeLanguage(lang);
  const id = (index: number) => `${lang === "en" ? "a" : "b"}${width}${index}`.padEnd(64, "0");
  shares = [
    { conditionId: id(0), state: "payable", amountMsat },
    { conditionId: id(1), state: "accruing", amountMsat: 87_500 },
  ];
  payments.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  root.render(createElement(MemoryRouter, null, createElement(PortfolioPage)));
  const [payable, accruing] = titles[lang];
  const screen = page.elementLocator(host);
  const tab = (name: string) => screen.getByRole("tab", { name });
  return {
    screen,
    payable,
    accruing,
    tab,
    cashOut: screen.getByRole("button", {
      name: i18n.t("portfolio.claimBadgeAria", {
        title: payable,
        badge: i18n.t("portfolio.funderShare"),
      }),
      exact: true,
    }),
    async capture(name: string) {
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      const directory = import.meta.env.VITE_UI_REVIEW_DIR;
      if (!directory) return;
      const card = tab(i18n.t("portfolio.activity"))
        .element()
        .closest('[data-testid="portfolio-tabs"]')!;
      await page.screenshot({ element: card, path: `${directory}/${name}-${lang}-${width}.png` });
    },
  };
}

it.each([
  { lang: "en", width: 390 },
  { lang: "ja", width: 390 },
  { lang: "en", width: 1280 },
  { lang: "ja", width: 1280 },
] as const)("cashes out a share at $width pixels in $lang", async ({ lang, width }) => {
  const { screen, tab, payable, accruing, cashOut, capture } = await openPortfolio(lang, width);
  await expect.element(screen.getByText(accruing)).toBeVisible();
  await expect.element(screen.getByText(i18n.t("portfolio.funderShare"))).toBeVisible();
  expect(cashOut.query()).toBeNull();
  await capture("accruing");

  await tab(i18n.t("common.closed")).click();
  await expect.element(screen.getByText(payable)).toBeVisible();
  await capture("payable");
  await cashOut.click();
  const celebration = screen.getByTestId("claim-celebration");
  await expect.element(celebration, { timeout: 10_000 }).toHaveTextContent("1,234");
  await expect.element(cashOut).not.toBeInTheDocument();
  await capture("celebration");
  expect(payments).toHaveLength(1);

  await tab(i18n.t("portfolio.activity")).click();
  await expect.element(screen.getByText(payable).first()).toBeVisible();
  await capture("activity");
});

it("keeps the row after a lost reply and completes at the next tap", async () => {
  const { screen, tab, cashOut, capture } = await openPortfolio("en", 391);
  const before = await balance();
  losePayment = true;
  await tab(i18n.t("common.closed")).click();
  await cashOut.click();
  await expect.element(screen.getByText(i18n.t("portfolio.claimPending")).first()).toBeVisible();
  expect(await balance()).toBe(before);
  await capture("pending");
  losePayment = mint.failRestore = false;
  await screen.getByRole("button", { name: i18n.t("common.close"), exact: true }).click();
  await cashOut.click();
  await expect.element(screen.getByTestId("claim-celebration")).toHaveTextContent("1,234");
  await expect.element(cashOut).not.toBeInTheDocument();
  // The retry repeats the first request, and the wallet credits it once.
  expect(payments).toEqual([payments[0], payments[0]]);
  expect(await balance()).toBe(before + amountMsat);
});
