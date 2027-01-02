import { useCallback, useEffect } from "react";
import { useSearchParams, useNavigate, useLocation } from "react-router";
import { DeferredSettings } from "@/components/settings/DeferredSettings";
import { settingsPageOf } from "@/components/settings/settingsPages";
import { PageTopBar } from "@/components/shell/PageTopBar";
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
import type { SettingsState, MintConfig, ThemeOption } from "@/types/settings";

const APP_VERSION = "0.1.0";

export function SettingsPage() {
  const walletStore = useWalletStore();
  const settingsStore = useSettingsStore();
  const navigate = useNavigate();
  const location = useLocation();
  const openLogin = useLoginDialogStore((s) => s.openLogin);
  const pendingExtension = useLoginDialogStore((s) => s.pendingExtension);
  function cancelExtension() {
    if (useLoginDialogStore.getState().pendingExtension !== pendingExtension) return;
    cancelNostrLogin();
    useSettingsStore.getState().setSignerConnectionStatus("disconnected");
    useLoginDialogStore.setState({ pendingExtension: null });
  }
  const [searchParams] = useSearchParams();
  // The address names the page: /settings is the list, and /settings?category=nostr is one
  // page. So the back control of the browser works, and other pages can link to one page.
  const page = settingsPageOf(searchParams.get("category"));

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
      {/* The shell shows no logo row and no bar on a phone here. A desktop keeps its header. */}
      <div className="md:hidden">
        <PageTopBar
          fallback={
            page === "passkeys" ? "/settings?category=security" : page ? "/settings" : "/portfolio"
          }
        />
      </div>
      <DeferredSettings
        seedBackupRequest={location.state?.openSeedBackup ? location.key : undefined}
        keyBackupRequest={location.state?.openKeyBackup ? location.key : undefined}
        activeCategory={page}
        settings={settingsState}
        seedPhrase={walletStore.mnemonic}
        walletBackupState={walletStore.walletBackupState}
        localNsecSecret={
          settingsStore.nostrSignerMode === "nsec" &&
          settingsStore.signerSource === "implicit-generated"
            ? settingsStore.nsecSecret
            : null
        }
        onCategoryChange={(category) =>
          navigate(category ? `/settings?category=${category}` : "/settings")
        }
        onNavigate={navigate}
        onThemeChange={handleThemeChange}
        onTradeNotesChange={settingsStore.setTradeNotesEnabled}
        onProfileIndexerChange={settingsStore.setProfileIndexerEnabled}
        onAddMint={handleAddMint}
        onRemoveMint={handleRemoveMint}
        onMintClick={handleMintClick}
        onLogin={openLogin}
        reconnect={!!walletStore.pairedPubkey}
        hasAccount={!!walletStore.mnemonic || settingsStore.nostrSignerMode !== "none"}
        onCreateWallet={openLogin}
        onConfirmWalletBackup={walletStore.markWalletBackupConfirmed}
        onConfirmSignerBackup={() => settingsStore.setSignerBackupState("confirmed")}
        onDisconnectNostr={handleDisconnectNostr}
        onCancelExtension={cancelExtension}
        onAddRelay={userAddRelay}
        onRemoveRelay={userRemoveRelay}
      />
      {logoutConfirmation && <NostrLogoutConfirmModal {...logoutConfirmation} />}
    </>
  );
}
