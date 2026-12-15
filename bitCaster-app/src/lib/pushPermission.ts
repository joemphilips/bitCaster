import { pushNotificationsOn } from "./pushRegistration";

/**
 * The notice permission of this browser and the install guidance (ADR-059 decision 5). An earlier
 * permission, also from the removed local toggle, is not consent: only the account record of
 * `pushRegistration.ts` makes a browser `subscribed`.
 */
export type PushPermissionState = "unsupported" | "denied" | "default" | "granted" | "subscribed";

export function pushPermissionState(subject: string | null): PushPermissionState {
  if (
    typeof Notification === "undefined" ||
    !("serviceWorker" in navigator) ||
    !("PushManager" in globalThis)
  )
    return "unsupported";
  const { permission } = Notification;
  if (permission === "granted" && subject !== null && pushNotificationsOn(subject))
    return "subscribed";
  return permission;
}

/** iOS sends Web Push only to an installed app. On Android, the browser can offer the install. */
export type InstallGuidance = "ios" | "android" | null;

interface InstallPromptEvent extends Event {
  prompt(): Promise<unknown>;
}

let installPrompt: InstallPromptEvent | null = null;
let listening = false;
const installListeners = new Set<() => void>();
const notifyInstall = () => installListeners.forEach((listener) => listener());

/**
 * Call once at start, before the browser fires `beforeinstallprompt`. The app shows its own
 * install control, so it stops the browser install banner.
 */
export function listenForInstallPrompt(): void {
  if (listening) return;
  listening = true;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event as InstallPromptEvent;
    notifyInstall();
  });
  window.addEventListener("appinstalled", () => {
    installPrompt = null;
    notifyInstall();
  });
}

export function subscribeInstallGuidance(listener: () => void): () => void {
  installListeners.add(listener);
  return () => installListeners.delete(listener);
}

/** No guidance in an installed app (`display-mode: standalone`). */
export function installGuidance(): InstallGuidance {
  const standalone =
    globalThis.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if (standalone) return null;
  const agent = navigator.userAgent;
  // iPadOS shows a desktop user agent with touch points.
  if (
    /iPhone|iPad|iPod/.test(agent) ||
    (agent.includes("Macintosh") && navigator.maxTouchPoints > 1)
  )
    return "ios";
  return installPrompt !== null && agent.includes("Android") ? "android" : null;
}

/** The browser accepts one prompt for each event. */
export async function promptInstall(): Promise<void> {
  const event = installPrompt;
  installPrompt = null;
  notifyInstall();
  try {
    await event?.prompt();
  } catch {
    // The browser refused the prompt. The browser menu still installs.
  }
}

const ASKED_KEY = "bitcaster:push-asked";
/** Accounts in this browser that the app asked. The oldest leaves first. */
const ASKED_MAX = 20;

function askedSubjects(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(ASKED_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The ask in context, once for each account in this browser. A browser that cannot get notices,
 * except iOS outside the home screen, a block and an account that gets notices give no ask.
 */
export function claimPushAsk(subject: string): boolean {
  const state = pushPermissionState(subject);
  if (state === "denied" || state === "subscribed") return false;
  if (state === "unsupported" && installGuidance() !== "ios") return false;
  const asked = askedSubjects();
  if (asked.includes(subject)) return false;
  try {
    localStorage.setItem(ASKED_KEY, JSON.stringify([...asked, subject].slice(-ASKED_MAX)));
  } catch {
    // Without the record, the app would ask again at each change.
    return false;
  }
  return true;
}
