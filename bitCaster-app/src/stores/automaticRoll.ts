import { create } from "zustand";
import { persist } from "zustand/middleware";

interface AutomaticRollState {
  /** The wallet that moves its positions to the next market by itself. */
  scopeId: string | null;
  setScopeId: (scopeId: string | null) => void;
}

/** A store of its own: a write of another setting in an old tab must not turn this on again. */
export const useAutomaticRollStore = create<AutomaticRollState>()(
  persist((set) => ({ scopeId: null, setScopeId: (scopeId) => set({ scopeId }) }), {
    name: "bitcaster-automatic-roll",
  }),
);

// A change in another tab stops the move that runs in this one.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    const { name } = useAutomaticRollStore.persist.getOptions();
    if (event.key === null || event.key === name) void useAutomaticRollStore.persist.rehydrate();
  });
}
