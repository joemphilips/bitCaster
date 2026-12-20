import { create } from "zustand";
import type { NDKSigner } from "@nostr-dev-kit/ndk";
import { ContactListError, syncContactList } from "@bitcaster/client-sdk/nostrContactList";
import { contactTransport } from "@/lib/browserNostrProfile";
import { getEventHash, type EventTemplate } from "nostr-tools/pure";
import { effectiveRelayUrls } from "@/lib/relayDefaults";
import { useSettingsStore } from "./settings";
import i18n from "@/i18n";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { accountReady, useLoginDialogStore } from "./loginDialog";
import { offerPushAsk } from "./pushAsk";
import { useToastStore } from "./toast";

interface FollowState {
  /** The logged-in account of `pubkeys`, or null. */
  subject: string | null;
  /** The account subjects that the account follows, newest first (ADR-059 decision 2). */
  pubkeys: string[];
  read: "idle" | "loading" | "ready" | "failed";
  /** Reads the list of the account again. Null clears the list. */
  load: (subject: string | null, login?: boolean) => Promise<void>;
  /** Follows or unfollows one account subject. Without login, it opens the login dialog. */
  toggle: (pubkey: string) => Promise<void>;
}

// The bookmark store uses the same rule. One queue sends the requests of this tab in click order. A click shows
// at once. A read that the queue sends before a later click applies that click to its result.
let queue: Promise<void> = Promise.resolve();
const clicks: Array<{ pubkey: string; following: boolean }> = [];

function enqueue(step: () => Promise<void>): Promise<void> {
  const run = queue.then(step);
  queue = run.catch(() => undefined);
  return run;
}

function withFollow(pubkeys: readonly string[], pubkey: string, following: boolean) {
  const others = pubkeys.filter((key) => key !== pubkey);
  return following ? [pubkey, ...others] : others;
}

const engine = (signer: NDKSigner | undefined) => createAuthenticatedBrowserEngineClient(signer);

const relays = () => effectiveRelayUrls(useSettingsStore.getState().relays);

let session = new AbortController();

function showImportError(code: string) {
  const keys: Record<string, string> = {
    "account-list-full": "listFull",
    "account-contact-list-future": "clock",
    "contact-list-transport": "syncPending",
  };
  const key = keys[code] ?? "importFailed";
  useToastStore.getState().addToast({ type: "warning", message: i18n.t(`userProfile.${key}`) });
}

export const useFollowStore = create<FollowState>()((set, get) => ({
  subject: null,
  pubkeys: [],
  read: "idle",
  load: (subject, login) => {
    if (subject !== get().subject) {
      session.abort();
      session = new AbortController();
      clicks.length = 0;
      set({ subject, pubkeys: [], read: subject === null ? "idle" : "loading" });
    }
    if (subject === null) return Promise.resolve();
    const { signal } = session;
    const signer = getNdk().signer;
    const firstClick = clicks.length;
    return enqueue(async () => {
      try {
        const client = engine(signer);
        const io = contactTransport(signal);
        const synced =
          login && signer
            ? await syncContactList(client, subject, relays(), io).catch(() => undefined)
            : undefined;
        if (signal.aborted) return;
        if (synced?.code) showImportError(synced.code);
        const listed = (synced?.copy ?? (await client.listAccountFollows(signal))).pubkeys;
        if (signal.aborted) return;
        const pubkeys = clicks
          .slice(firstClick)
          .reduce((list, click) => withFollow(list, click.pubkey, click.following), listed);
        set({ pubkeys, read: "ready" });
      } catch {
        if (!signal.aborted) set({ read: "failed" });
      }
    });
  },
  toggle: (pubkey) => {
    const { subject, pubkeys } = get();
    const { signal } = session;
    const signer = getNdk().signer;
    if (subject === null || !signer || !accountReady()) {
      useLoginDialogStore.getState().openLogin();
      return Promise.resolve();
    }
    if (!navigator.locks) {
      useToastStore.getState().addToast({
        type: "error",
        message: i18n.t("userProfile.locksUnavailable"),
      });
      return Promise.resolve();
    }
    const click = { pubkey, following: !pubkeys.includes(pubkey) };
    clicks.push(click);
    set({ pubkeys: withFollow(pubkeys, pubkey, click.following) });
    let reconcile: Promise<void> | undefined;
    return enqueue(async () => {
      try {
        const edit = {
          key: pubkey,
          following: click.following,
          async sign(template: EventTemplate) {
            if (getNdk().signer !== signer || get().subject !== subject) throw new Error();
            const unsigned = { ...template, pubkey: subject };
            const sig = await signer.sign(unsigned);
            if (getNdk().signer !== signer) throw new Error();
            return { ...unsigned, id: getEventHash(unsigned), sig };
          },
        };
        const { copy, code } = await navigator.locks.request(
          `bitcaster:contacts:${subject}`,
          { signal },
          () => syncContactList(engine(signer), subject, relays(), contactTransport(signal), edit),
        );
        if (signal.aborted) return;
        if (code) showImportError(code);
        else if (clicks.at(-1) === click) set({ pubkeys: copy.pubkeys });
        if (click.following && get().subject === subject) offerPushAsk(subject, "follow");
      } catch (error) {
        if (signal.aborted) return;
        // A later click of the same subject keeps its state. The read after the queue shows the engine result.
        const later = clicks.slice(clicks.indexOf(click) + 1).some((c) => c.pubkey === pubkey);
        if (!later) {
          clicks.push({ pubkey, following: !click.following });
          set({ pubkeys: withFollow(get().pubkeys, pubkey, !click.following) });
        }
        reconcile = get().load(subject);
        useToastStore.getState().addToast({
          type: "error",
          message: i18n.t(
            error instanceof ContactListError
              ? `userProfile.${error.code}`
              : "userProfile.followFailed",
          ),
        });
      }
    }).then(() => reconcile);
  },
}));
