import { nip19 } from "nostr-tools";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import type { MarketDetail } from "@/types/market-detail";
import {
  MAX_NOSTR_PROFILE_NAME_CHARACTERS,
  parseNostrPublicKey,
  sanitizeNostrDisplayText,
} from "@bitcaster/client-sdk/nostrProfilePage";
import { CopyNpubButton } from "@/components/shared/CopyNpubButton";
import { DefaultProfileIcon } from "@/components/shared/DefaultProfileIcon";
import { BitCasterMark } from "@/components/shell/BitCasterLogo";
import { useAbortableLoad } from "@/hooks/useAbortableLoad";
import { fetchPublicNostrProfile } from "@/lib/nostr";

function formatShortNpub(npub: string): string {
  if (npub.length <= 24) return npub;
  return `${npub.slice(0, 12)}...${npub.slice(-8)}`;
}

/** Who signs the result of the market. */
export function MarketOracle({ market }: { market: MarketDetail }) {
  const { t } = useTranslation();
  // The creator may differ from the announcement signer and cannot fill in for a missing key.
  const oracleHex = market.oraclePubkey ? parseNostrPublicKey(market.oraclePubkey) : null;
  const oracleNpub = oracleHex ? nip19.npubEncode(oracleHex) : null;
  const profile = useAbortableLoad(oracleHex ?? "", async (signal) =>
    oracleHex ? fetchPublicNostrProfile(oracleHex, signal) : null,
  );
  const oracleProfile =
    profile.status === "ready" && profile.value?.pubkey === oracleHex ? profile.value : null;
  // An empty sanitized name has no visible character, so the label falls back to the key.
  const profileName = sanitizeNostrDisplayText(
    oracleProfile?.displayName,
    MAX_NOSTR_PROFILE_NAME_CHARACTERS,
    { singleLine: true },
  );
  // Only our own oracle makes numeric markets. Its key has no Nostr profile, so the row
  // shows our name and our mark.
  const oracleName = profileName || (market.type === "numeric" ? "bitCaster" : "");
  const oracleLabel =
    oracleName || (oracleNpub ? formatShortNpub(oracleNpub) : t("market.oraclePubkeyUnavailable"));

  const identity = (
    <>
      {market.type === "numeric" && !oracleProfile?.avatar ? (
        <span
          data-testid="oracle-bitcaster-mark"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white text-slate-900 ring-1 ring-slate-200 dark:bg-slate-800 dark:text-white dark:ring-white/10"
        >
          <BitCasterMark className="h-7 w-7" />
        </span>
      ) : oracleHex ? (
        <DefaultProfileIcon
          pubkey={oracleHex}
          loading={profile.status === "loading"}
          picture={oracleProfile?.avatar}
          alt={oracleLabel}
          className="h-10 w-10 rounded-full"
        />
      ) : (
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-blue-500 to-blue-600 font-bold text-white">
          {oracleLabel.charAt(0).toUpperCase()}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs text-slate-500 dark:text-slate-400">{t("market.oracle")}</p>
        {/* A name is text. Only the Nostr ID fallback is an identifier in monospace. */}
        <p
          className={`truncate text-sm font-medium text-slate-900 dark:text-white ${!oracleName ? "font-mono" : ""}`}
        >
          {oracleLabel}
        </p>
        {!oracleHex ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t("market.oracleSignatureUnavailable")}
          </p>
        ) : profile.status !== "loading" && !oracleName && !oracleProfile?.avatar ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">{t("market.unknownInNostr")}</p>
        ) : null}
      </div>
    </>
  );

  return (
    <div className="flex min-w-0 items-center gap-3 py-3">
      {oracleNpub ? (
        <Link
          to={`/user/${oracleNpub}`}
          title={t("market.oracleAuditHint")}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-lg transition-opacity hover:opacity-80"
        >
          {identity}
        </Link>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-3">{identity}</div>
      )}
      {oracleNpub && (
        <CopyNpubButton
          npub={oracleNpub}
          label={t("market.copyOraclePubkey")}
          copiedMessage={t("market.oraclePubkeyCopied")}
          failedMessage={t("market.oraclePubkeyCopyFailed")}
          className="p-2 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-white"
        />
      )}
    </div>
  );
}
