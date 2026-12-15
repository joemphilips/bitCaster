import { create } from "zustand";
import { claimPushAsk } from "@/lib/pushPermission";

export type PushAskReason = "bookmark" | "follow";

interface PushAskState {
  /** The change that opened the ask, or null when it is closed. */
  reason: PushAskReason | null;
  close: () => void;
}

/** The app shell shows one ask. Not persisted: `claimPushAsk` keeps the once-per-account record. */
export const usePushAskStore = create<PushAskState>()((set) => ({
  reason: null,
  close: () => set({ reason: null }),
}));

/** Call after the engine accepts a new bookmark or follow of the account (ADR-059 decision 5). */
export function offerPushAsk(subject: string, reason: PushAskReason): void {
  if (usePushAskStore.getState().reason !== null || !claimPushAsk(subject)) return;
  usePushAskStore.setState({ reason });
}
