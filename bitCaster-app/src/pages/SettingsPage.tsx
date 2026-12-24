import { useCallback, useEffect } from "react";
import { useSearchParams, useNavigate, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { DeferredSettings } from "@/components/settings/DeferredSettings";
import { NostrLogoutConfirmModal } from "@/components/shared/NostrLogoutConfirmModal";
import { useNostrLogout } from "@/hooks/useNostrLogout";
import { useWalletStore, DEFAULT_MINT_URL } from "@/stores/wallet";
import { useSettingsStore } from "@/stores/settings";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { detectMintCapabilities, getMintIconUrl } from "@/lib/mints";
import { cancelNostrLogin } from "@/lib/identityOps";
import {
  userAddAndSelectMint,
  userAddRelay,
  userRemoveMint,
  userRemoveRelay,
} from "@/lib/walletOps";
import type { SettingsState, MintConfig, SettingsCategory, ThemeOption } from "@/types/settings";

const VALID_CATEGORIES: readonly SettingsCategory[] = ["general", "cashu", "nostr", "passkeys"];

function isValidCategory(value: string | null): value is SettingsCategory {
  return value !== null && (VALID_CATEGORIES as readonly string[]).includes(value);
}

const APP_VERSION = "0.1.0";

export function SettingsPage() {
  const { t } = useTranslation();
  const walletStore = useWalletStore();
  const settingsStore = useSettingsStore();
  const navigate = useNavigate();
  const location = useLocation();
  // Subscribe to the setter via a selector so we get the stable reference
  // zustand guarantees for actions — avoids re-running the deep-link effect
  // on every unrelated settings-store update.
  const openCategory = useSettingsStore((s) => s.openCategory);
  const openLogin = useLoginDialogStore((s) => s.openLogin);
  const pendingExtension = useLoginDialogStore((s) => s.pendingExtension);
  function cancelExtension() {
    if (useLoginDialogStore.getState().pendingExtension !== pendingExtension) return;
    cancelNostrLogin();
    useSettingsStore.getState().setSignerConnectionStatus("disconnected");
    useLoginDialogStore.setState({ pendingExtension: null });
  }
  const [searchParams] = useSearchParams();

  // Allow other parts of the app (e.g. the market creation wizard) to
  // deep-link to a specific category via /settings?category=nostr. Use
  // `openCategory` (non-toggling) rather than `setActiveCategory`, because
  // StrictMode double-invokes effects and a toggle cancels itself.
  useEffect(() => {
    const categoryParam = searchParams.get("category");
    if (isValidCategory(categoryParam)) {
      openCategory(categoryParam);
    }
  }, [searchParams, openCategory]);

  useEffect(() => {
    let robotsMeta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    const previousContent = robotsMeta?.content ?? null;
    const created = !robotsMeta;
    if (!robotsMeta) {
      robotsMeta = document.createElement("meta");
      robotsMeta.name = "robots";
      document.head.appendChild(robotsMeta);
    }
    robotsMeta.content = "noindex";
    return () => {
      if (created) {
        robotsMeta?.remove();
      } else if (robotsMeta && previousContent !== null) {
        robotsMeta.content = previousContent;
      }
    };
  }, []);

  // Map wallet mints → MintConfig[]
  const mintConfigs: MintConfig[] = walletStore.mints.map((m) => {
    const info = m.info as Record<string, unknown> | undefined;
    const { ctf } = detectMintCapabilities(info);
    return {
      url: m.url,
      name: info?.name as string | undefined,
      iconUrl: getMintIconUrl(m.url, info),
      isDefault: m.url === DEFAULT_MINT_URL,
      connectionStatus:
        walletStore.mintConnectionStatuses[m.url] === "connected"
          ? "connected"
          : walletStore.mintConnectionStatuses[m.url] === "failed"
            ? "error"
            : "disconnected",
      supportsCTF: ctf,
      addedDate: "",
    };
  });

  const settingsState: SettingsState = {
    general: {
      baseCurrency: settingsStore.baseCurrency,
      language: settingsStore.language,
      theme: settingsStore.theme,
      appVersion: APP_VERSION,
    },
    cashu: {
      mints: mintConfigs,
    },
    nostr: {
      signerMode: settingsStore.nostrSignerMode,
      connectionStatus:
        pendingExtension && settingsStore.signerConnectionStatus === "disconnected"
          ? "connecting"
          : settingsStore.signerConnectionStatus,
      signerSource: settingsStore.signerSource,
      signerBackupState: settingsStore.signerBackupState,
      canRevealLocalNsec:
        settingsStore.nostrSignerMode === "nsec" &&
        settingsStore.signerSource === "implicit-generated" &&
        !!settingsStore.nsecSecret,
      profile: settingsStore.nostrProfile,
      profileFetchStatus: settingsStore.nostrProfileFetchStatus,
      relays: settingsStore.relays,
      tradeNotesEnabled: settingsStore.tradeNotesEnabled,
      profileIndexerEnabled: settingsStore.profileIndexerEnabled,
    },
  };

  const handleAddMint = useCallback(
    async (url: string) => {
      const status = await walletStore.testMintConnection(url);
      // The add-mint form shows a localized connection message for this failure.
      if (status === "failed") throw new Error("The mint connection test failed.");
      await userAddAndSelectMint(url);
    },
    [walletStore],
  );

  const handleMintClick = useCallback(
    (url: string) => {
      navigate(`/mint-details?mintUrl=${encodeURIComponent(url)}`);
    },
    [navigate],
  );

  const { requestLogout: handleDisconnectNostr, confirmation: logoutConfirmation } =
    useNostrLogout();

  const handleRemoveMint = useCallback((url: string) => {
    userRemoveMint(url);
  }, []);

  const handleThemeChange = useCallback(
    (theme: ThemeOption) => {
      settingsStore.setTheme(theme);
    },
    [settingsStore],
  );

  return (
    <>
      <DeferredSettings
        seedBackupRequest={location.state?.openSeedBackup ? location.key : undefined}
        keyBackupRequest={location.state?.openKeyBackup ? location.key : undefined}
        activeCategory={settingsStore.activeCategory}
        settings={settingsState}
        seedPhrase={walletStore.mnemonic}
        walletBackupState={walletStore.walletBackupState}
        localNsecSecret={
          settingsStore.nostrSignerMode === "nsec" &&
          settingsStore.signerSource === "implicit-generated"
            ? settingsStore.nsecSecret
            : null
        }
        onCategoryToggle={settingsStore.setActiveCategory}
        onThemeChange={handleThemeChange}
        onTradeNotesChange={settingsStore.setTradeNotesEnabled}
        onProfileIndexerChange={settingsStore.setProfileIndexerEnabled}
        onAddMint={handleAddMint}
        onRemoveMint={handleRemoveMint}
        onMintClick={handleMintClick}
        onLogin={openLogin}
        reconnect={!!walletStore.pairedPubkey}
        onCreateWallet={openLogin}
        onConfirmWalletBackup={walletStore.markWalletBackupConfirmed}
        onConfirmSignerBackup={() => settingsStore.setSignerBackupState("confirmed")}
        onDisconnectNostr={handleDisconnectNostr}
        onCancelExtension={cancelExtension}
        onAddRelay={userAddRelay}
        onRemoveRelay={userRemoveRelay}
      />
      {settingsState.nostr.connectionStatus === "disconnected" &&
        (walletStore.mnemonic || settingsStore.nostrSignerMode !== "none") && (
          <button
            className="mx-auto block py-3 text-red-600"
            onClick={() => handleDisconnectNostr()}
          >
            {t("nav.logout")}
          </button>
        )}
      {logoutConfirmation && <NostrLogoutConfirmModal {...logoutConfirmation} />}
    </>
  );
}
