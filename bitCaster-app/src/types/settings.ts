// =============================================================================
// Settings Category
// =============================================================================

/**
 * One page of the settings, as `/settings?category=<name>` names it. Null is the list.
 * "nostr" is the profile and account page and "cashu" is the wallet page. The security
 * page opens the "passkeys" page. "general" was a card of the former layout: a link
 * with it opens the list.
 */
export type SettingsCategory =
  | "general"
  | "cashu"
  | "nostr"
  | "passkeys"
  | "appearance"
  | "language"
  | "notifications"
  | "security"
  | null;

// =============================================================================
// General Settings Types
// =============================================================================

export type BaseCurrency = "BTC" | "USD" | "JPY";
export type ThemeOption = "light" | "dark" | "system";
export type LanguageCode = "en" | "ja";

export interface GeneralSettings {
  baseCurrency: BaseCurrency;
  language: LanguageCode;
  theme: ThemeOption;
  appVersion: string;
}

// =============================================================================
// Cashu Settings Types
// =============================================================================

export type MintConnectionStatus = "connected" | "disconnected" | "error";

export interface MintConfig {
  url: string;
  name?: string;
  iconUrl?: string;
  isDefault: boolean;
  connectionStatus: MintConnectionStatus;
  supportsCTF: boolean;
  addedDate: string;
}

export interface CashuSettings {
  mints: MintConfig[];
}

// =============================================================================
// Nostr Settings Types
// =============================================================================

export type NostrSignerMode = "none" | "nip07" | "nsec";
export type NostrSignerSource = "none" | "implicit-generated" | "user-nsec" | "nip07";
export type SecretBackupState = "none" | "needs_backup" | "confirmed";
export type NostrProfileFetchStatus = "idle" | "fetching" | "found" | "not-found" | "unavailable";
export type RelayConnectionStatus = "connected" | "disconnected";

export interface NostrProfile {
  pubkey: string;
  displayName: string;
  avatar: string;
  nip05: string;
  nip05verified: boolean;
  bio: string;
}

export interface RelayConfig {
  url: string;
  connectionStatus: RelayConnectionStatus;
}

export interface NostrSettings {
  signerMode: NostrSignerMode;
  connectionStatus?: "disconnected" | "connecting" | "connected";
  signerSource: NostrSignerSource;
  signerBackupState: SecretBackupState;
  canRevealLocalNsec: boolean;
  profile: NostrProfile | null;
  profileFetchStatus: NostrProfileFetchStatus;
  relays: RelayConfig[];
  /** Read profile statistics from the optional indexer. */
  profileIndexerEnabled: boolean;
  tradeNotesEnabled: boolean;
}

// =============================================================================
// Combined Settings State
// =============================================================================

export interface SettingsState {
  general: GeneralSettings;
  cashu: CashuSettings;
  nostr: NostrSettings;
}

// =============================================================================
// Component Props
// =============================================================================

export interface SettingsProps {
  /** The page to show. Null shows the list of all pages. */
  activeCategory: SettingsCategory;

  /** All settings state */
  settings: SettingsState;

  /** Wallet seed phrase (mnemonic) to display in the seed backup section */
  seedPhrase?: string;

  walletBackupState?: SecretBackupState;
  localNsecSecret?: string | null;
  /** Navigation that requested the written key backup warning. */
  keyBackupRequest?: string;
  seedBackupRequest?: string;

  /** The user opens a page from the list, or goes back to the list (null). */
  onCategoryChange?: (category: SettingsCategory) => void;
  /** A row of the list opens another page of the app. */
  onNavigate?: (href: string) => void;

  // General callbacks
  onThemeChange?: (theme: ThemeOption) => void;
  // Cashu callbacks
  onAddMint?: (url: string) => Promise<void>;
  onRemoveMint?: (url: string) => void;
  onCreateWallet?: () => void;
  onMintClick?: (url: string) => void;

  // Nostr callbacks
  /** Opens the login dialog of the app. */
  onLogin?: () => void;
  /** The account of this browser only needs its signer again. */
  reconnect?: boolean;
  /** This browser holds a seed or a signer. The list offers log out, also without a signer. */
  hasAccount?: boolean;
  onConfirmSignerBackup?: () => void;
  onConfirmWalletBackup?: () => void;
  /** Receives the control that asked, so focus can return to it after a dialog. */
  onDisconnectNostr?: (returnFocusTo?: HTMLElement | null) => void;
  onCancelExtension?: () => void;
  onTradeNotesChange?: (enabled: boolean) => void;
  onProfileIndexerChange?: (enabled: boolean) => void;
  onAddRelay?: (url: string) => void;
  onRemoveRelay?: (url: string) => void;
}
