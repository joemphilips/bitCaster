import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { nip19 } from "nostr-tools";
import { UserCheck } from "lucide-react";
import { CommentAuthor } from "@/components/market-detail/CommentAuthor";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { useFollowStore } from "@/stores/follows";

const NONE: string[] = [];

/** The users that the account follows in bitCaster, newest first (ADR-059 decision 2). Hidden without a follow. */
export function FollowedUsers() {
  const { t } = useTranslation();
  const subject = useConnectedSignerPubkey();
  const pubkeys = useFollowStore((s) => (s.subject === subject ? s.pubkeys : NONE));
  useEffect(() => {
    void useFollowStore.getState().load(subject);
  }, [subject]);
  if (pubkeys.length === 0) return null;
  return (
    <section
      aria-labelledby="followed-users-heading"
      className="bg-white dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 p-5"
    >
      <div className="flex items-center gap-2 mb-3">
        <UserCheck aria-hidden="true" className="w-4 h-4 text-blue-500" />
        <h3
          id="followed-users-heading"
          className="text-sm font-semibold text-slate-900 dark:text-white"
        >
          {t("portfolio.followedUsers")}
        </h3>
      </div>
      <ul className="grid max-h-72 gap-3 overflow-y-auto pr-2 sm:grid-cols-2">
        {pubkeys.map((pubkey) => {
          const npub = nip19.npubEncode(pubkey);
          return (
            <li key={pubkey}>
              <CommentAuthor
                userId={pubkey}
                fallbackName={`${npub.slice(0, 12)}…${npub.slice(-4)}`}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
