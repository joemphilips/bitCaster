import { BrowserRouter, Routes, Route, matchPath, useNavigate, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import {
  AppShell,
  DurableWalletErrors,
  RecoveryIndexStatus,
  ShellBanners,
} from "@/components/shell";
import { SettlementProgress } from "@/components/shell/SettlementProgress";
import { BetaNotice } from "@/components/shell/BetaNotice";
import { PendingWalletMelts } from "@/components/shell/PendingWalletMelts";
import { MarketsViews } from "@/pages/MarketsViews";
import { MarketDetailPage } from "@/pages/MarketDetailPage";
import { FuturesAssetPage } from "@/pages/FuturesAssetPage";
import { MyPage, UserRoute } from "@/pages/MyPage";
import { CreatorPage } from "@/pages/CreatorPage";
import { MarketCreationPage } from "@/pages/MarketCreationPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { scheduleSettingsPreload } from "@/components/settings/settingsModule";
import { MintDetailPage } from "@/pages/MintDetailPage";
import { useEffect, useRef, useState } from "react";
import { useBookmarkSync } from "@/stores/useBookmarkSync";
import { useFollowStore } from "@/stores/follows";
import { useFuturesStore } from "@/stores/futures";
import { useAccountNoticeSync } from "@/hooks/useAccountNoticeSync";
import { useAutomaticRoll } from "@/hooks/useAutomaticRoll";
import { useCreatorSync } from "@/stores/useCreatorSync";
import { useActivityLogSync } from "@/stores/useActivityLogSync";
import { useOrderSettlementLifecycle } from "@/hooks/useOrderSettlementLifecycle";
import { useHeldPositionCloseNotifications } from "@/hooks/useHeldPositionCloseNotifications";
import { useOnchainDepositStartCheck } from "@/hooks/useOnchainDepositStartCheck";
import { useSettingsStore } from "@/stores/settings";
import { useBalance, useWalletStore, DEFAULT_MINT_URL } from "@/stores/wallet";
import { ToastContainer } from "@/components/ui/Toast";
import { useBrowserPaymentRecovery } from "@/hooks/useBrowserPaymentRecovery";
import { startNip17Listener, stopNip17Listener } from "@/lib/nip17-listener";
import { effectiveRelayUrls } from "@/lib/relayDefaults";
import { refreshMintInfoWithoutActivating, userAddAndSelectMint } from "@/lib/walletOps";
import { rehydratePersistedNostrIdentity } from "@/lib/identityOps";
import { useAssetMonitoringReporter } from "@/hooks/useAssetMonitoringReporter";
import { useAccountBookmarkBackfill } from "@/hooks/useAccountBookmarkBackfill";
import { usePushRegistrationSync } from "@/hooks/usePushRegistrationSync";
import { useBrowserOracleRecovery } from "@/hooks/useBrowserOracleRecovery";
import { useBrowserCtfRangeOrderRecovery } from "@/hooks/useBrowserCtfRangeOrderRecovery";
import { useBrowserRecoveryIndex } from "@/hooks/useBrowserRecoveryIndex";
import { useWalletProfileExpected } from "@/hooks/useWalletRecoveryStatus";
import { useWalletHeaderBalance } from "@/hooks/useWalletHeaderBalance";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { DEFAULT_MARKET_BASE_ASSET } from "@bitcaster/client-sdk/marketUnits";
import {
  MAX_NOSTR_PROFILE_NAME_CHARACTERS,
  parseNostrPublicKey,
  sanitizeNostrDisplayText,
} from "@bitcaster/client-sdk/nostrProfilePage";
import { ownProfileImageUrl, useOwnAvatarLoading } from "@/lib/ownProfileImageUrl";
import { useNostrLogout } from "@/hooks/useNostrLogout";
import { NostrLogoutConfirmModal } from "@/components/shared/NostrLogoutConfirmModal";
import { SecretBackupDialogs } from "@/components/shared/SecretBackupDialogs";
import { AccountDialog } from "@/components/login/LoginModal";
import { PushAskDialog } from "@/components/shell/PushAskDialog";
import { useLoginDialogStore } from "@/stores/loginDialog";

/**
 * Paths that render full-window wizards without the app shell. Keeping
 * this list in one place means the {@link WizardRoutes} route table and
 * the layout-selection check in {@link AppRoutes} can't drift apart.
 */
const WIZARD_PATHS = ["/creator/new"] as const;

/**
 * Wizard routes render without the app shell.
 * Kept in a separate component so the hook list stays consistent between
 * wizard and shell renders — mixing the two paths inside a single component
 * with a conditional early return violates the Rules of Hooks and causes
 * blank renders when navigating in/out of a wizard.
 */
function WizardRoutes() {
  return (
    <Routes>
      <Route path="/creator/new" element={<MarketCreationPage />} />
    </Routes>
  );
}

export function ShellRoutes({
  canReadOrderStatus,
  nostrIdentityRestored,
}: {
  canReadOrderStatus: boolean;
  /** The startup restore of the stored Nostr identity has completed. */
  nostrIdentityRestored: boolean;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();
  const searchQuery = new URLSearchParams(location.search).get("search") ?? "";
  const nostrProfile = useSettingsStore((s) => s.nostrProfile);
  const ownPubkey = useConnectedSignerPubkey();
  // Follow the signer, as Settings does. A stored identity that did not reconnect,
  // such as a missing extension after a reload, offers log in. Until the startup
  // restore completes, a stored identity counts as connecting.
  const isLoggedIn = useSettingsStore(
    (s) =>
      s.signerConnectionStatus === "connected" ||
      s.signerConnectionStatus === "connecting" ||
      (!nostrIdentityRestored && s.nostrSignerMode !== "none"),
  );
  // The account stays in this browser until logout, also without its signer.
  const paired = useWalletStore((s) => !!s.pairedPubkey);
  const hasSeed = useWalletStore((s) => !!s.mnemonic);
  const hasSigner = useSettingsStore((s) => s.nostrSignerMode !== "none");
  const { requestLogout, confirmation: logoutConfirmation } = useNostrLogout();
  const { openLogin } = useLoginDialogStore.getState();
  const totalBalance = useWalletHeaderBalance(
    useBalance(undefined, { baseAsset: DEFAULT_MARKET_BASE_ASSET }),
  );

  // An engine without an open numeric market shows no second view.
  const hasFutures = useFuturesStore((s) => !!s.markets?.length);
  const onFutures = location.pathname.startsWith("/futures");
  useEffect(() => void useFuturesStore.getState().load(), []);
  // The route reads each form of a key, so the bar compares keys and not addresses.
  const routeKey = matchPath("/user/:pubkey", location.pathname)?.params.pubkey;
  const navigationItems = [
    {
      label: t("nav.predictions"),
      href: "/markets",
      isActive: location.pathname === "/" || location.pathname.startsWith("/markets"),
    },
    ...(hasFutures || onFutures
      ? [{ label: t("nav.futures"), href: "/futures", isActive: onFutures }]
      : []),
  ];

  const user = {
    // The own kind 0 name is untrusted relay text, as on the profile page.
    name:
      sanitizeNostrDisplayText(nostrProfile?.displayName, MAX_NOSTR_PROFILE_NAME_CHARACTERS, {
        singleLine: true,
      }) || t("settings.profileAnonymous"),
    // Only the key owner signs the own kind 0, so its picture can use any http or https host.
    avatarUrl: ownProfileImageUrl(nostrProfile?.avatar),
    avatarLoading: useOwnAvatarLoading(ownPubkey),
    pubkey: ownPubkey,
    balance: !useWalletProfileExpected() && isLoggedIn ? undefined : totalBalance,
  };

  return (
    <AppShell
      navigationItems={navigationItems}
      onPortfolio={
        location.pathname.startsWith("/portfolio") ||
        // The own key opens My page.
        (!!ownPubkey && !!routeKey && parseNostrPublicKey(routeKey) === ownPubkey)
      }
      // One market: the page has its own way back and its own actions at the bottom.
      immersive={
        /^\/(markets|futures)\/[^/]+\/?$/.test(location.pathname) ||
        // The settings are pages behind My page, with their own way back.
        !!matchPath("/settings", location.pathname)
      }
      user={user}
      isLoggedIn={isLoggedIn}
      hasAccount={hasSeed || hasSigner}
      loginLabel={paired ? t("login.reconnect") : undefined}
      searchQuery={searchQuery}
      onNavigate={(href) => navigate(href)}
      onLogin={openLogin}
      onLogout={requestLogout}
      onSearchChange={(query) => {
        navigate(
          {
            pathname: "/markets",
            search: query ? `?search=${encodeURIComponent(query)}` : "",
          },
          { replace: location.pathname.startsWith("/markets") },
        );
      }}
      onCreateClick={() => navigate("/creator")}
    >
      <ShellBanners>
        <RecoveryIndexStatus />
        <DurableWalletErrors />
        <PendingWalletMelts />
        <SettlementProgress
          canReadStatus={canReadOrderStatus}
          onNavigate={(href) => navigate(href)}
        />
      </ShellBanners>
      <Routes>
        <Route path="/" element={<MarketsViews />} />
        <Route path="/markets" element={<MarketsViews />} />
        <Route path="/markets/:id" element={<MarketDetailPage />} />
        <Route path="/futures" element={<MarketsViews />} />
        <Route path="/futures/:asset" element={<FuturesAssetPage />} />
        <Route path="/portfolio" element={<MyPage />} />
        <Route path="/creator" element={<CreatorPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/mint-details" element={<MintDetailPage />} />
        <Route path="/user/:pubkey" element={<UserRoute />} />
      </Routes>
      {logoutConfirmation && <NostrLogoutConfirmModal {...logoutConfirmation} />}
      <PushAskDialog />
    </AppShell>
  );
}

function titleForPath(pathname: string): string {
  if (pathname === "/" || pathname === "/markets") return "bitCaster/All Markets";
  if (pathname.startsWith("/markets/")) return "bitCaster/Market";
  if (pathname.startsWith("/futures")) return "bitCaster/Futures";
  if (pathname === "/portfolio") return "bitCaster/My page";
  if (pathname === "/creator/new") return "bitCaster/Create Market";
  if (pathname === "/creator") return "bitCaster/Creator";
  if (matchPath("/settings", pathname)) return "bitCaster/Settings";
  if (pathname === "/mint-details") return "bitCaster/Mint Details";
  if (pathname.startsWith("/user/")) return "bitCaster/User";
  return "bitCaster";
}

function AppRoutes() {
  const location = useLocation();
  useBookmarkSync();
  useAutomaticRoll();
  const connected = useConnectedSignerPubkey();
  const subject = useWalletStore((s) => (s.pairedPubkey === connected ? connected : null));
  useEffect(() => {
    void useFollowStore.getState().load(subject, true);
  }, [subject]);
  useAccountNoticeSync();
  useCreatorSync();
  useActivityLogSync();
  useHeldPositionCloseNotifications();
  const nostrSignerMode = useSettingsStore((s) => s.nostrSignerMode);
  const walletMnemonic = useWalletStore((s) => s.mnemonic);
  const walletMintUrls = useWalletStore((s) => s.mints.map(({ url }) => url).join("\n"));
  const [nostrSignerReady, setNostrSignerReady] = useState(false);
  useBrowserOracleRecovery(nostrSignerReady);
  useOrderSettlementLifecycle(nostrSignerReady && nostrSignerMode !== "none", {
    mnemonic: walletMnemonic,
    mintUrls: walletMintUrls.split("\n").filter(Boolean),
  });
  useAssetMonitoringReporter(nostrSignerReady && nostrSignerMode !== "none");
  useAccountBookmarkBackfill();
  usePushRegistrationSync();
  // The backup is always on. It needs no account (ADR-034 recovery index amendment).
  useBrowserRecoveryIndex(walletMnemonic);

  useEffect(() => {
    document.title = titleForPath(location.pathname);
  }, [location.pathname]);

  // Load the lazy Settings chunk while the browser is idle, so that the first
  // Settings visit does not wait on the chunk behind start-up and login work.
  useEffect(() => scheduleSettingsPreload(), []);

  // Re-install the Nostr signer from persisted settings after Zustand
  // hydration. The identityOps helper owns the one-shot/hydration semantics.
  useEffect(() => {
    rehydratePersistedNostrIdentity()
      .catch(() => {})
      .finally(() => setNostrSignerReady(true));
  }, []);

  useBrowserCtfRangeOrderRecovery({
    nostrSignerReady,
    walletMnemonic,
    walletMintUrls,
  });

  useBrowserPaymentRecovery(walletMnemonic, nostrSignerReady);
  useOnchainDepositStartCheck(walletMnemonic, nostrSignerReady);

  // Continuous NIP-17 listener so inbound payment-request DMs are
  // processed regardless of which route is mounted. The per-view
  // subscription inside `useDepositWithdrawState` was lost on reload and
  // missed payments that arrived while the user wasn't on the Receive
  // view — P5 item 5 regression.
  const mnemonic = useWalletStore((s) => s.mnemonic);
  const relayUrlsKey = useSettingsStore((s) => JSON.stringify(s.relays.map((r) => r.url)));
  useEffect(() => {
    if (!mnemonic) return;
    const relays = effectiveRelayUrls(useSettingsStore.getState().relays);
    startNip17Listener(mnemonic, relays).catch((e) => {
      console.warn("[app] startNip17Listener failed:", e);
    });
    return () => {
      stopNip17Listener();
    };
  }, [mnemonic, relayUrlsKey]);

  // Ensure stored mints have full info (CTF badge, NUTs, contact) and that
  // the status indicator reflects reality. Re-fetches any mint missing
  // `info.nuts` — covers pre-P3 users who have a stale mint row in storage.
  // The default mint additionally re-fetches if `nuts.CTF` is missing, since
  // staging enabled NUT-CTF after some users had already snapshot their
  // mint info; without the refresh those users see a stale "Ecash only"
  // badge despite the mint now advertising CTF (P6 P4.4).
  // Also seeds the default mint for first-run users who land directly on
  // /settings or /mint-details (P5 item 1). Wallet creation is now lazy and
  // origin-local; there is no setup wizard route to own mint configuration.
  //
  // Why defer to `onFinishHydration`: Zustand's persist middleware rehydrates
  // asynchronously. On the first render `useWalletStore.getState().mints` is
  // `[]` even for a returning user with persisted mints — reading it here
  // would mis-fire `addMint(DEFAULT_MINT_URL)` and overwrite the seeded
  // info.nuts once hydration lands.
  const mintRehydrateAttempted = useRef(false);
  useEffect(() => {
    if (mintRehydrateAttempted.current) return;
    const runMintRehydrate = () => {
      if (mintRehydrateAttempted.current) return;
      mintRehydrateAttempted.current = true;
      const { mints } = useWalletStore.getState();
      if (mints.length === 0) {
        // Skip seeding while full-window creation flows are visible; those
        // flows can own their setup state while mounted.
        const onWizard = (WIZARD_PATHS as readonly string[]).includes(window.location.pathname);
        if (!onWizard) {
          userAddAndSelectMint(DEFAULT_MINT_URL).catch(() => {});
        }
        return;
      }
      for (const m of mints) {
        const nuts = (m.info as { nuts?: Record<string, unknown> } | undefined)?.nuts;
        const isDefault = m.url === DEFAULT_MINT_URL;
        const missingCtfOnDefault = isDefault && nuts != null && !("CTF" in nuts);
        if (!nuts || missingCtfOnDefault) {
          refreshMintInfoWithoutActivating(m.url).catch(() => {});
        }
      }
    };
    if (useWalletStore.persist.hasHydrated()) {
      runMintRehydrate();
      return;
    }
    const unsub = useWalletStore.persist.onFinishHydration(runMintRehydrate);
    return () => {
      unsub();
    };
  }, []);

  const isWizard = (WIZARD_PATHS as readonly string[]).includes(location.pathname);
  return (
    <>
      {/* Every page, including the wizard, states the beta (ADR-048). */}
      <BetaNotice />
      {isWizard ? (
        <WizardRoutes />
      ) : (
        <ShellRoutes
          canReadOrderStatus={nostrSignerReady && nostrSignerMode !== "none"}
          nostrIdentityRestored={nostrSignerReady}
        />
      )}
      {/* Outside the route switch, so that a secret created in the wizard also gets its dialog. */}
      <AccountDialog creator={isWizard} />
      <SecretBackupDialogs />
    </>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
      <ToastContainer />
    </BrowserRouter>
  );
}
