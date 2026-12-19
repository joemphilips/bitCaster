import { create } from "zustand";
import type { NDKSigner } from "@nostr-dev-kit/ndk";
import { BitcasterEngineClient, EngineClientError } from "@bitcaster/client-sdk/engineClient";
import i18n from "@/i18n";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { useLoginDialogStore } from "./loginDialog";
import { offerPushAsk } from "./pushAsk";
import { useToastStore } from "./toast";

interface FollowState {
  /** The logged-in account of `pubkeys`, or null. */
  subject: string | null;
  /** The account subjects that the account follows, newest first (ADR-059 decision 2). */
  pubkeys: string[];
  read: "idle" | "loading" | "ready" | "failed";
  /** Reads the list of the account again. Null clears the list. */
  load: (subject: string | null) => Promise<void>;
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

/** Public. The number of bitCaster accounts that follow the subject. */
export function readFollowerCount(pubkey: string, signal?: AbortSignal): Promise<number> {
  return new BitcasterEngineClient({ baseUrl: window.location.origin }).getAccountFollowerCount(
    pubkey,
    signal,
  );
}

/** Memory only: the engine is the authority, and each login reads the list again. */
export const useFollowStore = create<FollowState>()((set, get) => ({
  subject: null,
  pubkeys: [],
  read: "idle",
  load: (subject) => {
    if (subject !== get().subject) {
      clicks.length = 0;
      set({ subject, pubkeys: [], read: subject === null ? "idle" : "loading" });
    }
    if (subject === null) return Promise.resolve();
    const signer = getNdk().signer;
    const firstClick = clicks.length;
    return enqueue(async () => {
      try {
        const listed = await engine(signer).listAccountFollows();
        if (get().subject !== subject) return;
        const pubkeys = clicks
          .slice(firstClick)
          .reduce((list, click) => withFollow(list, click.pubkey, click.following), listed);
        set({ pubkeys, read: "ready" });
      } catch {
        if (get().subject === subject) set({ read: "failed" });
      }
    });
  },
  toggle: (pubkey) => {
    const { subject, pubkeys } = get();
    const signer = getNdk().signer;
    if (subject === null || !signer) {
      useLoginDialogStore.getState().openLogin();
      return Promise.resolve();
    }
    const click = { pubkey, following: !pubkeys.includes(pubkey) };
    clicks.push(click);
    set({ pubkeys: withFollow(pubkeys, pubkey, click.following) });
    let reconcile: Promise<void> | undefined;
    return enqueue(async () => {
      try {
        await engine(signer).changeAccountFollow(pubkey, click.following);
        if (click.following && get().subject === subject) offerPushAsk(subject, "follow");
      } catch (error) {
        if (get().subject !== subject) return;
        // A later click of the same subject keeps its state. The read after the queue shows the engine result.
        const later = clicks.slice(clicks.indexOf(click) + 1).some((c) => c.pubkey === pubkey);
        if (!later) {
          clicks.push({ pubkey, following: !click.following });
          set({ pubkeys: withFollow(get().pubkeys, pubkey, !click.following) });
        }
        reconcile = get().load(subject);
        const full = error instanceof EngineClientError && error.code === "account-list-full";
        useToastStore.getState().addToast({
          type: "error",
          message: i18n.t(full ? "userProfile.followListFull" : "userProfile.followFailed"),
        });
      }
    }).then(() => reconcile);
  },
}));
