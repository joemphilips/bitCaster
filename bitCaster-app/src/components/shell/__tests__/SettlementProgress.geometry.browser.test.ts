import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import {
  orderFailureNoticeKey,
  useOrderFailureNotices,
  type OrderFailureNotice,
} from "@/stores/orderFailureNotices";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
import { useWalletStore } from "@/stores/wallet";
import { SettlementProgress } from "../SettlementProgress";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SCOPE_ID = browserWalletScopeIdFromMnemonic(MNEMONIC)!;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
let outside: HTMLParagraphElement | undefined;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

afterEach(async () => {
  root?.unmount();
  host?.remove();
  outside?.remove();
  useOrderFailureNotices.setState({ notices: {} });
  useWalletStore.setState({ mnemonic: "" });
  await i18n.changeLanguage("en");
});

const TITLES = [
  "Will the 2026 cup final end in a penalty shootout after extra time?",
  "Will Alice win?",
  "Will Bob win?",
  "Will Carol win?",
];

it.each([
  { language: "en", width: 390 },
  { language: "ja", width: 390 },
  { language: "en", width: 1280 },
  { language: "ja", width: 1280 },
])(
  "keeps the next $language dismiss control away from the pointer at $width pixels",
  async ({ language, width }) => {
    await page.viewport(width, 900);
    await i18n.changeLanguage(language);
    useOrderFailureNotices.setState({
      notices: Object.fromEntries(
        TITLES.map((marketTitle, index) => {
          const notice: OrderFailureNotice = {
            scopeId: SCOPE_ID,
            operationId: `failed-${index}`,
            orderId: `order-${index}`,
            marketId: `condition-${index}-Yes`,
            side: "Buy",
            tokenSide: "Outcome",
            failedStep: "match",
            reason: "FokCancelled",
            recordedAtMs: index,
            dismissed: false,
            marketTitle,
            funds: "refunded",
          };
          return [orderFailureNoticeKey(SCOPE_ID, notice.operationId), notice];
        }),
      ),
    });
    useWalletStore.setState({ mnemonic: MNEMONIC });
    host = document.body.appendChild(document.createElement("div"));
    host.className = "mx-auto max-w-7xl px-4";
    outside = document.body.appendChild(document.createElement("p"));
    outside.textContent = "Page content";
    root = createRoot(host);
    root.render(createElement(SettlementProgress, { canReadStatus: false }));
    await expect.poll(() => host!.querySelectorAll("ul > li").length).toBe(3);
    await document.fonts.ready;
    await frame();
    const directory = import.meta.env.VITE_UI_REVIEW_DIR;
    const capture = async (state: string) => {
      if (directory)
        await page.screenshot({ path: `${directory}/failures-${state}-${language}-${width}.png` });
    };
    const bars = [...host.querySelectorAll("ol")].map((bar) => bar.getBoundingClientRect());
    expect(bars).toHaveLength(3);
    for (const bar of bars) {
      expect(bar.left).toBe(bars[0].left);
      expect(bar.width).toBe(width === 1280 ? 416 : width - 58);
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await capture("first-page");

    // The paging controls keep their sides on every page; a short page moves them up.
    const paging = (key: string) =>
      [...host!.querySelectorAll("button")].find((button) => button.textContent === i18n.t(key))!;
    const places = () =>
      ["common.previous", "common.next"].map((key) => {
        const box = paging(key).getBoundingClientRect();
        return [box.left, box.right];
      });
    const firstPage = places();
    await userEvent.click(paging("common.next"));
    await expect.poll(() => host!.querySelectorAll("ul > li").length).toBe(1);
    expect(places()).toEqual(firstPage);
    await capture("second-page");
    await userEvent.click(paging("common.previous"));
    await expect.poll(() => host!.querySelectorAll("ul > li").length).toBe(3);

    const list = host.querySelector("ul")!;
    // The dismiss control is the last child of its row.
    const first = list.querySelector<HTMLButtonElement>("li > button")!;
    const box = first.getBoundingClientRect();
    await userEvent.click(first);
    await expect.poll(() => list.querySelector('li[aria-hidden="true"]')).not.toBeNull();
    await frame();
    // The pointer stays over the empty place, not over the next dismiss control.
    const under = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    expect(under?.closest("button")).toBeNull();
    await capture("held");

    await userEvent.hover(outside);
    await expect.poll(() => list.querySelector('li[aria-hidden="true"]')).toBeNull();
    expect(list.querySelectorAll("ul > li")).toHaveLength(3);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await capture("after-leave");
  },
);
