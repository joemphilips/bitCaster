import { create } from "zustand";
import type { NDKSigner } from "@nostr-dev-kit/ndk";
import { EngineClientError } from "@bitcaster/client-sdk/engineClient";
import i18n from "@/i18n";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { getNdk } from "@/lib/nostr";
import { accountReady, useLoginDialogStore } from "./loginDialog";
import { offerPushAsk } from "./pushAsk";
import { useToastStore } from "./toast";

interface BookmarkState {
  /** The logged-in account of `markets`, or null. */
  subject: string | null;
  /** The engine bookmarks of the account, newest first (ADR-059 decision 1). */
  markets: string[];
  read: "idle" | "loading" | "ready" | "failed";
  /** Reads the list of the account again. Null clears the list. */
  load: (subject: string | null) => Promise<void>;
  /** Adds or removes one bookmark of a condition. Without login, it opens the login dialog. */
  toggle: (conditionId: string) => Promise<void>;
}

// One queue sends the requests of this tab in click order. A click shows at once. A read that the queue sends
// before a later click applies that click to its result, so an old list never replaces a click.
let queue: Promise<void> = Promise.resolve();
const clicks: Array<{ conditionId: string; bookmarked: boolean }> = [];

function enqueue(step: () => Promise<void>): Promise<void> {
  const run = queue.then(step);
  queue = run.catch(() => undefined);
  return run;
}

function withBookmark(markets: readonly string[], conditionId: string, bookmarked: boolean) {
  const others = markets.filter((id) => id !== conditionId);
  return bookmarked ? [conditionId, ...others] : others;
}

const engine = (signer: NDKSigner | undefined) => createAuthenticatedBrowserEngineClient(signer);

/** Memory only: the engine is the authority, and each login reads the list again. */
export const useBookmarkStore = create<BookmarkState>()((set, get) => ({
  subject: null,
  markets: [],
  read: "idle",
  load: (subject) => {
    if (subject !== get().subject) {
      clicks.length = 0;
      set({ subject, markets: [], read: subject === null ? "idle" : "loading" });
    }
    if (subject === null) return Promise.resolve();
    const signer = getNdk().signer;
    const firstClick = clicks.length;
    return enqueue(async () => {
      try {
        const listed = await engine(signer).listAccountBookmarks();
        if (get().subject !== subject) return;
        const markets = clicks
          .slice(firstClick)
          .reduce((list, click) => withBookmark(list, click.conditionId, click.bookmarked), listed);
        const current = get().markets;
        const same =
          markets.length === current.length && markets.every((id, index) => id === current[index]);
        set({ markets: same ? current : markets, read: "ready" });
      } catch {
        if (get().subject === subject) set({ read: "failed" });
      }
    });
  },
  toggle: (conditionId) => {
    const { subject, markets } = get();
    const signer = getNdk().signer;
    if (subject === null || !signer || !accountReady()) {
      useLoginDialogStore.getState().openLogin();
      return Promise.resolve();
    }
    const click = { conditionId, bookmarked: !markets.includes(conditionId) };
    clicks.push(click);
    set({ markets: withBookmark(markets, conditionId, click.bookmarked) });
    let reconcile: Promise<void> | undefined;
    return enqueue(async () => {
      try {
        await engine(signer).changeAccountBookmark(conditionId, click.bookmarked);
        if (click.bookmarked && get().subject === subject) offerPushAsk(subject, "bookmark");
      } catch (error) {
        if (get().subject !== subject) return;
        // A later click of the same market keeps its state. The read after the queue shows the engine result.
        const later = clicks
          .slice(clicks.indexOf(click) + 1)
          .some((c) => c.conditionId === conditionId);
        if (!later) {
          clicks.push({ conditionId, bookmarked: !click.bookmarked });
          set({ markets: withBookmark(get().markets, conditionId, !click.bookmarked) });
        }
        reconcile = get().load(subject);
        const full = error instanceof EngineClientError && error.code === "account-list-full";
        useToastStore.getState().addToast({
          type: "error",
          message: i18n.t(full ? "market.bookmarkListFull" : "market.bookmarkFailed"),
        });
      }
    }).then(() => reconcile);
  },
}));
