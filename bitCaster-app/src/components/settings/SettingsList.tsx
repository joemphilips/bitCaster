import type { ComponentType } from "react";
import {
  Bell,
  BookOpen,
  ChevronRight,
  ExternalLink,
  Languages,
  LogIn,
  LogOut,
  MessageCircle,
  Palette,
  ShieldCheck,
  Sparkles,
  User,
  Wallet,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { DISCORD_URL, DOCS_URL } from "@/components/shell/UserMenu";
import { EnvironmentLink } from "@/components/shell/EnvironmentLink";
import type { ThemeOption } from "@/types/settings";
import type { SettingsPageName } from "./settingsPages";

/** One row of a settings list: an icon, a name, and a mark at the end. */
export const SETTINGS_ROW =
  "press flex min-h-[60px] w-full items-center gap-4 py-3 text-left text-base font-medium text-slate-900 dark:text-white";
const ROW_ICON = "h-[22px] w-[22px] shrink-0 text-slate-500 dark:text-slate-400";
const ROW_END = "h-5 w-5 shrink-0 text-slate-400";

export const THEME_LABELS = {
  light: "settings.themeLight",
  dark: "settings.themeDark",
  system: "settings.themeSystem",
} as const satisfies Record<ThemeOption, string>;

/** The name of each language in that language. */
export const LANGUAGE_LABELS: Record<string, string> = {
  en: "settings.languageEnglish",
  ja: "settings.languageJapanese",
};

export const SOURCE_CODE_URL = "https://github.com/joemphilips/bitCaster";

type Icon = ComponentType<{ className?: string }>;

function PageRow({
  icon: RowIcon,
  label,
  value,
  onClick,
}: {
  icon: Icon;
  label: string;
  /** The current choice of the page. */
  value?: string;
  onClick: () => void;
}) {
  return (
    <li>
      <button type="button" onClick={onClick} className={SETTINGS_ROW}>
        <RowIcon className={ROW_ICON} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {value && (
          <span className="shrink-0 text-sm font-normal text-slate-500 dark:text-slate-400">
            {value}
          </span>
        )}
        <ChevronRight className={ROW_END} aria-hidden="true" />
      </button>
    </li>
  );
}

function ExternalRow({ icon: RowIcon, label, href }: { icon: Icon; label: string; href: string }) {
  return (
    <li>
      <a href={href} target="_blank" rel="noopener noreferrer" className={SETTINGS_ROW}>
        <RowIcon className={ROW_ICON} aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ExternalLink className={ROW_END} aria-hidden="true" />
      </a>
    </li>
  );
}

/**
 * The first page of the settings: one row for each page, then the other places of the
 * account. A phone has no account menu, so every destination of the desktop menu is here.
 */
export function SettingsList({
  theme,
  appVersion,
  loggedIn,
  hasAccount,
  reconnect,
  onOpen,
  onNavigate,
  onLogin,
  onLogout,
}: {
  theme: ThemeOption;
  appVersion: string;
  /** A Nostr signer is connected or connecting. */
  loggedIn: boolean;
  /** This browser holds a seed or a signer. */
  hasAccount: boolean;
  reconnect: boolean;
  onOpen?: (page: SettingsPageName) => void;
  onNavigate?: (href: string) => void;
  onLogin?: () => void;
  onLogout?: (returnFocusTo: HTMLElement | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const language = LANGUAGE_LABELS[i18n.resolvedLanguage ?? i18n.language];
  const pages: Array<[SettingsPageName, Icon, string, string?]> = [
    ["nostr", User, t("settings.account")],
    ["appearance", Palette, t("settings.appearance"), t(THEME_LABELS[theme])],
    ["language", Languages, t("settings.language"), language && t(language)],
    ["notifications", Bell, t("settings.notifications")],
    ["security", ShieldCheck, t("settings.security")],
    ["cashu", Wallet, t("settings.wallet")],
  ];
  return (
    <div className="mx-auto max-w-xl px-4 pb-8 md:py-6">
      <h1 className="text-3xl font-bold text-slate-900 dark:text-white">{t("settings.title")}</h1>
      <ul className="enter-list mt-4 divide-y divide-slate-200 dark:divide-white/10">
        {pages.map(([page, icon, label, value]) => (
          <PageRow
            key={page}
            icon={icon}
            label={label}
            value={value}
            onClick={() => onOpen?.(page)}
          />
        ))}
        <PageRow
          icon={Sparkles}
          label={t("nav.creator")}
          onClick={() => onNavigate?.("/creator")}
        />
        <ExternalRow icon={BookOpen} label={t("settings.help")} href={DOCS_URL} />
        <ExternalRow icon={MessageCircle} label="Discord" href={DISCORD_URL} />
        {/* The link renders nothing without a second environment, so the item stays empty. */}
        <li className="empty:hidden">
          <EnvironmentLink
            className={`${SETTINGS_ROW} [&>svg:last-child]:h-5 [&>svg:last-child]:w-5 [&>svg:last-child]:text-slate-400 [&>span]:flex-1`}
            iconClassName={ROW_ICON}
          />
        </li>
        {!loggedIn && (
          <li>
            <button type="button" onClick={onLogin} className={SETTINGS_ROW}>
              <LogIn className={ROW_ICON} aria-hidden="true" />
              {t(reconnect ? "login.reconnect" : "nav.login")}
            </button>
          </li>
        )}
        {(loggedIn || hasAccount) && (
          <li>
            <button
              type="button"
              onClick={(event) => onLogout?.(event.currentTarget)}
              className={`${SETTINGS_ROW} text-red-600 dark:text-red-400`}
            >
              <LogOut className="h-[22px] w-[22px] shrink-0" aria-hidden="true" />
              {t("nav.logout")}
            </button>
          </li>
        )}
      </ul>
      <p className="mt-6 flex items-center justify-between gap-4 text-sm text-slate-500 dark:text-slate-400">
        <span>
          {t("common.version")} {appVersion}
        </span>
        <a
          href={SOURCE_CODE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="hover:text-slate-900 dark:hover:text-white"
        >
          {t("settings.sourceCode")}
        </a>
      </p>
    </div>
  );
}
