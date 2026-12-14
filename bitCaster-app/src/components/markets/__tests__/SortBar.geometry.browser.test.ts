import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import { SortBar } from "../SortBar";

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

afterEach(async () => {
  root?.unmount();
  host?.remove();
  await i18n.changeLanguage("en");
});

// The scroll container clips its content. The enlarged active pill and its
// rounded ends must stay inside it.
it.each([
  { language: "en", width: 390 },
  { language: "ja", width: 390 },
  { language: "en", width: 1280 },
  { language: "ja", width: 1280 },
])("keeps the active $language sort pill whole at $width pixels", async ({ language, width }) => {
  await page.viewport(width, 300);
  await i18n.changeLanguage(language);
  host = document.body.appendChild(document.createElement("div"));
  host.className = "px-4 py-3";
  root = createRoot(host);
  root.render(createElement(SortBar, { active: "trending", onSortChange: () => {} }));
  await expect.poll(() => host!.querySelector('[aria-selected="true"]')).not.toBeNull();
  await document.fonts.ready;
  await frame();

  const bar = host.querySelector('[data-testid="market-sort-bar"]')!.getBoundingClientRect();
  for (const pill of host.querySelectorAll('[role="tab"]')) {
    const box = pill.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(bar.left);
    expect(box.right).toBeLessThanOrEqual(bar.right);
    expect(box.top).toBeGreaterThanOrEqual(bar.top);
    expect(box.bottom).toBeLessThanOrEqual(bar.bottom);
  }
  const directory = import.meta.env.VITE_UI_REVIEW_DIR;
  if (directory) await page.screenshot({ path: `${directory}/sort-bar-${language}-${width}.png` });
});
