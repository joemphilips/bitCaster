import type { SettingsCategory } from "@/types/settings";

/** A page of the settings. "general" names no page: it was a card of the former layout. */
export type SettingsPageName = Exclude<SettingsCategory, "general" | null>;

const PAGES: readonly string[] = [
  "nostr",
  "appearance",
  "language",
  "notifications",
  "security",
  "passkeys",
  "cashu",
] satisfies SettingsPageName[];

/** The page that the category of a link names. Null is the list. */
export function settingsPageOf(category: string | null): SettingsPageName | null {
  return category !== null && PAGES.includes(category) ? (category as SettingsPageName) : null;
}
