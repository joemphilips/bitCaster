import { Link } from "react-router";
import { nip19 } from "nostr-tools";
import { useRef, useState } from "react";
import {
  User,
  LogIn,
  LogOut,
  ChevronDown,
  Wallet,
  Sparkles,
  Settings,
  BookOpen,
  ExternalLink,
  Languages,
  Check,
  MessageCircle,
} from "lucide-react";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { useTranslation } from "react-i18next";
import { LANGUAGES } from "@/i18n";
import { EnvironmentLink } from "./EnvironmentLink";
import { DefaultProfileIcon } from "@/components/shared/DefaultProfileIcon";

/** Both account menus link here. */
export const DOCS_URL = "https://bitcasterdoc.com/";
export const DISCORD_URL = "https://discord.gg/sUWbTtqfXd";

interface UserMenuProps {
  user: {
    name: string;
    avatarUrl?: string;
    avatarLoading?: boolean;
    pubkey?: string | null;
    balance?: number | null;
  };
  /** A Nostr signer is connected. */
  isLoggedIn: boolean;
  /** This browser holds a seed or a signer. */
  hasAccount?: boolean;
  loginLabel?: string;
  onLogin?: () => void;
  /** Receives the menu button, so focus can return to it after a dialog. */
  onLogout?: (returnFocusTo: HTMLElement | null) => void;
  onNavigate?: (href: string) => void;
  onCreateClick?: () => void;
}

export function UserMenu({
  user,
  isLoggedIn,
  hasAccount = isLoggedIn,
  loginLabel,
  onLogin,
  onLogout,
  onNavigate,
  onCreateClick,
}: UserMenuProps) {
  const { t, i18n } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [langOpen, setLangOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const own = user.pubkey ? `/user/${nip19.npubEncode(user.pubkey)}` : undefined;
  const avatarUrl =
    !user?.avatarLoading && user.avatarUrl !== failedAvatar ? user.avatarUrl : undefined;

  const Avatar = own ? Link : "span";

  return (
    <div className="relative flex items-center">
      <div className="w-8 h-8 shrink-0 rounded-full bg-slate-200 dark:bg-slate-700 flex items-center justify-center">
        <Avatar to={own!} onClick={() => setIsOpen(false)}>
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt={user.name}
              className="w-8 h-8 rounded-full"
              onError={() => setFailedAvatar(avatarUrl)}
            />
          ) : user.pubkey ? (
            <DefaultProfileIcon
              loading={user.avatarLoading}
              pubkey={user.pubkey}
              alt={user.name}
              className="w-8 h-8 rounded-full"
            />
          ) : (
            <User className="w-5 h-5 text-slate-400" />
          )}
        </Avatar>
      </div>
      <button
        ref={triggerRef}
        onClick={() => setIsOpen(!isOpen)}
        className={`flex min-w-0 items-center space-x-3 px-3 py-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors ${own ? "" : "after:absolute after:inset-0"}`}
      >
        {/* User Info */}
        <div className="min-w-0 text-left">
          {/* A long name must not squeeze the navigation and the search box. */}
          <div
            data-testid="user-menu-name"
            className="max-w-[10rem] truncate text-sm font-medium text-slate-900 dark:text-slate-100"
          >
            {user.name}
          </div>
          <div className="text-xs text-amber-400 font-mono">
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

        <ChevronDown className="w-4 h-4 shrink-0 text-slate-500" />
      </button>

      {/* Dropdown Menu */}
      {isOpen && (
        <>
          <div
            className="fixed inset-0 z-10"
            onClick={() => {
              setIsOpen(false);
              setLangOpen(false);
            }}
          />
          <div className="absolute top-full right-0 mt-2 w-48 bg-white dark:bg-slate-800 rounded-lg shadow-lg border border-slate-200 dark:border-slate-700 z-20 overflow-hidden">
            {own && (
              <Link
                to={own}
                onClick={() => setIsOpen(false)}
                className="flex items-center gap-2 px-4 py-3 text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700"
              >
                <User className="w-4 h-4" />
                {t("nav.myPage")}
              </Link>
            )}
            {onCreateClick && (
              <button
                onClick={() => {
                  setIsOpen(false);
                  onCreateClick();
                }}
                className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
              >
                <Sparkles className="w-4 h-4" />
                <span>{t("nav.creator")}</span>
              </button>
            )}
            <div className="border-t border-slate-200 dark:border-slate-700" />
            <button
              onClick={() => {
                setIsOpen(false);
                onNavigate?.("/portfolio");
              }}
              className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
            >
              <Wallet className="w-4 h-4" />
              <span>{t("nav.portfolio")}</span>
            </button>
            <div className="border-t border-slate-200 dark:border-slate-700" />
            <button
              onClick={() => {
                setIsOpen(false);
                onNavigate?.("/settings");
              }}
              className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
            >
              <Settings className="w-4 h-4" />
              <span>{t("nav.settings")}</span>
            </button>
            <div className="border-t border-slate-200 dark:border-slate-700" />
            <EnvironmentLink
              onClick={() => setIsOpen(false)}
              className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center gap-2"
            />
            {/* Language selector — inline within dropdown */}
            <div>
              <button
                onClick={() => setLangOpen(!langOpen)}
                className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
              >
                <Languages className="w-4 h-4" />
                <span>{t("nav.language")}</span>
                <ChevronDown
                  className={`w-4 h-4 ml-auto transition-transform ${langOpen ? "rotate-180" : ""}`}
                />
              </button>
              {langOpen && (
                <div className="border-t border-slate-100 dark:border-slate-700 bg-slate-50 dark:bg-slate-800">
                  {LANGUAGES.map((lang) => (
                    <button
                      key={lang.code}
                      onClick={() => {
                        i18n.changeLanguage(lang.code);
                        setLangOpen(false);
                        setIsOpen(false);
                      }}
                      className="w-full px-6 py-2.5 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
                    >
                      <span>{lang.flag}</span>
                      <span>{lang.label}</span>
                      {i18n.language === lang.code && (
                        <Check className="w-4 h-4 ml-auto text-blue-500" />
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="border-t border-slate-200 dark:border-slate-700" />
            <a
              href={DOCS_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setIsOpen(false)}
              className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
            >
              <BookOpen className="w-4 h-4" />
              <span>{t("nav.docs")}</span>
              <ExternalLink className="w-3 h-3 ml-auto text-slate-500" />
            </a>
            <a
              href={DISCORD_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setIsOpen(false)}
              className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
            >
              <MessageCircle className="w-4 h-4" />
              <span>Discord</span>
              <ExternalLink className="w-3 h-3 ml-auto text-slate-500" />
            </a>
            <div className="border-t border-slate-200 dark:border-slate-700" />
            {!isLoggedIn && (
              <button
                onClick={() => {
                  setIsOpen(false);
                  onLogin?.();
                }}
                className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
              >
                <LogIn className="w-4 h-4" />
                <span>{loginLabel ?? t("nav.login")}</span>
              </button>
            )}
            {(isLoggedIn || hasAccount) && (
              <button
                onClick={() => {
                  setIsOpen(false);
                  onLogout?.(triggerRef.current);
                }}
                className="w-full px-4 py-3 text-left text-sm text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 flex items-center space-x-2"
              >
                <LogOut className="w-4 h-4" />
                <span>{t("nav.logout")}</span>
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
