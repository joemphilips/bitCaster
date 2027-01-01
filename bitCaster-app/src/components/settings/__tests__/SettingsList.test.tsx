import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { DISCORD_URL, DOCS_URL } from "@/components/shell/UserMenu";
import type { SettingsCategory, SettingsProps, SettingsState } from "@/types/settings";
import { Settings } from "../Settings";
import { settingsPageOf } from "../settingsPages";

function settingsState(connected = false): SettingsState {
  return {
    general: { baseCurrency: "BTC", language: "en", theme: "dark", appVersion: "9.9.9" },
    cashu: { mints: [] },
    nostr: {
      signerMode: connected ? "nip07" : "none",
      connectionStatus: connected ? "connected" : "disconnected",
      signerSource: connected ? "nip07" : "none",
      signerBackupState: "none",
      canRevealLocalNsec: false,
      profile: null,
      profileFetchStatus: "idle",
      relays: [],
      profileIndexerEnabled: true,
      tradeNotesEnabled: true,
    },
  };
}

function renderList(props: Partial<SettingsProps> = {}) {
  return render(<Settings activeCategory={null} settings={settingsState()} {...props} />);
}

const rows = () =>
  within(screen.getByRole("list"))
    .getAllByRole("listitem")
    .map((row) => row.textContent);

afterEach(async () => {
  cleanup();
  vi.unstubAllEnvs();
  await i18n.changeLanguage("en");
});

describe("the settings list", () => {
  it("has one large title and one row for each page and place", () => {
    renderList();
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    // The current theme and language stand in their rows.
    expect(rows()).toEqual([
      "Profile and account",
      "AppearanceDark",
      "LanguageEnglish",
      "Notifications",
      "Security",
      "Wallet",
      "Manage markets",
      "Help",
      "Discord",
      "",
      "Log in",
    ]);
    expect(screen.getByText("Version 9.9.9")).toBeVisible();
    expect(screen.getByRole("link", { name: "Source Code" })).toHaveAttribute("target", "_blank");
  });

  it.each([
    ["Profile and account", "nostr"],
    ["Appearance", "appearance"],
    ["Language", "language"],
    ["Notifications", "notifications"],
    ["Security", "security"],
    ["Wallet", "cashu"],
  ])("opens the page of %s", (name, page) => {
    const onCategoryChange = vi.fn();
    renderList({ onCategoryChange });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
    expect(onCategoryChange).toHaveBeenCalledExactlyOnceWith(page);
  });

  it("names the rows in Japanese", async () => {
    await i18n.changeLanguage("ja");
    renderList();
    expect(screen.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
    expect(rows().slice(0, 9)).toEqual([
      "プロフィールとアカウント",
      "外観ダーク",
      "言語日本語",
      "通知",
      "セキュリティ",
      "ウォレット",
      "マーケット管理",
      "ヘルプ",
      "Discord",
    ]);
  });

  it("has every place of the account menu: markets, guide, Discord, other environment", () => {
    vi.stubEnv("VITE_BITCASTER_ENVIRONMENT", "mainnet");
    vi.stubEnv("VITE_ALTERNATE_ORIGIN", "https://testnet.example");
    const onNavigate = vi.fn();
    renderList({ onNavigate });

    fireEvent.click(screen.getByRole("button", { name: "Manage markets" }));
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith("/creator");
    for (const [name, href] of [
      ["Help", DOCS_URL],
      ["Discord", DISCORD_URL],
      ["Go to testnet", "https://testnet.example/"],
    ] as const) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")?.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
    }
  });

  it("offers log in without an account, and reconnect for the account of this browser", () => {
    const onLogin = vi.fn();
    const view = renderList({ onLogin });
    expect(screen.queryByRole("button", { name: "Log out" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    expect(onLogin).toHaveBeenCalledOnce();

    view.rerender(
      <Settings activeCategory={null} settings={settingsState()} reconnect hasAccount />,
    );
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
    // The account stays in this browser until logout, also without its signer.
    expect(screen.getByRole("button", { name: "Log out" })).toBeVisible();
  });

  it("offers only log out to a logged-in user, and returns the focus to its row", () => {
    const onDisconnectNostr = vi.fn();
    render(
      <Settings
        activeCategory={null}
        settings={settingsState(true)}
        hasAccount
        onDisconnectNostr={onDisconnectNostr}
      />,
    );
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();
    const logout = screen.getByRole("button", { name: "Log out" });
    fireEvent.click(logout);
    expect(onDisconnectNostr).toHaveBeenCalledExactlyOnceWith(logout);
  });
});

describe("a settings page", () => {
  it.each([
    ["nostr", "Profile and account"],
    ["appearance", "Appearance"],
    ["language", "Language"],
    ["notifications", "Notifications"],
    ["security", "Security"],
    ["cashu", "Wallet"],
  ] as const)("%s has its own title and a way back to the list", (category, title) => {
    const onCategoryChange = vi.fn();
    render(
      <Settings
        activeCategory={category}
        settings={settingsState()}
        onCategoryChange={onCategoryChange}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: title })).toBeVisible();
    // Only this page shows: no row of the list.
    expect(screen.queryByRole("button", { name: "Manage markets" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(onCategoryChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it.each(["general", "unknown", null])("shows the list for the category %s", (category) => {
    expect(settingsPageOf(category)).toBeNull();
    render(<Settings activeCategory={category as SettingsCategory} settings={settingsState()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  });

  it("changes the theme on the appearance page", () => {
    const onThemeChange = vi.fn();
    render(
      <Settings
        activeCategory="appearance"
        settings={settingsState()}
        onThemeChange={onThemeChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Light" }));
    expect(onThemeChange).toHaveBeenCalledExactlyOnceWith("light");
  });

  it("marks the current language and changes it on the language page", async () => {
    render(<Settings activeCategory="language" settings={settingsState()} />);
    expect(screen.getByRole("button", { name: "English" })).toHaveAttribute("aria-pressed", "true");
    const japanese = screen.getByRole("button", { name: "Japanese" });
    expect(japanese).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(japanese);

    expect(await screen.findByRole("heading", { level: 1, name: "言語" })).toBeVisible();
    expect(i18n.language).toBe("ja");
    expect(screen.getByRole("button", { name: "日本語" })).toHaveAttribute("aria-pressed", "true");
  });

  it("asks a visitor to log in on the notification page", () => {
    const onLogin = vi.fn();
    render(
      <Settings activeCategory="notifications" settings={settingsState()} onLogin={onLogin} />,
    );
    expect(screen.getByText("You are not logged in to Nostr.")).toBeVisible();
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    expect(onLogin).toHaveBeenCalledOnce();
  });

  it("keeps the recovery words on the security page and the mints on the wallet page", () => {
    const seedPhrase =
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    const view = render(
      <Settings activeCategory="security" settings={settingsState(true)} seedPhrase={seedPhrase} />,
    );
    expect(screen.getByRole("button", { name: "View Seed Phrase" })).toBeVisible();
    expect(screen.getByText("Back up your Nostr key in your external signer.")).toBeVisible();
    expect(screen.queryByText("Connected Mints")).toBeNull();

    view.rerender(
      <Settings activeCategory="cashu" settings={settingsState(true)} seedPhrase={seedPhrase} />,
    );
    expect(screen.getByText("Connected Mints")).toBeVisible();
    expect(screen.queryByRole("button", { name: "View Seed Phrase" })).toBeNull();
  });
});
