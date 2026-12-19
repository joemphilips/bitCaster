import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import type { PushRegistrationRequest } from "@bitcaster/client-sdk/accountData";

/**
 * The Web Push registration of this browser (ADR-059 decisions 3, 4 and 9). The browser has one
 * push subscription for the app. A local record names the account that turned notices on in this
 * browser, its engine registration, and a digest of the registered subscription. The record never
 * holds the endpoint or its keys. Without a record of the account, nothing subscribes: an earlier
 * notice permission is not consent to Web Push (decision 5). No log or error holds the endpoint,
 * `p256dh` or `auth`.
 */

type PushEngine = Pick<
  BitcasterEngineClient,
  "getVapidPublicKey" | "registerPush" | "endPushRegistration"
>;

/** A signer and the engine client that signs with it. Only the signer key acts on its record. */
export interface PushAccount {
  readonly signer: { readonly pubkey: string };
  readonly engine: PushEngine;
}

export type PushSyncResult =
  /** The account did not turn notices on in this browser, or the permission is not granted. */
  | "off"
  /** The browser has no push manager, or the engine sends no push. */
  | "unavailable"
  | "current"
  | "registered";

/** The localStorage key of the record. Another tab sees each change of it as a `storage` event. */
export const PUSH_RECORD_KEY = "bitcaster:push-registration";
/** Logout waits at most this long for the engine (ADR-059 decision 4). */
export const PUSH_REVOKE_TIMEOUT_MS = 5_000;

interface PushRecord {
  readonly subject: string;
  /** Null before the first registration. */
  readonly registrationId: string | null;
  /** The digest of the subscription that `registrationId` registers. */
  readonly subscription: string | null;
}

function readRecord(): PushRecord | null {
  try {
    const record = JSON.parse(localStorage.getItem(PUSH_RECORD_KEY) ?? "null") as PushRecord | null;
    return typeof record?.subject === "string" ? record : null;
  } catch {
    return null;
  }
}

const consents = (subject: string) => readRecord()?.subject === subject;

/** Whether the account turned notices on in this browser. The permission can still be missing. */
export const pushNotificationsOn = consents;

/** The key of the signer, or null when an extension signer is not ready. */
function subjectOf(account: PushAccount): string | null {
  try {
    return account.signer.pubkey;
  } catch {
    return null;
  }
}

/** The checks that run in this tab. Logout waits for them. */
const runningChecks = new Set<Promise<unknown>>();

const permitted = () => globalThis.Notification?.permission === "granted";

async function browserPushManager(): Promise<PushManager | null> {
  return (await navigator.serviceWorker?.getRegistration())?.pushManager ?? null;
}

/** Unpadded base64url, the form of the VAPID key and the registration values. */
function base64Url(bytes: ArrayBuffer | null): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes ?? new ArrayBuffer(0)))
    binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlBytes(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

/** A bound of `PUSH_REVOKE_TIMEOUT_MS` from now. At the bound, `signal` aborts. */
function revokeDeadline() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, PUSH_REVOKE_TIMEOUT_MS);
  });
  return {
    signal: controller.signal,
    /** Settle when `work` settles or at the bound. A failure of `work` is ignored. */
    wait: (work: Promise<unknown>) => Promise.race([work.catch(() => undefined), expired]),
    end: () => {
      clearTimeout(timer);
      controller.abort();
    },
  };
}

/** End one registration within the bound. A failure is ignored. */
async function endRegistration(engine: PushEngine, registrationId: string): Promise<void> {
  const deadline = revokeDeadline();
  await deadline.wait(engine.endPushRegistration(registrationId, deadline.signal));
  deadline.end();
}

/**
 * At start and when the tab shows again (ADR-059 decision 9): keep one subscription with the
 * engine key, registered to the signer key. A subscription with another key is replaced, and the
 * new registration names the old one, which ends it. A failed step keeps the record, so the next
 * call repeats the sequence. A failure rejects.
 */
export function syncPushRegistration(account: PushAccount): Promise<PushSyncResult> {
  const check = checkRegistration(account);
  runningChecks.add(check);
  const done = () => runningChecks.delete(check);
  check.then(done, done);
  return check;
}

async function checkRegistration(account: PushAccount): Promise<PushSyncResult> {
  const { engine } = account;
  const subject = subjectOf(account);
  if (subject === null || !consents(subject) || !permitted()) return "off";
  const manager = await browserPushManager();
  const key = manager && (await engine.getVapidPublicKey());
  if (!manager || !key) return "unavailable";
  let subscription = await manager.getSubscription();
  if (subscription && base64Url(subscription.options.applicationServerKey) !== key) {
    await subscription.unsubscribe();
    subscription = null;
  }
  // A logout or a removal in another tab can end the consent during each wait.
  if (!consents(subject)) return "off";
  subscription ??= await manager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: base64UrlBytes(key),
  });
  const request: PushRegistrationRequest = {
    endpoint: subscription.endpoint,
    p256dh: base64Url(subscription.getKey("p256dh")),
    auth: base64Url(subscription.getKey("auth")),
  };
  const digest = bytesToHex(sha256(utf8ToBytes(JSON.stringify(request))));
  const record = readRecord();
  if (record?.subject !== subject) return "off";
  if (record.subscription === digest) return "current";
  const { registrationId } = await engine.registerPush(
    record.registrationId ? { ...request, replacesRegistrationId: record.registrationId } : request,
  );
  if (!consents(subject)) {
    await endRegistration(engine, registrationId);
    return "off";
  }
  localStorage.setItem(
    PUSH_RECORD_KEY,
    JSON.stringify({ subject, registrationId, subscription: digest }),
  );
  return "registered";
}

/** The user turns notices on in this browser after the permission ask. */
export async function enablePushNotifications(account: PushAccount): Promise<PushSyncResult> {
  const subject = subjectOf(account);
  if (subject === null || !permitted()) return "off";
  if (!consents(subject)) {
    const record: PushRecord = { subject, registrationId: null, subscription: null };
    localStorage.setItem(PUSH_RECORD_KEY, JSON.stringify(record));
  }
  return syncPushRegistration(account);
}

/**
 * Logout (ADR-059 decision 4): end the registration of the record with the
 * signer, which is still active, then unsubscribe the browser. Only a signer with the record key
 * ends it. A failed final guard preserves consent. When the engine cannot be reached, the registration stays until the
 * push service answers 404 or 410 for the unsubscribed endpoint; then the engine ends it
 * (decision 3).
 */
export async function revokePushRegistration(
  account: PushAccount | null,
  beforeEnd?: () => Promise<void>,
): Promise<void> {
  const deadline = revokeDeadline();
  // A running check can register this browser after the record is read. It ends within the bound.
  await deadline.wait(Promise.allSettled(runningChecks));
  try {
    await beforeEnd?.();
  } catch (error) {
    deadline.end();
    throw error;
  }
  const record = readRecord();
  // Other tabs check the record before each step, so they stop with it.
  localStorage.removeItem(PUSH_RECORD_KEY);
  if (record?.registrationId && account && record.subject === subjectOf(account))
    await deadline.wait(account.engine.endPushRegistration(record.registrationId, deadline.signal));
  // A different tab can submit an order even while the engine answers the end request.
  // Keep the subscription on refusal. A fresh registration replaces the ended one.
  try {
    if (record?.registrationId && beforeEnd) await beforeEnd();
  } catch (error) {
    if (account && record?.subject === subjectOf(account) && !readRecord())
      await deadline.wait(enablePushNotifications(account));
    throw error;
  } finally {
    deadline.end();
  }
  try {
    await (await (await browserPushManager())?.getSubscription())?.unsubscribe();
  } catch {
    // The browser keeps the subscription. An ended registration sends nothing to it.
  }
}
