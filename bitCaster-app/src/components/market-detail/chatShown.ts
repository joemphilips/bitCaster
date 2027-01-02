import { createContext } from "react";

/**
 * False while the page hides the chat: a phone keeps it under another tab.
 * A hidden chat opens no dialog, because a dialog without a visible box blocks the page.
 */
export const ChatShown = createContext(true);
