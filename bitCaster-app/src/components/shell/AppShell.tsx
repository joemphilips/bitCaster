import { Link } from "react-router";
import { nip19 } from "nostr-tools";
import { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  ExternalLink,
  Languages,
  LogIn,
  LogOut,
  MessageCircle,
  Search,
  Settings,
  Sparkles,
  TrendingUp,
  User,
  Wallet,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { LANGUAGES } from "@/i18n";
import { MainNav } from "./MainNav";
import { DISCORD_URL, DOCS_URL, UserMenu } from "./UserMenu";
import { NotificationBell } from "./NotificationBell";
import { BitCasterLogo } from "./BitCasterLogo";
import { EnvironmentLink } from "./EnvironmentLink";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { DefaultProfileIcon } from "@/components/shared/DefaultProfileIcon";

/** One row of the phone menu. */
const MENU_ITEM =
  "flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800";

export interface AppShellProps {
  children: React.ReactNode;
  navigationItems: Array<{ label: string; href: string; isActive?: boolean }>;
  /** The page is the portfolio. The phone bar marks it. */
  onPortfolio?: boolean;
  user?: {
    name: string;
    avatarUrl?: string;
    avatarLoading?: boolean;
    pubkey?: string | null;
    balance?: number | null;
  };
  /** A Nostr signer is connected. The account item offers no log in. */
  isLoggedIn: boolean;
  /** This browser holds a seed or a signer. The menu offers log out, also without a signer. */
  hasAccount?: boolean;
  /** The log in item of an account that lost its signer. */
  loginLabel?: string;
  onNavigate?: (href: string) => void;
  onLogin?: () => void;
  /** Receives the control that opened the menu, so focus can return to it after a dialog. */
  onLogout?: (returnFocusTo: HTMLElement | null) => void;
  searchQuery?: string;
  onSearchChange?: (query: string) => void;
  onCreateClick?: () => void;
}

export function AppShell({
  children,
  navigationItems,
  onPortfolio = false,
  user,
  isLoggedIn,
  hasAccount = isLoggedIn,
  loginLabel,
  onNavigate,
  onLogin,
  onLogout,
  searchQuery = "",
  onSearchChange,
  onCreateClick,
}: AppShellProps) {
  const { t, i18n } = useTranslation();
  // BrowserRouter commits navigation in a transition, so the URL value of a
  // keystroke can commit after the user typed more characters. Keep one
  // shared draft. A URL value that this box wrote must not replace newer
  // typed text. Any other URL change, such as Clear all, replaces the draft.
  const [searchDraft, setSearchDraft] = useState(searchQuery);
  const lastUrlSearchQuery = useRef(searchQuery);
  const uncommittedSearchWrites = useRef<string[]>([]);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [mobileUserMenuOpen, setMobileUserMenuOpen] = useState(false);
  const mobileUserTabRef = useRef<HTMLButtonElement>(null);
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const own = user?.pubkey ? `/user/${nip19.npubEncode(user.pubkey)}` : undefined;
  const Profile = own ? Link : "div";
  const avatarUrl =
    !user?.avatarLoading && user?.avatarUrl !== failedAvatar ? user?.avatarUrl : undefined;

  useEffect(() => {
    if (lastUrlSearchQuery.current === searchQuery) return;
    lastUrlSearchQuery.current = searchQuery;
    const writes = uncommittedSearchWrites.current;
    const ownWrite = writes.indexOf(searchQuery);
    if (ownWrite >= 0) {
      // The router can skip intermediate values, so drop every older write too.
      writes.splice(0, ownWrite + 1);
      return;
    }
    writes.length = 0;
    setSearchDraft(searchQuery);
  }, [searchQuery]);

  const handleSearchChange = (query: string) => {
    setSearchDraft(query);
    uncommittedSearchWrites.current.push(query);
    onSearchChange?.(query);
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 relative [--shell-header-height:calc(3.5rem+1px)] md:[--shell-header-height:calc(4rem+1px)]">
      {/* Top Navigation - Desktop/Tablet */}
      <header className="sticky top-0 z-50 bg-white/80 dark:bg-slate-900/80 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 hidden md:block">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16 gap-4">
            {/* Logo */}
            <button onClick={() => onNavigate?.("/")} className="flex-shrink-0">
              <h1 className="flex items-center text-slate-900 dark:text-white">
                <BitCasterLogo className="h-9 w-auto" />
              </h1>
            </button>

            {/* Main Navigation with Search */}
            <MainNav
              items={navigationItems}
              onNavigate={onNavigate}
              searchQuery={searchDraft}
              onSearchChange={handleSearchChange}
            />

            {/* Notification Bell */}
            <NotificationBell onNavigate={onNavigate} />

            {/* User Menu */}
            {user && (
              <UserMenu
                user={user}
                isLoggedIn={isLoggedIn}
                hasAccount={hasAccount}
                loginLabel={loginLabel}
                onLogin={onLogin}
                onLogout={onLogout}
                onNavigate={onNavigate}
                onCreateClick={onCreateClick}
              />
            )}
          </div>
        </div>
      </header>

      {/* Mobile Top Header - Logo Only */}
      <header className="sticky top-0 z-50 bg-white/80 dark:bg-slate-900/80 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 md:hidden">
        <div className="px-4 h-14 flex items-center justify-center">
          <button onClick={() => onNavigate?.("/")} className="flex-shrink-0">
            <h1 className="flex items-center text-slate-900 dark:text-white">
              <BitCasterLogo className="h-8 w-auto" />
            </h1>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main
        tabIndex={-1}
        className="relative focus:outline-none pb-[calc(5rem+env(safe-area-inset-bottom))] md:pb-0"
      >
        {children}
      </main>

      {/* Mobile Bottom Navigation Bar */}
      <nav className="fixed bottom-0 left-0 right-0 z-50 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-800 pb-[env(safe-area-inset-bottom)] md:hidden">
        <div className="grid grid-cols-5 h-16">
          {/* Markets */}
          <button
            onClick={() => onNavigate?.("/markets")}
            className={`flex flex-col items-center justify-start gap-1 pt-1.5 transition-colors ${
              navigationItems.some((item) => item.isActive)
                ? "text-blue-400"
                : "text-slate-500 dark:text-slate-400"
            }`}
          >
            <TrendingUp className="w-5 h-5" />
            <span className="text-xs font-medium">{t("nav.markets")}</span>
          </button>

          {/* Search */}
          <button
            onClick={() => setMobileSearchOpen(!mobileSearchOpen)}
            className="flex flex-col items-center justify-start gap-1 pt-1.5 text-slate-500 dark:text-slate-400 transition-colors"
          >
            <Search className="w-5 h-5" />
            <span className="text-xs font-medium">{t("nav.search")}</span>
          </button>

          {/* Notifications */}
          <NotificationBell onNavigate={onNavigate} variant="mobile" />

          {/* Portfolio */}
          <button
            onClick={() => onNavigate?.("/portfolio")}
            className={`flex flex-col items-center justify-start gap-1 pt-1.5 transition-colors ${
              onPortfolio ? "text-blue-400" : "text-slate-500 dark:text-slate-400"
            }`}
          >
            <Wallet className="w-5 h-5" />
            <span className="whitespace-nowrap text-xs font-medium">{t("nav.portfolio")}</span>
          </button>

          {/* User → Open mobile menu */}
          <button
            ref={mobileUserTabRef}
            onClick={() => setMobileUserMenuOpen(true)}
            className="flex flex-col items-center justify-start gap-1 pt-1.5 text-slate-500 dark:text-slate-400 transition-colors"
          >
            {avatarUrl ? (
              <img
                src={avatarUrl}
                alt={user?.name || t("nav.user")}
                className="w-5 h-5 rounded-full"
                onError={() => setFailedAvatar(avatarUrl)}
              />
            ) : user?.pubkey ? (
              <DefaultProfileIcon
                loading={user.avatarLoading}
                pubkey={user.pubkey}
                alt={user.name || t("nav.user")}
                className="w-5 h-5 rounded-full"
              />
            ) : (
              <User className="w-5 h-5" />
            )}
            <span className="text-xs font-medium">{t("nav.user")}</span>
          </button>
        </div>
      </nav>

      {/* Mobile Search Overlay */}
      {mobileSearchOpen && (
        <div className="fixed inset-0 z-[60] bg-white dark:bg-slate-900 md:hidden">
          <div className="p-4">
            <div className="flex items-center gap-2 mb-4">
              <button
                onClick={() => setMobileSearchOpen(false)}
                className="text-slate-500 dark:text-slate-400"
              >
                {t("common.cancel")}
              </button>
            </div>
            <div className="relative">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-slate-400" />
              <input
                type="text"
                placeholder={t("nav.searchMarkets")}
                autoFocus
                value={searchDraft}
                onChange={(e) => handleSearchChange(e.target.value)}
                className="w-full pl-10 pr-4 py-3 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-base text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          </div>
        </div>
      )}

      {/* Mobile User Menu Overlay */}
      {mobileUserMenuOpen && user && (
        <div className="fixed inset-0 z-[60] bg-black/50 md:hidden">
          <div className="absolute inset-0" onClick={() => setMobileUserMenuOpen(false)} />
          <div className="absolute bottom-0 left-0 right-0 bg-white dark:bg-slate-900 rounded-t-xl p-6 space-y-4 max-h-dvh overflow-y-auto">
            {/* User Info */}
            <Profile
              to={own!}
              onClick={() => setMobileUserMenuOpen(false)}
              aria-label={own ? t("nav.myPage") : undefined}
              className="flex items-center gap-3 pb-4 border-b border-slate-200 dark:border-slate-700"
            >
              <div className="w-12 h-12 shrink-0 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center">
                {avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt={user.name}
                    className="w-12 h-12 rounded-full"
                    onError={() => setFailedAvatar(avatarUrl)}
                  />
                ) : user.pubkey ? (
                  <DefaultProfileIcon
                    loading={user.avatarLoading}
                    pubkey={user.pubkey}
                    alt={user.name}
                    className="w-12 h-12 rounded-full"
                  />
                ) : (
                  <User className="w-6 h-6 text-slate-400" />
                )}
              </div>
              <div className="min-w-0">
                <div
                  data-testid="mobile-user-menu-name"
                  className="truncate font-medium text-slate-900 dark:text-slate-100"
                >
                  {user.name}
                </div>
                <div className="text-sm text-amber-400 font-mono">
                  {/* Null: the wallet recovery has not settled the balance. */}
                  {isLoggedIn && user.balance === undefined ? (
                    t("nav.noWallet")
                  ) : user.balance === null ? (
                    "—"
                  ) : (
                    <InlineAmount amountSubunits={user.balance ?? 0} baseAsset="sat" />
                  )}
                </div>
              </div>
              {own && <span className="ml-auto shrink-0">{t("nav.myPage")}</span>}
            </Profile>

            {/* Menu Items */}
            <button
              className={MENU_ITEM}
              onClick={() => {
                setMobileUserMenuOpen(false);
                onCreateClick?.();
              }}
            >
              <Sparkles className="h-5 w-5" aria-hidden="true" />
              {t("nav.creator")}
            </button>
            <button
              onClick={() => {
                setMobileUserMenuOpen(false);
                onNavigate?.("/portfolio");
              }}
              className={MENU_ITEM}
            >
              <Wallet className="h-5 w-5" aria-hidden="true" />
              {t("nav.portfolio")}
            </button>
            <button
              onClick={() => {
                setMobileUserMenuOpen(false);
                onNavigate?.("/settings");
              }}
              className={MENU_ITEM}
            >
              <Settings className="h-5 w-5" aria-hidden="true" />
              {t("nav.settings")}
            </button>

            <EnvironmentLink
              iconClassName="h-5 w-5"
              onClick={() => setMobileUserMenuOpen(false)}
              className={MENU_ITEM}
            />

            {/* Language selector */}
            <div className="py-2 border-t border-slate-200 dark:border-slate-700">
              <div className="flex items-center gap-3 px-3 pb-2 text-slate-700 dark:text-slate-300">
                <Languages className="h-5 w-5" aria-hidden="true" />
                {t("nav.language")}
              </div>
              <div className="flex gap-2 px-3">
                {LANGUAGES.map((lang) => (
                  <button
                    key={lang.code}
                    onClick={() => i18n.changeLanguage(lang.code)}
                    className={`flex items-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors ${
                      i18n.language === lang.code
                        ? "bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 font-medium"
                        : "text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                    }`}
                  >
                    <span>{lang.flag}</span>
                    <span>{lang.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setMobileUserMenuOpen(false)}
              className={MENU_ITEM}
            >
              <BookOpen className="h-5 w-5" aria-hidden="true" />
              <span>{t("nav.docs")}</span>
              <ExternalLink className="w-4 h-4 ml-auto" aria-hidden="true" />
            </a>

            <a
              href={DISCORD_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setMobileUserMenuOpen(false)}
              className={MENU_ITEM}
            >
              <MessageCircle className="h-5 w-5" aria-hidden="true" />
              <span>Discord</span>
              <ExternalLink className="w-4 h-4 ml-auto" aria-hidden="true" />
            </a>

            {!isLoggedIn && (
              <button
                onClick={() => {
                  setMobileUserMenuOpen(false);
                  onLogin?.();
                }}
                className={MENU_ITEM}
              >
                <LogIn className="h-5 w-5" aria-hidden="true" />
                {loginLabel ?? t("nav.login")}
              </button>
            )}
            {(isLoggedIn || hasAccount) && (
              <button
                onClick={() => {
                  setMobileUserMenuOpen(false);
                  onLogout?.(mobileUserTabRef.current);
                }}
                className={MENU_ITEM}
              >
                <LogOut className="h-5 w-5" aria-hidden="true" />
                {t("nav.logout")}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
