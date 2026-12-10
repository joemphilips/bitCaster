import type { MouseEvent, ReactNode } from "react";
import { Link } from "react-router";
import { NOSTR_SETTINGS_PATH } from "@/hooks/useNostrLogout";
import { useLoginDialogStore } from "@/stores/loginDialog";

/**
 * A link to Nostr Settings that also opens the login dialog there. Use it on
 * pages without the app shell, such as the market creation wizard, which
 * have no login dialog. A modified or secondary click only follows the link,
 * so the dialog does not appear later on an unrelated page.
 */
export function LoginLink({ className, children }: { className: string; children: ReactNode }) {
  const openLogin = useLoginDialogStore((s) => s.openLogin);
  return (
    <Link
      to={NOSTR_SETTINGS_PATH}
      onClick={(event) => {
        if (isPlainPrimaryClick(event)) openLogin();
      }}
      className={className}
    >
      {children}
    </Link>
  );
}

function isPlainPrimaryClick(event: MouseEvent): boolean {
  return (
    event.button === 0 &&
    !event.defaultPrevented &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}
