import { BrowserRouter, Routes, Route, useNavigate, useLocation } from "react-router";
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
import { MarketsPage } from "@/pages/MarketsPage";
import { MarketDetailPage } from "@/pages/MarketDetailPage";
import { FuturesPage } from "@/pages/FuturesPage";
import { FuturesAssetPage } from "@/pages/FuturesAssetPage";
import { PortfolioPage } from "@/pages/PortfolioPage";
import { CreatorPage } from "@/pages/CreatorPage";
import { MarketCreationPage } from "@/pages/MarketCreationPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { scheduleSettingsPreload } from "@/components/settings/settingsModule";
import { MintDetailPage } from "@/pages/MintDetailPage";
import { UserPage } from "@/pages/UserPage";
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
import {
  getWalletForMnemonicUnit,
  useBalance,
  useWalletStore,
  DEFAULT_MINT_URL,
} from "@/stores/wallet";
import { ToastContainer } from "@/components/ui/Toast";
import { captureBrowserMintPersistenceContext } from "@/lib/cashu";
import {
  recoverBrowserDurableBolt11MintQuotesInPass,
  watchPendingBrowserDurableBolt11MintQuotes,
} from "@/lib/browserDurableBolt11MintQuote";
import {
  recoverBrowserDurableWalletMeltsInPass,
  walletMeltRecoveryDelayMs,
} from "@/lib/browserDurableWalletMelt";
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
  sanitizeNostrDisplayText,
} from "@bitcaster/client-sdk/nostrProfilePage";
import { ownProfileImageUrl, useOwnAvatarLoading } from "@/lib/ownProfileImageUrl";
import { browserWalletScopeIdFromMnemonic } from "@/lib/browserWalletProfile";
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
        <Route path="/" element={<MarketsPage />} />
        <Route path="/markets" element={<MarketsPage />} />
        <Route path="/markets/:id" element={<MarketDetailPage />} />
        <Route path="/futures" element={<FuturesPage />} />
        <Route path="/futures/:asset" element={<FuturesAssetPage />} />
        <Route path="/portfolio" element={<PortfolioPage />} />
        <Route path="/creator" element={<CreatorPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/mint-details" element={<MintDetailPage />} />
        <Route path="/user/:pubkey" element={<UserPage />} />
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
  if (pathname === "/portfolio") return "bitCaster/Portfolio";
  if (pathname === "/creator/new") return "bitCaster/Create Market";
  if (pathname === "/creator") return "bitCaster/Creator";
  if (pathname === "/settings") return "bitCaster/Settings";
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

  // BOLT11 quote recovery is independent from CTF range recovery. One pass
  // checks each pending quote at most once. An online event starts a new pass.
  // The app also watches each unexpired pending quote, so a deposit completes
  // after its sheet closes.
  useEffect(() => {
    if (!walletMnemonic || !nostrSignerReady) return;
    const scopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
    if (scopeId === null) return;
    let cancelled = false;
    let running = false;
    let rerunRequested = false;
    const runPass = async () => {
      if (running) {
        rerunRequested = true;
        return;
      }
      running = true;
      try {
        do {
          rerunRequested = false;
          const passCutoffMs = Date.now();
          let hasMore: boolean;
          try {
            do {
              const result = await recoverBrowserDurableBolt11MintQuotesInPass({ passCutoffMs });
              hasMore = result.hasMore;
            } while (!cancelled && hasMore);
          } catch {
            // A later online event can request one fresh bounded pass.
          }
        } while (!cancelled && rerunRequested);
      } finally {
        running = false;
      }
    };
    const onOnline = () => void runPass();
    window.addEventListener("online", onOnline);
    void runPass();
    const stopWatchingQuotes = watchPendingBrowserDurableBolt11MintQuotes();
    return () => {
      cancelled = true;
      window.removeEventListener("online", onOnline);
      stopWatchingQuotes();
    };
  }, [nostrSignerReady, walletMnemonic]);

  useOnchainDepositStartCheck(walletMnemonic, nostrSignerReady);

  // Wallet melts are persisted before mint I/O. Recover their bounded active
  // work after startup and when connectivity returns.
  useEffect(() => {
    if (!walletMnemonic || !nostrSignerReady) return;
    const scopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
    if (scopeId === null) return;
    let cancelled = false;
    let running = false;
    let rerunRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timerDueAt = 0;
    // A shorter delay replaces a later timer, so an unsettled melt never waits for the slow
    // on-chain cadence.
    const schedule = (delayMs: number) => {
      if (cancelled) return;
      const dueAt = Date.now() + delayMs;
      if (timer !== undefined) {
        if (dueAt >= timerDueAt) return;
        clearTimeout(timer);
      }
      timerDueAt = dueAt;
      timer = setTimeout(() => {
        timer = undefined;
        void runPass();
      }, delayMs);
    };
    const runPass = async () => {
      if (running) {
        rerunRequested = true;
        return;
      }
      running = true;
      const waiting = { pending: 0, waitingOnchain: 0 };
      try {
        do {
          rerunRequested = false;
          let cursor: string | null = null;
          let hasMore = true;
          do {
            if (cancelled) return;
            const context = captureBrowserMintPersistenceContext();
            const result = await recoverBrowserDurableWalletMeltsInPass({
              context,
              cursor,
              walletForMint: async (mintUrl, unit) =>
                (await getWalletForMnemonicUnit(
                  mintUrl,
                  unit,
                  walletMnemonic,
                )) as import("@/lib/browserDurableWalletMelt").BrowserDurableWalletMeltWallet,
            });
            waiting.pending += result.pending;
            waiting.waitingOnchain += result.waitingOnchain;
            cursor = result.nextCursor;
            hasMore = result.hasMore;
          } while (!cancelled && hasMore);
        } while (!cancelled && rerunRequested);
      } catch {
        waiting.pending += 1;
      } finally {
        running = false;
        const delayMs = walletMeltRecoveryDelayMs(waiting);
        if (delayMs !== null) schedule(delayMs);
        if (rerunRequested && !cancelled) {
          rerunRequested = false;
          void runPass();
        }
      }
    };
    const onOnline = () => void runPass();
    window.addEventListener("online", onOnline);
    void runPass();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("online", onOnline);
    };
  }, [nostrSignerReady, walletMnemonic]);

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
