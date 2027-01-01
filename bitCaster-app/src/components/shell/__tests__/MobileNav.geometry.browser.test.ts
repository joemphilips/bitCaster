import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import "@/index.css";
import i18n from "@/i18n";
import { AppShell } from "../AppShell";

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
  root?.unmount();
  host?.remove();
  await i18n.changeLanguage("en");
});

it.each(["en", "ja"])("floats over the end of the page on a phone (%s)", async (language) => {
  await page.viewport(360, 740);
  await i18n.changeLanguage(language);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  root.render(
    createElement(
      MemoryRouter,
      null,
      createElement(AppShell, {
        navigationItems: [{ label: "Markets", href: "/markets", isActive: true }],
        isLoggedIn: false,
        children: createElement("div", { id: "page", style: { height: 2000 } }, "Page"),
      }),
    ),
  );
  await expect.poll(() => host!.textContent).toContain("Page");
  window.scrollTo(0, 99_999);
  const navigation = [...document.querySelectorAll("nav")].at(-1)!;
  const bar = navigation.getBoundingClientRect();
  expect(bar.left).toBe(16);
  expect(bar.right).toBe(344);
  expect(bar.bottom).toBe(728);
  const buttons = [...navigation.querySelectorAll("button")];
  expect(buttons).toHaveLength(5);
  for (const button of buttons) {
    const box = button.getBoundingClientRect();
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  await expect
    .poll(() => bar.top - document.getElementById("page")!.getBoundingClientRect().bottom)
    .toBe(16);

  // The notification panel is inside the nav, and it must still fill the page.
  const bell = page
    .getByRole("button", { name: i18n.t("nav.notifications"), exact: true })
    .element() as HTMLElement;
  await userEvent.click(bell);
  const title = page.getByRole("heading", { name: i18n.t("nav.notifications") });
  await expect.element(title).toBeVisible();
  const panel = page.getByTestId("notification-panel").element().getBoundingClientRect();
  expect(panel.left).toBe(0);
  expect(panel.top).toBe(0);
  expect(panel.width).toBe(360);
  expect(panel.bottom).toBe(740);
  const close = page.getByRole("button", { name: i18n.t("notification.close") });
  expect(document.activeElement).toBe(close.element());
  // The panel is a dialog of the browser: the bar behind it cannot take the focus,
  // and the keyboard stays inside the panel.
  bell.focus();
  expect(document.activeElement).toBe(close.element());
  const dialog = document.querySelector("dialog[open]")!;
  for (let step = 0; step < 4; step++) {
    await userEvent.keyboard("{Tab}");
    // Between the last and the first control the focus can be on the browser itself.
    const focused = document.activeElement;
    expect(focused === document.body || dialog.contains(focused)).toBe(true);
  }
  // The title is large, and the gear and the close button are easy to hit.
  expect(parseFloat(getComputedStyle(title.element()).fontSize)).toBe(30);
  for (const name of [i18n.t("notification.settings"), i18n.t("notification.close")]) {
    const box = page.getByRole("button", { name, exact: true }).element().getBoundingClientRect();
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(40);
    expect(box.right).toBeLessThanOrEqual(360);
  }

  // The close button returns the focus to the bell.
  await userEvent.click(close);
  await expect.poll(() => document.querySelector("[data-testid='notification-panel']")).toBeNull();
  await expect.poll(() => document.activeElement).toBe(bell);
});
