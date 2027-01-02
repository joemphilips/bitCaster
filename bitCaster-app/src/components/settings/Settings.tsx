import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  SettingsProps,
  ThemeOption,
  MintConfig,
  RelayConnectionStatus,
} from "@/types/settings";
import {
  Trash2,
  Plus,
  Eye,
  Check,
  ChevronLeft,
  ChevronRight,
  Fingerprint,
  Landmark,
  Loader2,
  AlertTriangle,
} from "lucide-react";
import { LANGUAGES } from "@/i18n";
import { getRelayUrlValidationError } from "@/lib/walletOps";
import { safeHostname } from "@/lib/url";
import { AddMintForm } from "@/components/shared/AddMintForm";
import { SecretBackupDialog } from "@/components/shared/SecretBackupDialogs";
import { MintRemovalPanel, useMintRemoval } from "@/components/shared/MintRemoval";
import { PasskeySaveButton, PasskeySetup } from "@/components/shared/PasskeySaveButton";
import { usePasskeyAction, usePasskeyCard } from "@/hooks/usePasskeyBackup";
import { IdentityProfile } from "@/components/shared/IdentityProfile";
import { PasskeySettings } from "./PasskeySettings";
import { PrimaryGradientButton } from "@/components/shared/PrimaryGradientButton";
import { BookmarkSettings, HEADING, NotificationSettings } from "./AccountSettings";
import { AutomaticRollSetting } from "./AutomaticRollSetting";
import { LANGUAGE_LABELS, SETTINGS_ROW, SettingsList } from "./SettingsList";
import { settingsPageOf, type SettingsPageName } from "./settingsPages";

//─── Segmented Control ──────────────────────────────────────────────────────

function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { label: string; value: T }[];
  value: T;
  onChange?: (v: T) => void;
}) {
  return (
    <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-700/50 p-1">
      {options.map((opt) => (
        <button
          key={opt.value}
          onClick={() => onChange?.(opt.value)}
          className={`px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${
            value === opt.value
              ? "bg-blue-600 text-white shadow-sm"
              : "text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

// ─── Status Dot ─────────────────────────────────────────────────────────────

function StatusDot({ status }: { status: MintConfig["connectionStatus"] | RelayConnectionStatus }) {
  const colors = {
    connected: "bg-green-500",
    disconnected: "bg-slate-400",
    error: "bg-red-500",
  };
  return <span className={`inline-block w-2 h-2 rounded-full ${colors[status]}`} title={status} />;
}

/** The title of each page. The list names its rows with the same words. */
const PAGE_TITLES = {
  nostr: "settings.account",
  appearance: "settings.appearance",
  language: "settings.language",
  notifications: "settings.notifications",
  security: "settings.security",
  passkeys: "passkey.title",
  cashu: "settings.wallet",
} as const satisfies Record<SettingsPageName, string>;

// ─── Main Settings Component ────────────────────────────────────────────────

export function Settings({
  activeCategory,
  settings,
  seedPhrase,
  walletBackupState,
  localNsecSecret,
  keyBackupRequest,
  seedBackupRequest,
  onCategoryChange,
  onNavigate,
  onThemeChange,
  onAddMint,
  onRemoveMint,
  onCreateWallet,
  onMintClick,
  onLogin,
  reconnect = false,
  hasAccount = false,
  onConfirmSignerBackup,
  onConfirmWalletBackup,
  onDisconnectNostr,
  onCancelExtension,
  onTradeNotesChange,
  onProfileIndexerChange,
  onAddRelay,
  onRemoveRelay,
}: SettingsProps) {
  const { t, i18n } = useTranslation();
  const page = settingsPageOf(activeCategory);
  // The security page opens the passkeys. Every other page opens from the list.
  const parent = page === "passkeys" ? "security" : null;
  const mintRemoval = useMintRemoval((url) => onRemoveMint?.(url));
  const passkeyCard = usePasskeyCard();
  const passkeyAction = usePasskeyAction();
  const { general, cashu, nostr } = settings;

  // Local state for UI interactions. The add-mint subform is owned by
  // AddMintForm itself so the same component can be reused from the
  // portfolio mint selector (P5.2) without duplicating spinner / error
  // state — `onAddMint` resolves only when the underlying wallet store
  // has finished mutating.
  const [backup, setBackup] = useState<"seed" | "nostr-key" | null>(null);
  const [showAddRelay, setShowAddRelay] = useState(false);
  const [newRelayUrl, setNewRelayUrl] = useState("");
  const signerConnected = nostr.connectionStatus === "connected";
  const connectionPending = nostr.connectionStatus === "connecting";

  // A request can name both secrets. The key comes first, and its confirmation opens the
  // recovery words, so each secret has its own confirmation.
  useEffect(() => {
    if (keyBackupRequest && nostr.canRevealLocalNsec && nostr.signerBackupState !== "confirmed") {
      setBackup("nostr-key");
    } else if (seedBackupRequest && seedPhrase) setBackup("seed");
  }, [
    keyBackupRequest,
    nostr.canRevealLocalNsec,
    nostr.signerBackupState,
    seedBackupRequest,
    seedPhrase,
  ]);

  const hasWallet = Boolean(seedPhrase?.trim());
  const backupSecret =
    backup === "seed" ? seedPhrase : nostr.canRevealLocalNsec ? localNsecSecret : null;
  useEffect(() => {
    if (backup && !backupSecret) setBackup(null);
  }, [backup, backupSecret]);

  const relayError = getRelayUrlValidationError(newRelayUrl);

  const handleAddRelay = () => {
    const trimmed = newRelayUrl.trim();
    if (!trimmed || relayError) return;
    onAddRelay?.(trimmed);
    setNewRelayUrl("");
    setShowAddRelay(false);
  };

  const connecting = connectionPending && (
    <div className="flex items-center justify-between gap-3 text-sm text-slate-600 dark:text-slate-300">
      <p role="status" className="flex items-center gap-2">
        <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
        {t("settings.nostrConnecting")}
      </p>
      <button
        type="button"
        onClick={onCancelExtension}
        className="rounded-lg px-3 py-2 font-medium hover:bg-slate-100 dark:hover:bg-slate-700"
      >
        {t("common.cancel")}
      </button>
    </div>
  );

  // An unfinished passkey setup replaces the written-backup and passkey controls.
  // The list and the other pages stay, because a phone has no other way to them.
  const pendingSetup = passkeyCard?.pending && passkeyAction.running !== "create" && (
    <>
      {onCancelExtension && connecting}
      <PasskeySetup pending={passkeyCard.pending} action={passkeyAction} />
    </>
  );

  // The app has one login dialog. A page that needs the account offers it.
  const loginPrompt = !signerConnected && !connectionPending && (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">{t("settings.nostrNotLoggedIn")}</p>
      <button
        type="button"
        onClick={onLogin}
        className="rounded-lg border border-slate-300 px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-700"
      >
        {t(reconnect ? "login.reconnect" : "nav.login")}
      </button>
    </div>
  );

  const bodies: Record<SettingsPageName, React.ReactNode> = {
    nostr: (
      <>
        {loginPrompt}
        {/* The account stays in this browser until logout, also without its signer. */}
        {loginPrompt && hasAccount && (
          <button
            type="button"
            onClick={(event) => onDisconnectNostr?.(event.currentTarget)}
            className="rounded-lg px-3 py-2 text-sm font-medium text-red-500 transition-colors hover:bg-red-50 dark:hover:bg-red-900/20"
          >
            {t("nav.logout")}
          </button>
        )}
        {connecting}
        {/* Profile Preview */}
        {signerConnected && (
          <div>
            <IdentityProfile
              profile={{
                displayName: nostr.profile?.displayName ?? "",
                avatarUrl: nostr.profile?.avatar ?? null,
              }}
              status={nostr.profileFetchStatus}
            />
            <div className="mt-3 flex items-center gap-3">
              <button
                onClick={(event) => onDisconnectNostr?.(event.currentTarget)}
                className="flex items-center gap-2 px-3 py-2 rounded-lg text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 text-sm font-medium transition-colors"
              >
                {t("nav.logout")}
              </button>
            </div>
          </div>
        )}

        {signerConnected && <BookmarkSettings />}
        {/* Relay Management */}
        <div>
          <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-3">
            {t("settings.relays")}
          </h3>
          <div className="space-y-3">
            {nostr.relays.map((relay) => (
              <div
                key={relay.url}
                className="flex items-center gap-3 p-3 rounded-lg bg-slate-50 dark:bg-slate-700/30 border border-slate-100 dark:border-slate-700"
              >
                <StatusDot status={relay.connectionStatus} />
                <span className="font-mono text-sm text-slate-700 dark:text-slate-300 truncate flex-1">
                  {relay.url}
                </span>
                <button
                  onClick={() => onRemoveRelay?.(relay.url)}
                  className="shrink-0 p-1.5 rounded-md text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
                  title={t("settings.removeRelay")}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>

          {showAddRelay ? (
            <div className="mt-3 flex flex-wrap gap-2">
              <input
                type="url"
                value={newRelayUrl}
                onChange={(e) => setNewRelayUrl(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleAddRelay()}
                placeholder="ws://localhost:7778"
                className="flex-1 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-700/50 border border-slate-200 dark:border-slate-600 text-sm font-mono text-slate-900 dark:text-white placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500"
                autoFocus
              />
              <button
                onClick={handleAddRelay}
                disabled={!newRelayUrl.trim() || !!relayError}
                className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 dark:disabled:bg-slate-700 disabled:cursor-not-allowed text-white text-sm font-medium transition-colors"
              >
                {t("common.add")}
              </button>
              <button
                onClick={() => {
                  setShowAddRelay(false);
                  setNewRelayUrl("");
                }}
                className="px-3 py-2 rounded-lg text-slate-500 hover:text-slate-700 dark:hover:text-slate-300 text-sm transition-colors"
              >
                {t("common.cancel")}
              </button>
              {relayError && (
                <div className="basis-full text-xs text-red-500 dark:text-red-400">
                  {relayError}
                </div>
              )}
            </div>
          ) : (
            <button
              onClick={() => setShowAddRelay(true)}
              className="mt-3 flex items-center gap-2 px-3 py-2 rounded-lg text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/20 text-sm font-medium transition-colors"
            >
              <Plus className="w-4 h-4" />
              {t("settings.addRelay")}
            </button>
          )}
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={nostr.tradeNotesEnabled}
          onClick={() => onTradeNotesChange?.(!nostr.tradeNotesEnabled)}
          className="group flex w-full items-center justify-between gap-4 text-left text-sm font-medium text-slate-900 dark:text-white"
        >
          {t("settings.tradeNotes")}
          <span className="inline-flex h-6 w-11 shrink-0 items-center rounded-full bg-slate-300 transition-colors group-aria-checked:bg-blue-600 dark:bg-slate-600 dark:group-aria-checked:bg-blue-600">
            <span className="h-4 w-4 translate-x-1 rounded-full bg-white transition-transform group-aria-checked:translate-x-6" />
          </span>
        </button>

        {/* Optional profile indexer (ADR-028 amendment 2026-11-02) */}
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-slate-900 dark:text-white">
              {t("settings.profileIndexer")}
            </p>
            <p
              id="profile-indexer-description"
              className="mt-0.5 text-sm text-slate-500 dark:text-slate-400"
            >
              {t("settings.profileIndexerDesc")}
            </p>
            {/* The user guide states what the indexer, the relays and image hosts receive. */}
            <a
              href={t("settings.profileIndexerHelpUrl")}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-0.5 inline-block text-sm text-blue-600 hover:underline dark:text-blue-400"
            >
              {t("settings.profileIndexerHelp")}
            </a>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={nostr.profileIndexerEnabled}
            aria-label={t("settings.profileIndexer")}
            aria-describedby="profile-indexer-description"
            onClick={() => onProfileIndexerChange?.(!nostr.profileIndexerEnabled)}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
              nostr.profileIndexerEnabled ? "bg-blue-600" : "bg-slate-300 dark:bg-slate-600"
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                nostr.profileIndexerEnabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>
      </>
    ),
    appearance: (
      <>
        {/* Theme */}
        <div>
          <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2">
            {t("settings.theme")}
          </h3>
          <SegmentedControl<ThemeOption>
            options={[
              { label: t("settings.themeLight"), value: "light" },
              { label: t("settings.themeDark"), value: "dark" },
              { label: t("settings.themeSystem"), value: "system" },
            ]}
            value={general.theme}
            onChange={onThemeChange}
          />
        </div>
      </>
    ),
    language: (
      <ul className="divide-y divide-slate-200 dark:divide-white/10">
        {LANGUAGES.map((lang) => {
          const current = (i18n.resolvedLanguage ?? i18n.language) === lang.code;
          const label = LANGUAGE_LABELS[lang.code];
          return (
            <li key={lang.code}>
              <button
                type="button"
                aria-pressed={current}
                onClick={() => void i18n.changeLanguage(lang.code)}
                className={SETTINGS_ROW}
              >
                <span aria-hidden="true">{lang.flag}</span>
                <span className="flex-1">{label ? t(label) : lang.label}</span>
                {current && <Check className="h-5 w-5 text-blue-500" aria-hidden="true" />}
              </button>
            </li>
          );
        })}
      </ul>
    ),
    notifications: (
      <>
        {loginPrompt}
        {connecting}
        {signerConnected && <NotificationSettings />}
      </>
    ),
    security: pendingSetup || (
      <>
        {!hasWallet && loginPrompt}
        {connecting}
        {hasWallet && (
          <div data-testid="settings-seed-backup">
            {/* Seed Backup */}
            <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-2">
              {t("settings.seedBackup")}
            </h3>
            <p className="text-sm text-slate-600 dark:text-slate-400 mb-3">
              {t("settings.seedBackupDesc")}
            </p>
            {walletBackupState === "needs_backup" && (
              <div className="mb-3 flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                {t("settings.seedBackupReminder")}
              </div>
            )}
            <button
              onClick={() => setBackup("seed")}
              className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-slate-100 dark:bg-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 text-slate-900 dark:text-white text-sm font-medium transition-colors border border-slate-200 dark:border-slate-600"
            >
              <Eye className="w-4 h-4" />
              {t("settings.viewSeedPhrase")}
            </button>
            <PasskeySaveButton
              action={passkeyAction}
              secret="seed"
              variant="settings"
              className="mt-3"
            />
          </div>
        )}
        {signerConnected && (
          <div className="space-y-3">
            {/* The box of a local key has this title itself. */}
            {!nostr.canRevealLocalNsec && (
              <h3 className={HEADING}>{t("settings.localNostrKey")}</h3>
            )}
            {nostr.signerMode === "nsec" && !nostr.canRevealLocalNsec && (
              <PasskeySaveButton action={passkeyAction} secret="nostr-key" variant="settings" />
            )}
            {nostr.canRevealLocalNsec && (
              <div
                data-testid="settings-local-nostr-key"
                className="rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-700/50 dark:bg-amber-900/20"
              >
                <div className="flex items-start gap-3">
                  <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div className="min-w-0 flex-1">
                    <h4 className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                      {t("settings.localNostrKey")}
                    </h4>
                    <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">
                      {t("settings.localNsecBackupHint")}
                    </p>
                    <div className="mt-3 flex flex-wrap items-start gap-3">
                      <button
                        onClick={() => setBackup("nostr-key")}
                        className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-amber-700"
                      >
                        <Eye className="h-4 w-4" />
                        {t("settings.viewNsec")}
                      </button>
                      <PasskeySaveButton
                        action={passkeyAction}
                        secret="nostr-key"
                        variant="settings"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}
            {nostr.signerMode === "nip07" && (
              <p className="text-sm text-slate-600 dark:text-slate-400">
                {t("settings.externalSignerBackup")}
              </p>
            )}
          </div>
        )}
        {/* The known passkey backups of this account have their own page. */}
        {passkeyCard !== null && (
          <button
            type="button"
            onClick={() => onCategoryChange?.("passkeys")}
            className={`${SETTINGS_ROW} border-t border-slate-200 dark:border-white/10`}
          >
            <Fingerprint
              className="h-[22px] w-[22px] shrink-0 text-slate-500 dark:text-slate-400"
              aria-hidden="true"
            />
            <span className="flex-1">{t("passkey.title")}</span>
            <ChevronRight className="h-5 w-5 shrink-0 text-slate-400" aria-hidden="true" />
          </button>
        )}
      </>
    ),
    passkeys:
      pendingSetup ||
      (passkeyCard !== null && <PasskeySettings action={passkeyAction} card={passkeyCard} />),
    cashu: (
      <>
        {!hasWallet && onCreateWallet && (
          <div className="mb-4" data-testid="settings-create-wallet">
            <PrimaryGradientButton onClick={onCreateWallet} icon={Landmark}>
              {t("wallet.createWallet")}
            </PrimaryGradientButton>
          </div>
        )}
        {/* Connected Mints */}
        <div>
          <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-3">
            {t("settings.connectedMints")}
          </h3>
          <div className="space-y-3">
            {cashu.mints.map((mint) => (
              <div key={mint.url} className="space-y-2">
                <div
                  className="flex items-center gap-3 p-3 rounded-lg bg-slate-50 dark:bg-slate-700/30 border border-slate-100 dark:border-slate-700 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-700/50 transition-colors"
                  onClick={() => onMintClick?.(mint.url)}
                >
                  <StatusDot status={mint.connectionStatus} />
                  {/* Mint thumbnail or initials */}
                  <div className="w-8 h-8 overflow-hidden rounded-full bg-white dark:bg-slate-600 flex items-center justify-center flex-shrink-0 border border-slate-200 dark:border-slate-500">
                    {mint.iconUrl ? (
                      <img
                        src={mint.iconUrl}
                        alt=""
                        className="h-full w-full object-cover"
                        onError={(e) => {
                          (e.currentTarget as HTMLImageElement).style.display = "none";
                        }}
                      />
                    ) : (
                      <span className="text-xs font-bold text-slate-700 dark:text-slate-200">
                        {(mint.name ?? safeHostname(mint.url)).slice(0, 2).toUpperCase()}
                      </span>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {mint.name ?? safeHostname(mint.url)}
                      </span>
                      <span
                        className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium ${
                          mint.supportsCTF
                            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300"
                            : "bg-slate-100 dark:bg-slate-600 text-slate-500 dark:text-slate-300"
                        }`}
                      >
                        {mint.supportsCTF
                          ? t("settings.mintSupportsCtf")
                          : t("settings.mintEcashOnly")}
                      </span>
                    </div>
                    <div className="font-mono text-xs text-slate-500 dark:text-slate-400 truncate">
                      {mint.url}
                    </div>
                  </div>
                  {mint.isDefault && (
                    <span className="shrink-0 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-400 text-xs font-semibold">
                      {t("settings.default")}
                    </span>
                  )}
                  {!mint.isDefault && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void mintRemoval.request(mint.url);
                      }}
                      disabled={
                        mintRemoval.removal.kind === "checking" &&
                        mintRemoval.removal.mintUrl === mint.url
                      }
                      className="shrink-0 p-1.5 rounded-md text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors disabled:opacity-50"
                      title={t("settings.removeMint")}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
                {mintRemoval.removal.kind !== "idle" &&
                  mintRemoval.removal.mintUrl === mint.url && (
                    <MintRemovalPanel
                      removal={mintRemoval.removal}
                      onConfirm={mintRemoval.confirm}
                      onCancel={mintRemoval.cancel}
                    />
                  )}
              </div>
            ))}
          </div>

          <div className="mt-3">
            <AddMintForm
              onAddMint={async (url) => {
                if (!onAddMint) return;
                await onAddMint(url);
              }}
            />
          </div>
        </div>

        {signerConnected && <AutomaticRollSetting />}
      </>
    ),
  };

  return (
    <>
      {page === null ? (
        <SettingsList
          theme={general.theme}
          appVersion={general.appVersion}
          loggedIn={signerConnected || connectionPending}
          hasAccount={hasAccount}
          reconnect={reconnect}
          onOpen={onCategoryChange}
          onNavigate={onNavigate}
          onLogin={onLogin}
          onLogout={onDisconnectNostr}
        />
      ) : (
        <div className="mx-auto max-w-xl px-4 pb-8 md:py-6">
          {/* A phone has the way back in the top row of the page. */}
          <button
            type="button"
            onClick={() => onCategoryChange?.(parent)}
            className="mb-3 hidden items-center gap-1 text-sm font-medium text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white md:inline-flex"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            {t(parent ? PAGE_TITLES[parent] : "settings.title")}
          </button>
          {/* Only the page fades in. The way back above it stays, and keeps the focus. */}
          <div key={page} className="animate-enter-fade">
            <h1 className="text-3xl font-bold text-slate-900 dark:text-white">
              {t(PAGE_TITLES[page])}
            </h1>
            <div className="mt-6 space-y-6">{bodies[page]}</div>
          </div>
        </div>
      )}
      {!pendingSetup && backup && backupSecret && (
        <SecretBackupDialog
          settings
          secret={backupSecret}
          passkeySecret={backup}
          onClose={(saved) => {
            setBackup(null);
            if (!saved) return;
            if (backup === "seed") onConfirmWalletBackup?.();
            else onConfirmSignerBackup?.();
          }}
        />
      )}
    </>
  );
}
