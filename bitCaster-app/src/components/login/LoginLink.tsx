import type { MouseEvent, ReactNode } from "react";
import { Link } from "react-router";
import { NOSTR_SETTINGS_PATH } from "@/hooks/useNostrLogout";
import { useLoginDialogStore } from "@/stores/loginDialog";

export function LoginLink({ className, children }: { className: string; children: ReactNode }) {
  const openLogin = useLoginDialogStore((s) => s.openLogin);
  return (
    <Link
      to={NOSTR_SETTINGS_PATH}
      onClick={(event) => {
        if (!isPlainPrimaryClick(event)) return;
        event.preventDefault();
        openLogin();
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
