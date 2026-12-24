import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { ShellRoutes } from "../App";
import { defaultProfileIconSource } from "@/test/defaultProfileIcon";

const settingsState = vi.hoisted(() => ({
  nostrProfile: null as null | { displayName: string; avatar: string },
  signerConnectionStatus: "disconnected",
  signerPublicKey: null as string | null,
}));

vi.mock("@/components/shell", async () => {
  const actual = await vi.importActual<typeof import("@/components/shell")>("@/components/shell");
  return { ...actual, DurableWalletErrors: () => null };
});
vi.mock("@/components/shell/SettlementProgress", () => ({ SettlementProgress: () => null }));
vi.mock("@/pages/MarketsPage", () => ({ MarketsPage: () => <div>Markets page</div> }));
vi.mock("@/pages/MarketDetailPage", () => ({ MarketDetailPage: () => <div>Market detail</div> }));
vi.mock("@/pages/PortfolioPage", () => ({ PortfolioPage: () => <div>Portfolio page</div> }));
vi.mock("@/pages/CreatorPage", () => ({ CreatorPage: () => <div>Creator page</div> }));
vi.mock("@/pages/SettingsPage", () => ({ SettingsPage: () => <div>Settings page</div> }));
vi.mock("@/pages/MintDetailPage", () => ({ MintDetailPage: () => <div>Mint page</div> }));
vi.mock("@/pages/UserPage", () => ({ UserPage: () => <div>User page</div> }));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: Object.assign(
    (selector: (value: typeof settingsState) => unknown) => selector(settingsState),
    { getState: () => settingsState, subscribe: () => () => {} },
  ),
}));
vi.mock("@/stores/wallet", () => ({
  DEFAULT_MINT_URL: "https://mint.example",
  useBalance: () => 0,
  useWalletStore: (selector: (state: { mnemonic: string; mints: [] }) => unknown) =>
    selector({ mnemonic: "", mints: [] }),
}));

// U+202E reverses the following text when a browser displays it.
const RLO = "\u202E";
const LONG_NAME = `Release Three Oracle ${RLO}ruoivaheB evil ${"x".repeat(90)}`;

function renderShell() {
  return render(
    <MemoryRouter initialEntries={["/markets"]}>
      <ShellRoutes canReadOrderStatus={false} nostrIdentityRestored />
    </MemoryRouter>,
  );
}

afterEach(() => {
  Object.assign(settingsState, {
    nostrProfile: null,
    nostrProfileFetchStatus: "not-found",
    signerConnectionStatus: "disconnected",
    signerPublicKey: null,
  });
});

describe("ShellRoutes own profile name", () => {
  it("shows the own kind 0 name without bidi controls, bounded, and truncated in the header", () => {
    settingsState.nostrProfile = { displayName: LONG_NAME, avatar: "" };
    renderShell();

    const name = screen.getByTestId("user-menu-name");
    expect(name.textContent).not.toContain(RLO);
    expect(name.textContent).toMatch(/^Release Three Oracle ruoivaheB evil x+…$/);
    expect(Array.from(name.textContent ?? "")).toHaveLength(101);
    expect(name).toHaveClass("truncate");
    expect(name.className).toMatch(/\bmax-w-/);

    fireEvent.click(screen.getByRole("button", { name: "User" }));
    const overlayName = screen.getByTestId("mobile-user-menu-name");
    expect(overlayName).toHaveTextContent(name.textContent ?? "");
    expect(overlayName).toHaveClass("truncate");
  });

  it("falls back to Anon when the name has no visible character", () => {
    settingsState.nostrProfile = { displayName: `${RLO}\u200B `, avatar: "" };
    renderShell();

    expect(screen.getByTestId("user-menu-name")).toHaveTextContent(/^Anon$/);
  });

  it("names the anonymous fallback in Japanese", async () => {
    await i18n.changeLanguage("ja");
    try {
      renderShell();
      expect(screen.getByTestId("user-menu-name")).toHaveTextContent(/^名前未設定$/);
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it.each([true, false])(
    "keeps the cached picture on refresh only for the same key (%s)",
    (same) => {
      const avatar = "https://img.example/cached.png";
      Object.assign(settingsState, {
        signerConnectionStatus: "connected",
        signerPublicKey: "c".repeat(64),
        nostrProfile: { pubkey: (same ? "c" : "d").repeat(64), displayName: "Me", avatar },
        nostrProfileFetchStatus: "fetching",
      });
      const { container } = renderShell();
      expect(container.querySelectorAll(`img[src="${avatar}"]`)).toHaveLength(same ? 2 : 0);
      expect(screen.queryAllByTestId("profile-placeholder")).toHaveLength(same ? 0 : 2);
    },
  );

  it("shows neutral placeholders while the connected profile loads", () => {
    Object.assign(settingsState, {
      signerConnectionStatus: "connected",
      signerPublicKey: "c".repeat(64),
      nostrProfileFetchStatus: "fetching",
    });
    renderShell();
    expect(screen.getAllByTestId("profile-placeholder")).toHaveLength(2);
    expect(screen.queryByTestId("default-profile-icon")).toBeNull();
  });

  it("shows the connected key's default icon in every own avatar without a picture", () => {
    const key = "c".repeat(64);
    Object.assign(settingsState, { signerConnectionStatus: "connected", signerPublicKey: key });
    renderShell();

    const icon = defaultProfileIconSource(key);
    const sources = () =>
      screen.getAllByRole("img", { name: "Anon" }).map((image) => image.getAttribute("src"));
    // The desktop menu and the mobile tab.
    expect(sources()).toEqual([icon, icon]);
    fireEvent.click(screen.getByRole("button", { name: /^Anon ?User$/ }));
    expect(sources()).toEqual([icon, icon, icon]);
  });

  it("replaces a failed own picture with the key's default icon in every own avatar", () => {
    const key = "c".repeat(64);
    Object.assign(settingsState, {
      nostrProfile: { displayName: "Me", avatar: "https://img.example/missing.png" },
      signerConnectionStatus: "connected",
      signerPublicKey: key,
    });
    renderShell();

    const icon = defaultProfileIconSource(key);
    const images = () => screen.getAllByRole("img", { name: "Me" });
    for (const image of images()) fireEvent.error(image);
    expect(images().map((image) => image.getAttribute("src"))).toEqual([icon, icon]);
    fireEvent.click(screen.getByRole("button", { name: /^Me ?User$/ }));
    expect(images().map((image) => image.getAttribute("src"))).toEqual([icon, icon, icon]);
  });

  // Only the key owner signs the own profile, so any http or https host is allowed.
  it.each([
    ["javascript:alert(1)", false],
    ["data:text/html;base64,PHNjcmlwdD4=", false],
    ["data:image/png;base64,AAAA", true],
    ["data:image/svg+xml,%3Csvg%2F%3E", true],
    ["http://localhost:5173/me.svg", true],
    ["https://img.example/me.png", true],
  ])("loads the own avatar %s only from an http(s) URL or a data image", (avatar, loaded) => {
    settingsState.nostrProfile = { displayName: "Me", avatar };
    const { container } = renderShell();

    const images = Array.from(container.querySelectorAll("img")).map((image) =>
      image.getAttribute("src"),
    );
    if (loaded) expect(images).toContain(avatar);
    else expect(images).not.toContain(avatar);
  });
});
