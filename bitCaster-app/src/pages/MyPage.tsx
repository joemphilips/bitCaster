import { Settings, Share2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate, useParams } from "react-router";
import { nip19 } from "nostr-tools";
import { parseNostrPublicKey } from "@bitcaster/client-sdk/nostrProfilePage";
import { TOP_BAR_BUTTON } from "@/components/shell/PageTopBar";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { useSettingsStore } from "@/stores/settings";
import { useToastStore } from "@/stores/toast";
import { PortfolioPage } from "./PortfolioPage";
import { OwnProfileSections, UserPage } from "./UserPage";

/**
 * My page: the own profile with the funds and the positions of this wallet.
 * The funds come from this device only, so no other person can open them.
 */
export function MyPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const pubkey = useConnectedSignerPubkey();
  const name = useSettingsStore((s) =>
    s.nostrProfile?.pubkey === pubkey ? s.nostrProfile.displayName : "",
  );
  const addToast = useToastStore((s) => s.addToast);

  /** The public page of this account, for other people. It never shows funds. */
  const sharePublicPage = async (key: string) => {
    const url = `${window.location.origin}/user/${nip19.npubEncode(key)}`;
    if (typeof navigator.share === "function") {
      // The share sheet shows its own errors, and a cancel is not an error.
      await navigator.share({ title: name || "bitCaster", url }).catch(() => {});
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      addToast({ message: t("market.linkCopied"), type: "success" });
    } catch {
      addToast({ message: t("market.shareFailed"), type: "error" });
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <div className="relative mx-auto max-w-3xl pb-10">
        {/* The gear stays outside the profile parts, so it works when one of them fails. */}
        <div
          className={
            pubkey
              ? "absolute right-4 top-4 z-10 sm:right-6"
              : "flex h-14 items-center justify-between px-4 sm:px-6"
          }
        >
          {!pubkey && (
            <h1 className="text-3xl font-bold text-slate-900 dark:text-white">{t("nav.myPage")}</h1>
          )}
          <div className="flex items-center rounded-full bg-slate-200/80 backdrop-blur-sm dark:bg-slate-800/80">
            {pubkey && (
              <button
                type="button"
                aria-label={t("common.share")}
                title={t("common.share")}
                onClick={() => void sharePublicPage(pubkey)}
                className={TOP_BAR_BUTTON}
              >
                <Share2 className="h-5 w-5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              aria-label={t("nav.settings")}
              title={t("nav.settings")}
              onClick={() => navigate("/settings")}
              className={TOP_BAR_BUTTON}
            >
              <Settings className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        </div>
        <OwnProfileSections pubkey={pubkey}>
          <PortfolioPage />
        </OwnProfileSections>
      </div>
    </div>
  );
}

/** `/user/<key>`: the key of the connected account opens My page, any other key a public profile. */
export function UserRoute() {
  const { pubkey: routeKey = "" } = useParams();
  const own = useConnectedSignerPubkey();
  return own !== null && parseNostrPublicKey(routeKey) === own ? <MyPage /> : <UserPage />;
}
