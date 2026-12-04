import { create } from "zustand";

interface LoginDialogState {
  isOpen: boolean;
  openLogin: () => void;
  closeLogin: () => void;
}

/** The app shell shows one login dialog. Any page can open it. Not persisted. */
export const useLoginDialogStore = create<LoginDialogState>()((set) => ({
  isOpen: false,
  openLogin: () => set({ isOpen: true }),
  closeLogin: () => set({ isOpen: false }),
}));
