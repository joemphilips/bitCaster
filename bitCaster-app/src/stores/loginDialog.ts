import { create } from "zustand";

interface LoginDialogState {
  isOpen: boolean;
  /** The extension prompt can outlive the dialog. Settings can still cancel it. */
  pendingExtension: Promise<unknown> | null;
  openLogin: () => void;
  closeLogin: () => void;
}

/** The app shell shows one login dialog. Any page can open it. Not persisted. */
export const useLoginDialogStore = create<LoginDialogState>()((set) => ({
  isOpen: false,
  pendingExtension: null,
  openLogin: () => set({ isOpen: true }),
  closeLogin: () => set({ isOpen: false }),
}));
