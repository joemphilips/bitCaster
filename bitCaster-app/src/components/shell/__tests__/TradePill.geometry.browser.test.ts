import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import { useOrderFailureNotices } from "@/stores/orderFailureNotices";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { useWalletStore } from "@/stores/wallet";
import { AppShell } from "../AppShell";
import { SettlementProgress } from "../SettlementProgress";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
  root?.unmount();
  host?.remove();
  useOrderFailureNotices.setState({ notices: {} });
  useWalletStore.setState({ mnemonic: "" });
  await i18n.changeLanguage("en");
});

it.each([
  { language: "ja", width: 360 },
  { language: "en", width: 1280 },
])(
  "keeps the $language pill of an unseen trade over the page at $width pixels",
  async ({ language, width }) => {
    await page.viewport(width, 740);
    await i18n.changeLanguage(language);
    useWalletStore.setState({ mnemonic: MNEMONIC });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(AppShell, {
          navigationItems: [],
          isLoggedIn: false,
          children: [
            createElement(SettlementProgress, { key: "trade", canReadStatus: false }),
            createElement("div", { key: "page", style: { height: 3000 } }, "Page"),
          ],
        }),
      ),
    );
    await expect.poll(() => host!.textContent).toContain("Page");
    window.scrollTo(0, 1200);
    useOrderFailureNotices.getState().record({
      scopeId: browserWalletScopeIdFromMnemonic(MNEMONIC)!,
      operationId: "failed",
      orderId: "order",
      marketId: "condition-An outcome with a name that is too long for a small screen",
      side: "Buy",
      tokenSide: "Outcome",
      reason: "FokCancelled",
      marketTitle: "Will Alice win?",
    });
    const pill = page.getByTestId("trade-pill");
    await expect.element(pill).toBeVisible();
    await document.fonts.ready;
    await new Promise((resolve) => setTimeout(resolve, 400));
    const box = pill.element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(16);
    expect(box.right).toBeLessThanOrEqual(width - 16);
    // The floating navigation of a phone stays free.
    const navigation = [...document.querySelectorAll("nav")].at(-1)!.getBoundingClientRect();
    expect(box.bottom).toBeLessThanOrEqual(width < 768 ? navigation.top : 740);
    const directory = import.meta.env.VITE_UI_REVIEW_DIR;
    if (directory) await page.screenshot({ path: `${directory}/pill-${language}-${width}.png` });

    await userEvent.click(pill);
    await expect.element(page.getByRole("heading", { level: 2 })).toBeInViewport();
    await expect.poll(() => document.querySelector("[data-testid=trade-pill]")).toBeNull();
  },
);
