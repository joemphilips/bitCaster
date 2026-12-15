import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import LanguageDetector from "i18next-browser-languagedetector";
import en from "./locales/en.json";
import ja from "./locales/ja.json";
import { shareAppLanguage } from "../lib/serviceWorkerLanguage";

export const LANGUAGES = [
  { code: "en", label: "English", flag: "\u{1F1FA}\u{1F1F8}" },
  { code: "ja", label: "Japanese", flag: "\u{1F1EF}\u{1F1F5}" },
] as const;

export type LanguageCode = (typeof LANGUAGES)[number]["code"];

// Assistive technology and the browser select pronunciation, fonts and line
// breaking from the document language. The push service worker shows notices
// in the same language (ADR-059 decision 6).
function markDocumentLanguage() {
  const language = i18n.resolvedLanguage ?? i18n.language;
  void shareAppLanguage(language);
  if (typeof document === "undefined") return;
  document.documentElement.lang = language;
}

i18n.on("languageChanged", markDocumentLanguage);

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: {
      en: { translation: en },
      ja: { translation: ja },
    },
    fallbackLng: "en",
    supportedLngs: LANGUAGES.map((l) => l.code),
    detection: {
      order: ["localStorage", "navigator"],
      caches: ["localStorage"],
      lookupLocalStorage: "i18nextLng",
    },
    interpolation: {
      escapeValue: false,
    },
  });
markDocumentLanguage();

export default i18n;
