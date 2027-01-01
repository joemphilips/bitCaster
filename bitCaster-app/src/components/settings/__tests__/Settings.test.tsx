import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { generateSecretKey } from "nostr-tools/pure";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { MemoryRouter } from "react-router";
import { useSettingsStore } from "@/stores/settings";
import { Settings } from "../Settings";
import i18n from "@/i18n";
import { getNdk } from "@/lib/nostr";
import { useToastStore } from "@/stores/toast";
import type { SettingsState } from "@/types/settings";

function settingsState(overrides: Partial<SettingsState["nostr"]> = {}): SettingsState {
  return {
    general: {
      baseCurrency: "BTC",
      language: "en",
      theme: "dark",
      appVersion: "test",
    },
    cashu: {
      mints: [],
    },
    nostr: {
      signerMode: "none",
      connectionStatus:
        overrides.signerMode && overrides.signerMode !== "none" ? "connected" : "disconnected",
      signerSource: "none",
      signerBackupState: "none",
      canRevealLocalNsec: false,
      profile: null,
      profileFetchStatus: "idle",
      relays: [],
      profileIndexerEnabled: true,
      tradeNotesEnabled: true,
      ...overrides,
    },
  };
}

describe("Settings Nostr connection", () => {
  beforeEach(() => vi.stubGlobal("nostr", { getPublicKey: vi.fn() }));
  afterEach(() => vi.unstubAllGlobals());

  it("shows that the user is not logged in and opens the login dialog", () => {
    const login = vi.fn();
    render(<Settings activeCategory="nostr" settings={settingsState()} onLogin={login} />);
    expect(screen.getByText("You are not logged in to Nostr.")).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    expect(login).toHaveBeenCalledOnce();
  });

  it("offers to reconnect the account of this browser", () => {
    const login = vi.fn();
    render(
      <Settings activeCategory="nostr" settings={settingsState()} onLogin={login} reconnect />,
    );
    expect(screen.queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(login).toHaveBeenCalledOnce();
  });

  it("does not present a cached extension identity as connected during rehydration", () => {
    const disconnect = vi.fn();
    render(
      <Settings
        activeCategory="nostr"
        onCancelExtension={disconnect}
        settings={settingsState({
          signerMode: "nip07",
          connectionStatus: "connecting",
          profile: {
            pubkey: "a".repeat(64),
            displayName: "Cached Alice",
            avatar: "",
            nip05: "",
            nip05verified: false,
            bio: "",
          },
        })}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Connecting to Nostr");
    expect(screen.queryByText("Cached Alice")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Log out" })).not.toBeInTheDocument();
    expect(screen.queryByText("You are not logged in to Nostr.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(disconnect).toHaveBeenCalledOnce();
  });
});

describe("Settings logout", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it.each([
    ["en", "Log out", "Disconnect"],
    ["ja", "ログアウト", "切断"],
  ])("uses the app bar name for the logout in %s", async (language, name, oldName) => {
    await i18n.changeLanguage(language);
    const logout = vi.fn();
    render(
      <Settings
        activeCategory="nostr"
        settings={settingsState({ signerMode: "nip07" })}
        onDisconnectNostr={logout}
      />,
    );

    expect(screen.queryByRole("button", { name: oldName })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name }));
    expect(logout).toHaveBeenCalledOnce();
  });
});

describe("Settings profile picture", () => {
  it.each(["", "https://example.com/avatar.png"])("renders the picture state for %j", (avatar) => {
    const { container } = render(
      <Settings
        activeCategory="nostr"
        settings={settingsState({
          signerMode: "nip07",
          profile: {
            pubkey: "a".repeat(64),
            displayName: "Alice",
            avatar,
            nip05: "",
            nip05verified: false,
            bio: "",
          },
        })}
      />,
    );
    expect(screen.getByText("Alice")).toBeVisible();
    if (avatar) expect(screen.getByRole("img", { name: "Alice" })).toHaveAttribute("src", avatar);
    else expect(container.querySelector("img")).toBeNull();
  });
});

describe("Settings local nsec reveal", () => {
  it("shows local key backup for an implicit signer without a relay profile", () => {
    render(
      <Settings
        activeCategory="security"
        settings={settingsState({
          signerMode: "nsec",
          signerSource: "implicit-generated",
          signerBackupState: "needs_backup",
          canRevealLocalNsec: true,
        })}
        localNsecSecret="nsec1generated"
      />,
    );

    expect(screen.getByRole("button", { name: /view nsec/i })).toBeInTheDocument();
    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
  });

  it("hides the reveal affordance for NIP-07 signers", () => {
    render(
      <Settings
        activeCategory="security"
        settings={settingsState({
          signerMode: "nip07",
          signerSource: "nip07",
          signerBackupState: "confirmed",
          canRevealLocalNsec: false,
        })}
      />,
    );

    expect(screen.queryByRole("button", { name: /view nsec/i })).not.toBeInTheDocument();
    expect(screen.getByText(/back up your nostr key in your external signer/i)).toBeInTheDocument();
  });
});

describe("Settings generated nsec reveal modal (P22 Link E)", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps the settings backdrop inert and clears a revealed nsec on native cancel", () => {
    const onConfirmSignerBackup = vi.fn();
    render(
      <Settings
        activeCategory="security"
        settings={settingsState({
          signerMode: "nsec",
          signerSource: "implicit-generated",
          canRevealLocalNsec: true,
        })}
        localNsecSecret="nsec-test-placeholder"
        onConfirmSignerBackup={onConfirmSignerBackup}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /view nsec/i }));
    const dialog = screen.getByRole("dialog", { name: "Nostr private-key backup" });
    fireEvent.click(dialog);
    expect(dialog).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByTestId("generated-nsec-value")).toBeInTheDocument();

    fireEvent(dialog, new Event("cancel", { cancelable: true }));

    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Nostr private-key backup" }),
    ).not.toBeInTheDocument();
    expect(onConfirmSignerBackup).not.toHaveBeenCalled();
  });

  it("masks a generated key again after 15 seconds", () => {
    vi.useFakeTimers();
    render(
      <Settings
        activeCategory="security"
        settings={settingsState({
          signerMode: "nsec",
          signerSource: "implicit-generated",
          canRevealLocalNsec: true,
        })}
        localNsecSecret="nsec-test-placeholder"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /view nsec/i }));
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.getByTestId("generated-nsec-value")).not.toHaveClass("blur-sm");
    act(() => vi.advanceTimersByTime(15_000));
    expect(screen.getByRole("button", { name: "Show" })).toBeVisible();
    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
  });

  it("reveals only the nsec with the eye button", () => {
    const nsec = nip19.nsecEncode(generateSecretKey());

    render(
      <Settings
        activeCategory="security"
        settings={settingsState({
          signerMode: "nsec",
          signerSource: "implicit-generated",
          signerBackupState: "needs_backup",
          canRevealLocalNsec: true,
        })}
        localNsecSecret={nsec}
      />,
    );

    // Open the masked dialog, then reveal the key.
    fireEvent.click(screen.getByRole("button", { name: /view nsec/i }));
    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));

    expect(screen.getByRole("dialog")).not.toHaveTextContent(/npub|keep private/i);
    const nsecValue = screen.getByTestId("generated-nsec-value");
    expect(nsecValue).toHaveTextContent(nsec);

    expect(screen.getByRole("button", { name: /copy nsec/i })).toBeInTheDocument();
  });
});

describe("Settings wallet seed backup visibility", () => {
  const walletSeedPhrase =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

  it("hides seed backup controls when no wallet exists", () => {
    render(<Settings activeCategory="security" settings={settingsState()} seedPhrase="" />);

    expect(screen.queryByText("Seed Backup")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /view seed phrase/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /replace wallet/i })).not.toBeInTheDocument();
  });

  it.each([
    ["seed", /view seed phrase/i, "Wallet seed phrase backup"],
    ["nostr-key", /view nsec/i, "Nostr private-key backup"],
  ] as const)(
    "confirms the written backup of the %s only with I wrote it down",
    (secret, view, title) => {
      const onConfirmWalletBackup = vi.fn();
      const onConfirmSignerBackup = vi.fn();
      render(
        <Settings
          activeCategory="security"
          settings={settingsState({
            signerMode: "nsec",
            signerSource: "implicit-generated",
            signerBackupState: "needs_backup",
            canRevealLocalNsec: true,
          })}
          seedPhrase={walletSeedPhrase}
          walletBackupState="needs_backup"
          localNsecSecret="nsec-test-placeholder"
          onConfirmWalletBackup={onConfirmWalletBackup}
          onConfirmSignerBackup={onConfirmSignerBackup}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: view }));
      expect(screen.getByRole("heading", { name: title })).toBeVisible();
      // The user cannot have written down a secret that was never shown or copied.
      expect(screen.getByRole("button", { name: "I wrote it down" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Show" }));
      if (secret === "seed") {
        expect(screen.getAllByText("abandon", { selector: "span" })).toHaveLength(11);
        expect(screen.getByText("about", { selector: "span" })).toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("heading", { name: title })).not.toBeInTheDocument();
      expect(onConfirmWalletBackup).not.toHaveBeenCalled();
      expect(onConfirmSignerBackup).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: view }));
      fireEvent.click(screen.getByRole("button", { name: "Show" }));
      fireEvent.click(screen.getByRole("button", { name: "I wrote it down" }));
      expect(screen.queryByRole("heading", { name: title })).not.toBeInTheDocument();
      expect(onConfirmWalletBackup).toHaveBeenCalledTimes(secret === "seed" ? 1 : 0);
      expect(onConfirmSignerBackup).toHaveBeenCalledTimes(secret === "nostr-key" ? 1 : 0);
    },
  );

  it("hides the open seed modal when the wallet disappears", () => {
    const { rerender } = render(
      <Settings
        activeCategory="security"
        settings={settingsState()}
        seedPhrase={walletSeedPhrase}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /view seed phrase/i }));
    expect(screen.getByRole("heading", { name: "Wallet seed phrase backup" })).toBeVisible();

    rerender(<Settings activeCategory="security" settings={settingsState()} seedPhrase="" />);

    expect(
      screen.queryByRole("heading", { name: "Wallet seed phrase backup" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /view seed phrase/i })).not.toBeInTheDocument();
    expect(screen.queryAllByText("abandon", { selector: "span" })).toHaveLength(0);
  });
});

describe("Settings automatic bookmark (ADR-059 decision 8)", () => {
  const changes: Array<{ method: string; path: string; body: unknown; signed: boolean }> = [];
  beforeEach(() => {
    changes.length = 0;
    useToastStore.setState({ toasts: [] });
    getNdk().signer = new NDKPrivateKeySigner("11".repeat(32));
    // The engine account settings resource of the REST contract.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const { pathname } = new URL(String(input));
        if (pathname === "/api/v1/account/settings" && (init.method ?? "GET") === "GET")
          return Response.json({
            autoBookmark: false,
            resolutionNotices: true,
            creationNotices: true,
          });
        changes.push({
          method: init.method ?? "GET",
          path: pathname,
          body: JSON.parse(String(init.body)),
          signed: new Headers(init.headers).get("authorization")?.startsWith("Nostr ") ?? false,
        });
        return new Response(null, { status: 204 });
      }),
    );
  });
  afterEach(() => {
    getNdk().signer = undefined;
    vi.unstubAllGlobals();
  });

  it("shows the account value after login and changes it on the engine", async () => {
    render(<Settings activeCategory="nostr" settings={settingsState({ signerMode: "nsec" })} />);
    const toggle = await screen.findByRole("switch", { name: "Bookmark markets I trade in" });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(changes).toEqual([
      {
        method: "PUT",
        path: "/api/v1/account/settings/autoBookmark",
        body: { enabled: true },
        signed: true,
      },
    ]);
  });

  it("shows no switch and names the failure when the engine read fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 503 })),
    );
    render(<Settings activeCategory="nostr" settings={settingsState({ signerMode: "nsec" })} />);

    await waitFor(() =>
      expect(useToastStore.getState().toasts.map(({ message }) => message)).toEqual([
        "Could not load the setting.",
      ]),
    );
    expect(screen.queryByRole("switch", { name: "Bookmark markets I trade in" })).toBeNull();
  });

  it("has no switch without login", () => {
    render(<Settings activeCategory="nostr" settings={settingsState()} />);
    expect(screen.queryByRole("switch", { name: "Bookmark markets I trade in" })).toBeNull();
  });
});

describe("Settings wallet setup entry", () => {
  it("offers setup only when the mnemonic is absent", () => {
    const onCreateWallet = vi.fn();
    const view = render(
      <Settings
        activeCategory="cashu"
        settings={settingsState()}
        seedPhrase=""
        onCreateWallet={onCreateWallet}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create Wallet" }));
    expect(onCreateWallet).toHaveBeenCalledOnce();
    view.rerender(
      <Settings
        activeCategory="cashu"
        settings={settingsState()}
        seedPhrase="existing wallet"
        onCreateWallet={onCreateWallet}
      />,
    );
    expect(screen.queryByRole("button", { name: "Create Wallet" })).not.toBeInTheDocument();
  });
});

it("opens the seed backup from logout without a local Nostr key", () => {
  render(
    <Settings
      activeCategory="cashu"
      settings={settingsState({ signerMode: "nip07" })}
      seedPhrase="abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
      seedBackupRequest="request"
    />,
  );
  expect(screen.getByRole("dialog", { name: "Wallet seed phrase backup" })).toBeVisible();
});

afterEach(() => {
  useSettingsStore.setState({ signerConnectionStatus: "disconnected", signerPublicKey: null });
});

it("links to the own page without an editor", () => {
  const key = "01".repeat(32);
  useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: key });
  render(
    <MemoryRouter>
      <Settings activeCategory="nostr" settings={settingsState({ signerMode: "nip07" })} />
    </MemoryRouter>,
  );
  expect(screen.getByTestId("identity-profile")).toHaveClass("pt-4");
  expect(screen.getByRole("link", { name: "My page" })).toHaveAttribute(
    "href",
    `/user/${nip19.npubEncode(key)}`,
  );
  expect(screen.queryByTestId("nostr-profile-edit")).toBeNull();
});

describe("Settings language", () => {
  const walletSeedPhrase =
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
  const mints = [
    {
      url: "https://mint.example",
      name: "Mint A",
      isDefault: true,
      connectionStatus: "connected" as const,
      supportsCTF: true,
      addedDate: "2026-01-01",
    },
  ];

  it("shows the wallet and the security page in Japanese", async () => {
    await i18n.changeLanguage("ja");
    try {
      const view = render(
        <Settings
          activeCategory="cashu"
          settings={{ ...settingsState(), cashu: { mints } }}
          seedPhrase={walletSeedPhrase}
          walletBackupState="needs_backup"
        />,
      );
      expect(screen.getByRole("heading", { level: 1, name: "ウォレット" })).toBeInTheDocument();
      for (const text of ["接続済みミント", "CTF対応", "デフォルト"])
        expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.queryByText(/Wallet|Connected Mints|CTF supported|Default/)).toBeNull();

      view.rerender(
        <Settings
          activeCategory="security"
          settings={settingsState()}
          seedPhrase={walletSeedPhrase}
          walletBackupState="needs_backup"
        />,
      );
      expect(screen.getByRole("heading", { level: 1, name: "セキュリティ" })).toBeInTheDocument();
      for (const text of [
        "シードバックアップ",
        "ウォレットのシードフレーズをバックアップします。このフレーズを持つ人は誰でも資産にアクセスできます。",
        "このブラウザーに頼る前に、このフレーズを保存してください。",
      ])
        expect(screen.getByText(text)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "シードフレーズを表示" })).toBeInTheDocument();
      expect(screen.queryByText(/Security|Seed Backup|View Seed Phrase/)).toBeNull();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("shows the Nostr login state in Japanese", async () => {
    await i18n.changeLanguage("ja");
    try {
      render(<Settings activeCategory="nostr" settings={settingsState()} />);
      expect(screen.getByText("Nostrにログインしていません。")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "ログイン" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "リレーを追加" })).toBeInTheDocument();
      expect(screen.queryByText(/not logged in|Log in/)).toBeNull();
    } finally {
      await i18n.changeLanguage("en");
    }
  });
});

it("lets the user turn off public super chat notes in Nostr settings", () => {
  const change = vi.fn();
  const view = render(
    <Settings activeCategory="nostr" settings={settingsState()} onTradeNotesChange={change} />,
  );
  const toggle = screen.getByRole("switch", { name: "Post super chats to Nostr" });
  expect(toggle).toBeChecked();
  fireEvent.click(toggle);
  expect(change).toHaveBeenCalledExactlyOnceWith(false);
  view.rerender(
    <Settings activeCategory="nostr" settings={settingsState({ tradeNotesEnabled: false })} />,
  );
  expect(toggle).not.toBeChecked();
});

describe("Settings profile indexer", () => {
  it("links the Japanese description to the Japanese user guide", async () => {
    await i18n.changeLanguage("ja");
    try {
      render(<Settings activeCategory="nostr" settings={settingsState()} />);
      expect(screen.getByRole("link", { name: "インデクサーに伝わる情報" })).toHaveAttribute(
        "href",
        "https://bitcasterdoc.com/ja/user-guide/core-concepts/resolution/#オラクルのプロフィールを確認する",
      );
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("shows the indexer switch in Nostr settings and reports the requested value", () => {
    const changes: boolean[] = [];
    const view = render(
      <Settings
        activeCategory="nostr"
        settings={settingsState()}
        onProfileIndexerChange={(enabled) => changes.push(enabled)}
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Profile indexer" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    // One sentence states the feature. The user guide states what the indexer and relays see.
    expect(toggle).toHaveAccessibleDescription(
      "Loads follower counts, first activity dates, notes, and your profile from Primal and an index relay.",
    );
    expect(screen.getByRole("link", { name: "What the indexer sees" })).toHaveAttribute(
      "href",
      "https://bitcasterdoc.com/user-guide/core-concepts/resolution/#check-the-oracle-profile",
    );
    fireEvent.click(toggle);
    expect(changes).toEqual([false]);
    view.rerender(
      <Settings
        activeCategory="nostr"
        settings={settingsState({ profileIndexerEnabled: false })}
      />,
    );
    expect(screen.getByRole("switch", { name: "Profile indexer" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });
});
