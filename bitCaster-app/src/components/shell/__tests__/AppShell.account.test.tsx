import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { AppShell } from "../AppShell";
import { DISCORD_URL } from "../UserMenu";

// Notifications own network-backed state. Keep the shell, its menu and its phone bar real.
vi.mock("../NotificationBell", () => ({ NotificationBell: () => null }));

const originalLanguage = i18n.language;

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage(originalLanguage);
});

const LABELS = {
  en: {
    login: "Log in",
    logout: "Log out",
    myPage: "My page",
    create: "New market",
    docs: "Docs",
  },
  ja: {
    login: "ログイン",
    logout: "ログアウト",
    myPage: "マイページ",
    create: "新規マーケット",
    docs: "ドキュメント",
  },
} as const;

function renderShell(isLoggedIn: boolean) {
  const onLogin = vi.fn();
  const onLogout = vi.fn();
  const onNavigate = vi.fn();
  render(
    <AppShell
      navigationItems={[]}
      user={{ name: "Alice", balance: 0 }}
      isLoggedIn={isLoggedIn}
      onLogin={onLogin}
      onLogout={onLogout}
      onNavigate={onNavigate}
    >
      <p>Market</p>
    </AppShell>,
  );
  return { onLogin, onLogout, onNavigate };
}

// The menu of the desktop header. A phone has no menu.
function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: /^Alice/ }));
}

describe.each(["en", "ja"] as const)("desktop account item (%s)", (language) => {
  const labels = LABELS[language];

  it("shows log in without a Nostr identity and asks the app to log in", async () => {
    await i18n.changeLanguage(language);
    const { onLogin, onLogout, onNavigate } = renderShell(false);
    openMenu();

    expect(screen.queryByRole("button", { name: labels.logout })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: labels.login }));

    expect(onLogin).toHaveBeenCalledOnce();
    expect(onLogout).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    // The item closes its menu.
    expect(screen.queryByRole("button", { name: labels.login })).not.toBeInTheDocument();
  });

  it("shows log out with a Nostr identity and asks the app to log out", async () => {
    await i18n.changeLanguage(language);
    const { onLogin, onLogout, onNavigate } = renderShell(true);
    const trigger = screen.getByRole("button", { name: /^Alice/ });
    openMenu();

    expect(screen.queryByRole("button", { name: labels.login })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: labels.logout }));

    // The menu item closes. A dialog returns focus to the control that opened the menu.
    expect(onLogout).toHaveBeenCalledExactlyOnceWith(trigger);
    expect(onLogin).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: labels.logout })).not.toBeInTheDocument();
  });

  it.each([
    [labels.docs, "https://bitcasterdoc.com/"],
    ["Discord", DISCORD_URL],
  ])("opens %s in a new tab and closes the menu", async (name, href) => {
    await i18n.changeLanguage(language);
    const { onNavigate } = renderShell(true);
    openMenu();

    const link = screen.getByRole("link", { name });
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")?.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
    fireEvent.click(link);

    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name })).not.toBeInTheDocument();
  });
});

describe.each(["en", "ja"] as const)("phone bar (%s)", (language) => {
  const labels = LABELS[language];

  it("opens My page from the avatar, without a menu", async () => {
    await i18n.changeLanguage(language);
    const { onNavigate, onLogin, onLogout } = renderShell(true);
    const bar = within(screen.getByTestId("mobile-nav"));

    fireEvent.click(bar.getByRole("button", { name: labels.myPage }));

    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/portfolio");
    // Log in, log out, docs and Discord are in the settings list behind the gear of My page.
    expect(screen.queryByRole("button", { name: labels.logout })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: labels.login })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: labels.docs })).not.toBeInTheDocument();
    expect(onLogin).not.toHaveBeenCalled();
    expect(onLogout).not.toHaveBeenCalled();
  });

  it("opens the creation page from the plus of the bar and of the desktop header", async () => {
    await i18n.changeLanguage(language);
    const { onNavigate } = renderShell(false);
    const plus = screen.getAllByRole("button", { name: labels.create });
    expect(plus).toHaveLength(2);
    expect(screen.getByTestId("mobile-nav")).toContainElement(plus[1]!);

    for (const button of plus) fireEvent.click(button);

    expect(onNavigate.mock.calls).toEqual([["/creator/new"], ["/creator/new"]]);
  });

  it("marks My page as the current page", async () => {
    await i18n.changeLanguage(language);
    render(
      <AppShell navigationItems={[]} user={{ name: "Alice", balance: 0 }} isLoggedIn onPortfolio>
        <p>Funds</p>
      </AppShell>,
    );
    expect(
      within(screen.getByTestId("mobile-nav")).getByRole("button", { name: labels.myPage }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("has no bar on a page with its own way back", async () => {
    await i18n.changeLanguage(language);
    render(
      <AppShell navigationItems={[]} user={{ name: "Alice", balance: 0 }} isLoggedIn immersive>
        <p>Market</p>
      </AppShell>,
    );
    expect(screen.getByTestId("mobile-nav")).toHaveClass("hidden");
  });
});
