import { createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import NDK from "@nostr-dev-kit/ndk";
import { Amount, getEncodedTokenV4, OutputData } from "@cashu/cashu-ts";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import { accountKey, storeBrowserAccount } from "@/test/secretWriterTabs";

// The real page, wallet, database, locks and signatures. Only the engine and the mint are fakes.
const mintUrl = "http://localhost:8085";
storeBrowserAccount({}, mintUrl);
vi.spyOn(NDK.prototype, "connect").mockResolvedValue(undefined);

const { FakeMint, regularKeyset } = await import("@/test/seedRestoreFakeMint");
const amounts = Array.from({ length: 22 }, (_, bit) => 2 ** bit);
const keyset = regularKeyset(1, amounts, 1_000_000);
const mint = new FakeMint(keyset, [], mintUrl);
const title = {
  en: "Will the harbour bridge open to traffic before the end of March?",
  ja: "港の新しい橋は3月末までに開通しますか?",
};
let language: "en" | "ja" = "en";
let conditionId = "";
let isPaid = false;

vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
  if (url.origin === mintUrl) return mint.fetch(input, init);
  if (url.pathname.startsWith("/api/v1/cashu-deliveries/")) {
    isPaid ||= init?.method === "POST";
    if (!isPaid) return new Response(null, { status: 404 });
    return Response.json({ code: "market-funding-rejected" }, { status: 409 });
  }
  if (url.pathname === "/api/v1/markets/query")
    return Response.json({
      markets: [{ conditionId, title: title[language], outcomes: ["YES", "NO"] }],
      nextCursor: null,
    });
  return Response.json({ detail: "not found" }, { status: 404 });
});

const { accountStart } = await import("@/components/login/AccountStart");
const { rehydratePersistedNostrIdentity } = await import("@/lib/identityOps");
const { PortfolioPage } = await import("@/pages/PortfolioPage");
const { DepositStep } = await import("@/components/market-creation/DepositStep");
const { captureBrowserMintPersistenceContext, getWalletForUnit } = await import("@/lib/cashu");
const { receiveBrowserDurableWalletToken } = await import("@/lib/browserDurableWalletReceive");
const { executeBrowserMarketFundingDelivery } = await import("@/lib/browserMarketFundingDelivery");
const proofs = await import("@/stores/proof-db");
// Another test file in this browser can leave ecash of its own fake mint in this account.
for (const table of proofs.db.tables) await table.clear();

const shown: { root: Root; host: HTMLElement }[] = [];
afterEach(async () => {
  for (const { root, host } of shown.splice(0)) {
    root.unmount();
    host.remove();
  }
  document.documentElement.classList.remove("dark");
  await i18n.changeLanguage("en");
});

function show(name: string, node: ReactNode) {
  const host = document.createElement("div");
  host.dataset.testid = name;
  host.className = "bg-slate-50 dark:bg-slate-950 p-4";
  document.body.append(host);
  const root = createRoot(host);
  root.render(createElement(MemoryRouter, null, node));
  shown.push({ root, host });
  return page.getByTestId(name);
}

it.each([
  { lang: "en", theme: "light", width: 390 },
  { lang: "ja", theme: "light", width: 390 },
  { lang: "en", theme: "dark", width: 390 },
  { lang: "ja", theme: "dark", width: 390 },
  { lang: "en", theme: "light", width: 1280 },
  { lang: "ja", theme: "dark", width: 1280 },
] as const)("takes a refused payment back ($lang, $theme, $width)", async (view) => {
  const { lang, theme, width } = view;
  expect(await accountStart()).toBe("ready");
  await rehydratePersistedNostrIdentity();
  await page.viewport(width, 900);
  document.documentElement.classList.toggle("dark", theme === "dark");
  await i18n.changeLanguage((language = lang));
  conditionId = `${lang === "en" ? "a" : "b"}${theme === "dark" ? 1 : 2}${width}`.padEnd(64, "0");
  const capture = async (name: string, element: Element) => {
    const directory = import.meta.env.VITE_UI_REVIEW_DIR;
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (directory)
      await page.screenshot({
        element,
        path: `${directory}/${name}-${lang}-${theme}-${width}.png`,
      });
  };

  isPaid = false;
  const context = captureBrowserMintPersistenceContext();
  await proofs.db.walletCounterAssociations.put({
    scopeId: context.scopeId,
    normalizedMint: mintUrl,
    unit: "msat",
    keysetId: keyset.id,
    recoveryComplete: true,
  });
  const ecash = [2 ** 20, 2 ** 20].map((amount) => {
    const output = OutputData.createSingleRandomData(amount, keyset.id);
    const signature = mint.signBlinded(keyset, output.blindedMessage.B_, amount);
    return output.toProof({ ...signature, amount: Amount.from(amount) }, keyset as never);
  });
  await receiveBrowserDurableWalletToken({
    token: getEncodedTokenV4({ mint: mintUrl, unit: "msat", proofs: ecash }),
    mintUrl,
    unit: "msat",
    wallet: await getWalletForUnit(mintUrl, "msat"),
    context,
  });
  const { progress } = await executeBrowserMarketFundingDelivery({
    accountSubject: accountKey,
    conditionId,
    mintUrl,
    unit: "msat",
    divisibility: 1000,
    outcomeCount: 2,
    attempt: {
      kind: "begin",
      expectedPreviousTransferId: null,
      newAttemptId: crypto.randomUUID(),
      requestedAmount: "1000000",
    },
  });
  expect(progress).toBe("rejected");

  // The funding step stays open while the user takes the ecash back in the Portfolio.
  const step = show(
    "funding-step",
    createElement(DepositStep, {
      conditionId,
      defaultAmountSats: 1000,
      outcomeCount: 2,
      baseAsset: "sat",
      divisibility: 1000,
      presentation: "detail",
    }),
  );
  await expect.element(step.getByText(i18n.t("marketCreation.ammFundingRefused"))).toBeVisible();
  await capture("funding-refused", step.element());

  const screen = show("portfolio-page", createElement(PortfolioPage));
  await screen.getByRole("tab", { name: i18n.t("common.closed") }).click();
  const button = screen.getByRole("button", {
    name: i18n.t("portfolio.takeBackAria", {
      title: title[lang],
      badge: i18n.t("portfolio.refusedFunding"),
    }),
    exact: true,
  });
  await expect.element(button).toBeVisible();
  const card = screen
    .getByRole("tab", { name: i18n.t("portfolio.activity") })
    .element()
    .closest('[data-testid="portfolio-tabs"]')!;
  await capture("row", card);
  await button.click();
  const celebration = screen.getByTestId("claim-celebration");
  await expect.element(celebration, { timeout: 20_000 }).toBeVisible();
  const returned = { en: "993 sats are back in your balance.", ja: "993 satsが残高に戻りました。" };
  expect(celebration.element().textContent!.replaceAll("\u00a0", " ")).toContain(returned[lang]);
  await capture("returned", card);
  await expect.element(button).not.toBeInTheDocument();
  await expect.element(step.getByTestId("amm-funding-custom-budget")).toBeEnabled();
  await capture("funding-again", step.element());
});
