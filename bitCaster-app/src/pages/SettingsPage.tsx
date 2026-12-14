import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useSearchParams, useNavigate, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { DeferredSettings } from "@/components/settings/DeferredSettings";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { CliCommandText } from "@/components/shared/CliCommandText";
import { SecretWriterLockError } from "@/lib/secretWriterLock";
import { WalletSetupModal } from "@/components/shared/WalletSetupModal";
import { NostrLogoutConfirmModal } from "@/components/shared/NostrLogoutConfirmModal";
import { useNostrLogout } from "@/hooks/useNostrLogout";
import { useWalletStore, DEFAULT_MINT_URL } from "@/stores/wallet";
import { useSettingsStore } from "@/stores/settings";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { useToastStore } from "@/stores/toast";
import { detectMintCapabilities, getMintIconUrl } from "@/lib/mints";
import { requestNotificationPermission } from "@/lib/webNotifications";
import {
  cancelNostrLogin,
  prepareAccountRemoval,
  type RemovalWarning,
  refreshNostrProfile,
  resolveCreatorPubkey,
} from "@/lib/identityOps";
import type { NostrProfileEditorPatch } from "@bitcaster/client-sdk/nostrProfile";

import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostrSignerRevision";
import {
  userAddAndSelectMint,
  userAddRelay,
  userRemoveMint,
  userRemoveRelay,
} from "@/lib/walletOps";
import type { SettingsState, MintConfig, SettingsCategory, ThemeOption } from "@/types/settings";

async function loadBrowserNostrProfileEdit(signal: AbortSignal) {
  const adapter = await import("@/lib/browserNostrProfile");
  return adapter.loadBrowserNostrProfileEdit(signal);
}
async function saveBrowserNostrProfileEdit(patch: NostrProfileEditorPatch, signal: AbortSignal) {
  const adapter = await import("@/lib/browserNostrProfile");
  return adapter.saveBrowserNostrProfileEdit(patch, signal);
}

const VALID_CATEGORIES: readonly SettingsCategory[] = ["general", "cashu", "nostr", "passkeys"];

function isValidCategory(value: string | null): value is SettingsCategory {
  return value !== null && (VALID_CATEGORIES as readonly string[]).includes(value);
}

const APP_VERSION = "0.1.0";

export function SettingsPage() {
  const { t } = useTranslation();
  const walletStore = useWalletStore();
  const settingsStore = useSettingsStore();
  const signerRevision = useSyncExternalStore(
    subscribeToNostrSignerRevision,
    getNostrSignerRevision,
  );
  const navigate = useNavigate();
  const location = useLocation();
  // Subscribe to the setter via a selector so we get the stable reference
  // zustand guarantees for actions — avoids re-running the deep-link effect
  // on every unrelated settings-store update.
  const openCategory = useSettingsStore((s) => s.openCategory);
  const openLogin = useLoginDialogStore((s) => s.openLogin);
  const pendingExtension = useLoginDialogStore((s) => s.pendingExtension);
  function cancelExtension() {
    if (!pendingExtension || useLoginDialogStore.getState().pendingExtension !== pendingExtension)
      return;
    cancelNostrLogin();
    useLoginDialogStore.setState({ pendingExtension: null });
  }
  const [searchParams] = useSearchParams();
  const [walletDialog, setWalletDialog] = useState<{
    generation: number;
  } | null>(null);
  const [isWalletActionPending, setIsWalletActionPending] = useState(false);
  const [walletDialogError, setWalletDialogError] = useState<string | null>(null);
  const walletDialogGeneration = useRef(0);
  const walletActionGeneration = useRef<number | null>(null);
  useEffect(
    () => () => {
      walletDialogGeneration.current += 1;
    },
    [],
  );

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
      likedMarketCloseNotifications: settingsStore.likedMarketCloseNotifications,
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
      profileEditorKey: `${settingsStore.nostrSignerMode}:${signerRevision}:${resolveCreatorPubkey({ nostrSignerMode: settingsStore.nostrSignerMode, nsecSecret: settingsStore.nsecSecret }) ?? ""}`,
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

  // The app bar logout uses the same guard for a local key without a backup.
  const { requestLogout: handleDisconnectNostr, confirmation: logoutConfirmation } =
    useNostrLogout();

  const [removal, setRemoval] = useState<{
    run: ReturnType<typeof prepareAccountRemoval>;
    warning: RemovalWarning;
  } | null>(null);
  async function remove(run: ReturnType<typeof prepareAccountRemoval>, accepted?: RemovalWarning) {
    setIsWalletActionPending(true);
    try {
      const warning = await run(accepted);
      if (warning) setRemoval({ run, warning });
      else window.location.replace("/");
    } catch (error) {
      setRemoval(null);
      useToastStore.getState().addToast({
        type: "error",
        message: error instanceof SecretWriterLockError ? error.message : t("auth.index"),
      });
    } finally {
      setIsWalletActionPending(false);
    }
  }

  const handleRemoveMint = useCallback((url: string) => {
    userRemoveMint(url);
  }, []);

  const closeWalletDialog = useCallback((generation: number) => {
    if (walletDialogGeneration.current !== generation) return;
    walletDialogGeneration.current += 1;
    setWalletDialog(null);
    setIsWalletActionPending(false);
    setWalletDialogError(null);
  }, []);

  const openWalletDialog = useCallback(() => {
    if (useWalletStore.getState().mnemonic) return;
    const generation = ++walletDialogGeneration.current;
    setWalletDialogError(null);
    setIsWalletActionPending(false);
    setWalletDialog({ generation });
  }, []);

  const handleWalletAction = useCallback(
    async (words?: string[]) => {
      if (
        !walletDialog ||
        walletDialogGeneration.current !== walletDialog.generation ||
        walletActionGeneration.current !== null
      )
        return;
      const { generation } = walletDialog;
      if (Boolean(useWalletStore.getState().mnemonic.trim())) {
        closeWalletDialog(generation);
        return;
      }
      walletActionGeneration.current = generation;
      setIsWalletActionPending(true);
      setWalletDialogError(null);
      const isCurrent = () => walletDialogGeneration.current === generation;
      try {
        if (words) {
          const result = await useWalletStore.getState().recoverFromMnemonic(words);
          if (!isCurrent()) return;
          if (!result.valid) {
            setWalletDialogError(result.error ?? t("wallet.setupFailed"));
            return;
          }
        }
        await useWalletStore.getState().ensureImplicitWallet();
        if (!isCurrent()) return;
        closeWalletDialog(generation);
      } catch {
        if (isCurrent()) setWalletDialogError(t("wallet.setupFailed"));
      } finally {
        if (walletActionGeneration.current === generation) walletActionGeneration.current = null;
        if (isCurrent()) setIsWalletActionPending(false);
      }
    },
    [walletDialog, closeWalletDialog, t],
  );

  const handleThemeChange = useCallback(
    (theme: ThemeOption) => {
      settingsStore.setTheme(theme);
    },
    [settingsStore],
  );

  // P22 Link G3 — enabling the opt-in requests browser notification permission.
  // A denial keeps the opt-in OFF so the UI never claims an unusable state.
  const handleLikedMarketCloseNotificationsChange = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      if (!enabled) {
        settingsStore.setLikedMarketCloseNotifications(false);
        return false;
      }
      const permission = await requestNotificationPermission();
      if (permission !== "granted") {
        settingsStore.setLikedMarketCloseNotifications(false);
        if (permission === "denied") {
          useToastStore.getState().addToast({
            type: "error",
            message: "Notifications are blocked in your browser settings.",
          });
        }
        return false;
      }
      settingsStore.setLikedMarketCloseNotifications(true);
      return true;
    },
    [settingsStore],
  );

  return (
    <>
      <DeferredSettings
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
        onLikedMarketCloseNotificationsChange={handleLikedMarketCloseNotificationsChange}
        onTradeNotesChange={settingsStore.setTradeNotesEnabled}
        onProfileIndexerChange={settingsStore.setProfileIndexerEnabled}
        onAddMint={handleAddMint}
        onRemoveMint={handleRemoveMint}
        onMintClick={handleMintClick}
        onLogin={openLogin}
        onCreateWallet={openWalletDialog}
        onConfirmWalletBackup={walletStore.markWalletBackupConfirmed}
        onConfirmSignerBackup={() => settingsStore.setSignerBackupState("confirmed")}
        onDisconnectNostr={handleDisconnectNostr}
        onCancelExtension={pendingExtension ? cancelExtension : undefined}
        onRetryNostrProfile={refreshNostrProfile}
        onLoadNostrProfileEdit={loadBrowserNostrProfileEdit}
        onSaveNostrProfileEdit={saveBrowserNostrProfileEdit}
        onAddRelay={userAddRelay}
        onRemoveRelay={userRemoveRelay}
      />
      {(walletStore.mnemonic || settingsStore.nostrSignerMode !== "none") && (
        <button
          disabled={isWalletActionPending}
          className="block mx-auto my-6 px-4 py-3 text-red-600 dark:text-red-400"
          onClick={() => void remove(prepareAccountRemoval())}
        >
          {t("auth.remove")}
        </button>
      )}
      {removal && (
        <NativeDialog
          ariaLabel={t("auth.remove")}
          canDismiss={!isWalletActionPending}
          onDismiss={() => setRemoval(null)}
        >
          {(dismiss) => (
            <div className="mx-auto mt-20 max-w-md space-y-4 rounded-xl bg-white p-5 text-slate-900 dark:bg-slate-900 dark:text-white">
              <h2 className="font-semibold">{t("auth.remove")}</h2>
              <p>{t("auth.removeDesc")}</p>
              {removal.warning.dangerous && <p role="alert">{t("auth.removeRisk")}</p>}
              {removal.warning.commands.map((command) => (
                <p role="alert" key={command}>
                  <CliCommandText command={command} i18nKey="auth.partial" />
                </p>
              ))}
              <button
                disabled={isWalletActionPending}
                className="w-full rounded-xl bg-red-600 p-3 text-white"
                onClick={() => void remove(removal.run, removal.warning)}
              >
                {t(removal.warning.dangerous ? "auth.dangerousRemove" : "auth.remove")}
              </button>
              <button disabled={isWalletActionPending} className="w-full p-3" onClick={dismiss}>
                {t("common.cancel")}
              </button>
            </div>
          )}
        </NativeDialog>
      )}
      {walletDialog && (
        <WalletSetupModal
          key={walletDialog.generation}
          isCreating={isWalletActionPending}
          error={walletDialogError}
          onClose={() => closeWalletDialog(walletDialog.generation)}
          onCreateNew={() => void handleWalletAction()}
          onImportSeed={(words) => handleWalletAction(words)}
        />
      )}
      {logoutConfirmation && <NostrLogoutConfirmModal {...logoutConfirmation} />}
    </>
  );
}
