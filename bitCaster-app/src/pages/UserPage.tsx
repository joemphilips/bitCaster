import {
  Component,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useParams } from "react-router";
import { nip19 } from "nostr-tools";
import {
  AppWindow,
  BadgeCheck,
  ChevronDown,
  Copy,
  Globe,
  MessageCircle,
  UserCheck,
  UserPlus,
} from "lucide-react";
import {
  MAX_NOSTR_PROFILE_ABOUT_CHARACTERS,
  MAX_NOSTR_PROFILE_NAME_CHARACTERS,
  parseNostrPublicKey,
  sanitizeNostrDisplayText,
  type NostrFollowCount,
  type NostrProfilePageMetadata,
  type NostrProfilePageSnapshot,
  type NostrRecentNote,
} from "@bitcaster/client-sdk/nostrProfilePage";
import type { NostrProfileIndexerStats } from "@bitcaster/client-sdk/primalProfileIndexer";
import {
  externalIdentityProofUrl,
  type ExternalIdentityClaim,
} from "@bitcaster/client-sdk/nostrExternalIdentity";
import { CopyNpubButton } from "@/components/shared/CopyNpubButton";
import { copyNpub } from "@/lib/copyNpub";
import { usePublicCommentProfiles } from "@/lib/usePublicCommentProfiles";
import { DefaultProfileIcon } from "@/components/shared/DefaultProfileIcon";
import { useAbortableLoad, type Loadable } from "@/hooks/useAbortableLoad";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { assertNever } from "@/lib/enumDiscipline";
import { getMarketThumbnail, getMarkets } from "@/lib/markets";
import { MARKET_RESOLUTION_LABEL_KEYS, marketResolutionState } from "@/lib/marketResolution";
import {
  loadNip05Verification,
  loadIndexedNotes,
  loadProfileIndexerStats,
  loadProfilePage,
  profilePageRelayUrls,
} from "@/lib/nostrProfilePage";
import { useFollowStore } from "@/stores/follows";
import { useSettingsStore } from "@/stores/settings";
import type { Market } from "@/types/market";
import type { NostrProfile } from "@/types/settings";

import type { NostrProfileEditorPatch } from "@bitcaster/client-sdk/nostrProfile";
import { ownProfileImageUrl, useOwnAvatarLoading } from "@/lib/ownProfileImageUrl";
import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostrSignerRevision";
import {
  LinkedAccount,
  LinkedAccounts,
  type LinkedAccountsProps,
} from "@/components/settings/LinkedAccounts";
import { NostrProfilePanel } from "@/components/settings/NostrProfilePanel";
import { refreshNostrProfile } from "@/lib/identityOps";

const PROFILE_MARKETS_PAGE_SIZE = 20;

function formatShortNpub(npub: string): string {
  return npub.length <= 24 ? npub : `${npub.slice(0, 12)}...${npub.slice(-8)}`;
}

/** A Date for Unix seconds, or null outside the Date range. */
function dateFromSeconds(seconds: number): Date | null {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** A render failure in one profile shows a local message instead of a blank app. */
class ProfileRenderBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <ProfileRenderFailed /> : this.props.children;
  }
}

function ProfileRenderFailed() {
  const { t } = useTranslation();
  return (
    <p className="px-4 py-8 text-sm text-slate-600 dark:text-slate-400">
      {t("userProfile.renderFailed")}
    </p>
  );
}

export function UserPage() {
  const { t } = useTranslation();
  const { pubkey: routeKey = "" } = useParams();
  const pubkey = parseNostrPublicKey(routeKey);
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <div className="mx-auto max-w-3xl pb-10">
        {pubkey ? (
          <ProfileRenderBoundary key={pubkey}>
            <NostrProfileView pubkey={pubkey} />
          </ProfileRenderBoundary>
        ) : (
          <p className="px-4 py-8 text-sm text-slate-600 dark:text-slate-400">
            {t("userProfile.invalidKey")}
          </p>
        )}
      </div>
    </div>
  );
}

const NO_LINKS: readonly ExternalIdentityClaim[] = [];

/** The relay and indexer reads of one profile. Without a key it reads nothing. */
function useProfilePageData(pubkey: string | null) {
  const relayConfigs = useSettingsStore((s) => s.relays);
  const indexerEnabled = useSettingsStore((s) => s.profileIndexerEnabled);
  const relays = useMemo(() => profilePageRelayUrls(relayConfigs), [relayConfigs]);
  const ownProfile = useSettingsStore((s) =>
    s.nostrProfile?.pubkey === pubkey ? s.nostrProfile : null,
  );
  const relayKey = JSON.stringify([pubkey, relays, ownProfile]);
  // The links stay during a new read of the page, so a visit checks each link once.
  // They belong to one key: another key starts without links.
  const [linkState, setLinkState] = useState({ pubkey, claims: NO_LINKS });
  const links = linkState.pubkey === pubkey ? linkState.claims : NO_LINKS;
  const linkChanges = useRef(0);
  const page = useAbortableLoad(relayKey, async (signal) => {
    if (!pubkey) throw new Error("No profile to read.");
    const changes = linkChanges.current;
    const value = await loadProfilePage(pubkey, relays, signal);
    // The list that this page published during the read is newer.
    if (!signal.aborted && changes === linkChanges.current)
      setLinkState({ pubkey, claims: value.externalIdentities });
    return value;
  });
  const indexer = useAbortableLoad(`${pubkey} ${indexerEnabled}`, (signal) =>
    pubkey ? loadProfileIndexerStats(pubkey, indexerEnabled, signal) : Promise.resolve(null),
  );
  // Many people publish on other relays than the selected ones.
  const relaysHaveNoNote = page.status === "ready" && page.value.notes.length === 0;
  const askIndexer = indexerEnabled && relaysHaveNoNote;
  const indexedNotes = useAbortableLoad(`${relayKey} ${askIndexer}`, (signal) =>
    pubkey && askIndexer ? loadIndexedNotes(pubkey, signal) : Promise.resolve([]),
  );
  return {
    page,
    indexer,
    links,
    onLinksChange: (claims: readonly ExternalIdentityClaim[]) => {
      linkChanges.current += 1;
      setLinkState({ pubkey, claims });
    },
    indexedNotes: askIndexer ? indexedNotes : null,
  };
}

function NostrProfileView({ pubkey }: { pubkey: string }) {
  const { page, indexer, links, onLinksChange, indexedNotes } = useProfilePageData(pubkey);
  return (
    <>
      <ProfileHeader
        pubkey={pubkey}
        page={page}
        indexer={indexer}
        links={links}
        onLinksChange={onLinksChange}
      />
      <ProfileMarkets pubkey={pubkey} role="oracle" />
      <ProfileMarkets pubkey={pubkey} role="creator" />
      <RecentNotes page={page} indexed={indexedNotes} />
    </>
  );
}

/**
 * The profile of the connected account around the other content of My page: the head
 * above it, the own markets and the notes below it. The content keeps its place when
 * the account connects, so it keeps its state. A profile part that fails to render
 * fails alone.
 */
export function OwnProfileSections({
  pubkey,
  children,
}: {
  pubkey: string | null;
  children: ReactNode;
}) {
  const { page, indexer, links, onLinksChange, indexedNotes } = useProfilePageData(pubkey);
  return (
    <>
      {pubkey && (
        <ProfileRenderBoundary key={`head ${pubkey}`}>
          <ProfileHeader
            pubkey={pubkey}
            page={page}
            indexer={indexer}
            links={links}
            onLinksChange={onLinksChange}
          />
        </ProfileRenderBoundary>
      )}
      {children}
      {pubkey && (
        <ProfileRenderBoundary key={`notes ${pubkey}`}>
          <ProfileMarkets pubkey={pubkey} role="oracle" />
          <ProfileMarkets pubkey={pubkey} role="creator" />
          <RecentNotes page={page} indexed={indexedNotes} />
        </ProfileRenderBoundary>
      )}
    </>
  );
}

async function loadBrowserNostrProfileEdit(signal: AbortSignal) {
  const adapter = await import("@/lib/browserNostrProfile");
  return adapter.loadBrowserNostrProfileEdit(signal);
}
async function saveBrowserNostrProfileEdit(patch: NostrProfileEditorPatch, signal: AbortSignal) {
  const adapter = await import("@/lib/browserNostrProfile");
  return adapter.saveBrowserNostrProfileEdit(patch, signal);
}

function OwnProfile(links: LinkedAccountsProps) {
  const signerRevision = useSyncExternalStore(
    subscribeToNostrSignerRevision,
    getNostrSignerRevision,
  );
  const profile = useSettingsStore((s) => s.nostrProfile);
  const status = useSettingsStore((s) => s.nostrProfileFetchStatus);
  return (
    <div key={signerRevision} className="mt-4">
      <NostrProfilePanel
        profile={profile}
        status={status}
        retry={refreshNostrProfile}
        retrying={status === "fetching"}
        load={loadBrowserNostrProfileEdit}
        save={saveBrowserNostrProfileEdit}
      />
      <LinkedAccounts {...links} />
    </div>
  );
}

/** The stored own profile in the form of a relay read. Kind 0 text is untrusted relay text. */
function cachedProfileMetadata(cached: NostrProfile): NostrProfilePageMetadata {
  return {
    name: "",
    displayName: sanitizeNostrDisplayText(cached.displayName, MAX_NOSTR_PROFILE_NAME_CHARACTERS, {
      singleLine: true,
    }),
    about: sanitizeNostrDisplayText(cached.bio, MAX_NOSTR_PROFILE_ABOUT_CHARACTERS),
    picture: null,
    banner: null,
    website: null,
    nip05: "",
    createdAt: 0,
  };
}

function ProfileHeader({
  pubkey,
  page,
  indexer,
  links,
  onLinksChange,
}: {
  pubkey: string;
  page: Loadable<NostrProfilePageSnapshot>;
  indexer: Loadable<NostrProfileIndexerStats | null>;
  links: readonly ExternalIdentityClaim[];
  onLinksChange: LinkedAccountsProps["onChange"];
}) {
  const { t } = useTranslation();
  const own = useConnectedSignerPubkey() === pubkey;
  const npub = nip19.npubEncode(pubkey);
  const read =
    page.status === "ready" && page.value.metadata.status === "found"
      ? page.value.metadata.metadata
      : null;
  // The selected relays can miss the own profile. The last read of this account names it then.
  const cached = useSettingsStore((s) =>
    s.nostrProfile?.pubkey === pubkey ? s.nostrProfile : null,
  );
  const profile = useMemo(
    () => read ?? (own && cached ? cachedProfileMetadata(cached) : null),
    [read, own, cached],
  );
  // Single-line names have no invisible characters, so an empty name falls back to the key.
  const pictureProfile = usePublicCommentProfiles(own ? [] : [pubkey]).get(pubkey);
  const ownLoading = useOwnAvatarLoading(pubkey);
  const loading = own ? ownLoading : pictureProfile === undefined;
  const avatar = useSettingsStore((s) =>
    s.nostrProfile?.pubkey === pubkey ? s.nostrProfile.avatar : null,
  );
  const ownPicture = own && ownProfileImageUrl(avatar);
  const [failedPicture, setFailedPicture] = useState<string>();
  const title = profile?.displayName || formatShortNpub(npub);
  // Without a banner image the page shows no banner area, so the picture does not overlap it.
  const [failedBanner, setFailedBanner] = useState<string | null>(null);
  const banner = profile?.banner && profile.banner !== failedBanner ? profile.banner : null;
  return (
    <header data-testid="profile-header" aria-busy={page.status === "loading"}>
      {banner && (
        <img
          src={banner}
          alt=""
          data-testid="profile-banner"
          className="h-32 w-full object-cover sm:h-48"
          referrerPolicy="no-referrer"
          decoding="async"
          onError={() => setFailedBanner(banner)}
        />
      )}
      <div className="px-4 sm:px-6">
        <div className={`${banner ? "-mt-10" : "mt-6"} flex items-end justify-between gap-3`}>
          <div className="h-20 w-20 shrink-0 overflow-hidden rounded-full border-4 border-slate-50 bg-slate-200 dark:border-slate-950 dark:bg-slate-800">
            {!loading && ownPicture && failedPicture !== ownPicture ? (
              <img
                src={ownPicture}
                alt={title}
                className="h-full w-full object-cover"
                onError={() => setFailedPicture(ownPicture)}
              />
            ) : (
              <DefaultProfileIcon
                pubkey={pubkey}
                picture={pictureProfile?.avatar}
                loading={loading}
                alt=""
                className="h-full w-full"
              />
            )}
          </div>
          {/* Below sm the actions always stack, so a longer label cannot move a control under the finger. */}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <FollowButton pubkey={pubkey} />
            {!own && <ContactOnNostr npub={npub} />}
          </div>
        </div>
        {/* Without a name the heading is the short Nostr ID, so its copy control sits beside it. */}
        <div className="mt-3 flex items-center gap-1">
          <h1 className="min-w-0 text-2xl font-bold text-slate-900 [overflow-wrap:anywhere] dark:text-white">
            {title}
          </h1>
          {!profile?.displayName && <NpubCopyButton npub={npub} />}
        </div>
        {profile?.name && profile.name !== profile.displayName && (
          <p className="text-sm text-slate-500 [overflow-wrap:anywhere] dark:text-slate-400">
            @{profile.name}
          </p>
        )}
        {profile?.nip05 && <Nip05Address address={profile.nip05} pubkey={pubkey} />}
        {!own &&
          links.map((claim) => (
            <LinkedAccount key={externalIdentityProofUrl(claim)} claim={claim} pubkey={pubkey} />
          ))}
        {profile?.displayName && (
          <div className="mt-1 flex items-center gap-1 text-slate-500 dark:text-slate-400">
            <span className="font-mono text-xs" title={npub}>
              {formatShortNpub(npub)}
            </span>
            <NpubCopyButton npub={npub} />
          </div>
        )}
        {profile && <ProfileDetails profile={profile} />}
        <ProfileStats
          follows={page.status === "ready" ? page.value.follows : null}
          loading={page.status === "loading" || indexer.status === "loading"}
          indexer={indexer}
        />
        <ProfileReadState page={page} />
        {own && <OwnProfile pubkey={pubkey} claims={links} onChange={onLinksChange} />}
        {page.status === "loading" && (
          <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">
            {t("userProfile.loading")}
          </p>
        )}
      </div>
    </header>
  );
}

/** Show the address only after its domain maps it to this key. A failed check shows nothing. */
function Nip05Address({ address, pubkey }: { address: string; pubkey: string }) {
  const verified = useAbortableLoad(`${pubkey} ${address}`, (signal) =>
    loadNip05Verification(address, pubkey, signal),
  );
  if (verified.status !== "ready" || !verified.value) return null;
  return (
    <p className="mt-1 flex min-w-0 items-center gap-1 text-sm text-slate-600 dark:text-slate-300">
      <BadgeCheck aria-hidden="true" className="h-4 w-4 shrink-0 text-blue-500" />
      <span className="truncate">{address.startsWith("_@") ? address.slice(2) : address}</span>
    </p>
  );
}

/** On a narrow screen a long description shows its first lines until the user opens it. */
const ABOUT_CLAMP_LINES = 6;
const ABOUT_CLAMP_CHARACTERS = 320;

function ProfileDetails({ profile }: { profile: NostrProfilePageMetadata }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const longAbout =
    profile.about.length > ABOUT_CLAMP_CHARACTERS ||
    profile.about.split("\n").length > ABOUT_CLAMP_LINES;
  const clamped = longAbout && !expanded;
  return (
    <>
      {profile.website && (
        <a
          href={profile.website}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2 inline-flex max-w-full items-center gap-1 text-sm text-blue-600 hover:underline dark:text-blue-400"
        >
          <Globe aria-hidden="true" className="h-4 w-4 shrink-0" />
          <span className="truncate">{new URL(profile.website).hostname}</span>
        </a>
      )}
      {profile.about && (
        <p
          id="profile-about"
          data-testid="profile-about"
          data-user-content
          className={`mt-3 whitespace-pre-wrap text-sm text-slate-700 [overflow-wrap:anywhere] dark:text-slate-300 ${
            clamped ? "line-clamp-6 sm:line-clamp-none" : ""
          }`}
        >
          {profile.about}
        </p>
      )}
      {longAbout && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="profile-about"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 text-sm font-medium text-blue-600 hover:underline dark:text-blue-400 sm:hidden"
        >
          {t(expanded ? "userProfile.showLess" : "userProfile.showMore")}
        </button>
      )}
    </>
  );
}

function ProfileReadState({ page }: { page: Loadable<NostrProfilePageSnapshot> }) {
  const { t } = useTranslation();
  const message =
    page.status === "unavailable"
      ? t("userProfile.relaysUnavailable")
      : page.status === "ready" && page.value.metadata.status === "not-found"
        ? t("userProfile.notFound")
        : null;
  return message ? (
    <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">{message}</p>
  ) : null;
}

const PROFILE_ACTION_CLASSES =
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500";

/**
 * Follows the account of the page on Nostr, never the own account. Without a login, it
 * opens the login dialog.
 */
function FollowButton({ pubkey }: { pubkey: string }) {
  const { t } = useTranslation();
  const viewer = useConnectedSignerPubkey();
  const following = useFollowStore((s) => s.subject === viewer && s.pubkeys.includes(pubkey));
  const loading = useFollowStore(
    (s) => viewer !== null && (s.subject !== viewer || s.read === "loading"),
  );
  useEffect(() => {
    void useFollowStore.getState().load(viewer);
  }, [viewer]);
  if (viewer === pubkey) return null;
  const Icon = following ? UserCheck : UserPlus;
  return (
    <button
      type="button"
      aria-pressed={following}
      disabled={loading}
      onClick={() => void useFollowStore.getState().toggle(pubkey)}
      className={`${PROFILE_ACTION_CLASSES} disabled:opacity-50 ${
        following
          ? "border-slate-300 text-slate-800 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-800"
          : "border-blue-600 bg-blue-600 text-white hover:bg-blue-700"
      }`}
    >
      <Icon aria-hidden="true" className={`h-4 w-4 ${following ? "animate-enter-pop" : ""}`} />
      {t(following ? "userProfile.followingButton" : "userProfile.followButton")}
    </button>
  );
}

const CONTACT_ROW_CLASSES =
  "flex w-full items-center gap-2 px-4 py-3 text-left text-sm text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 dark:text-slate-300 dark:hover:bg-slate-700";

/**
 * A page cannot find out if a Nostr app is installed, so the user selects. The
 * web page needs no app and no account. Nothing goes to it before the click.
 */
function ContactOnNostr({ npub }: { npub: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The selected row goes away, so the button gets the focus back.
  const closeToTrigger = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeToTrigger();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="relative"
      onBlur={({ currentTarget, relatedTarget }) => {
        if (!relatedTarget || currentTarget.contains(relatedTarget)) return;
        // Safari gives the focus to an ancestor when the user presses the mouse on a row.
        if (!relatedTarget.contains(currentTarget)) setOpen(false);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(!open)}
        className={`${PROFILE_ACTION_CLASSES} w-full border-slate-300 text-slate-800 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-100 dark:hover:bg-slate-800`}
      >
        <MessageCircle aria-hidden="true" className="h-4 w-4" />
        {t("userProfile.contactOnNostr")}
        <ChevronDown aria-hidden="true" className="h-4 w-4 text-slate-500" />
      </button>
      {open && (
        <div
          id={menuId}
          role="group"
          aria-label={t("userProfile.contactOnNostr")}
          className="absolute right-0 top-full z-20 mt-2 w-56 overflow-hidden rounded-lg border border-slate-200 bg-white shadow-lg dark:border-slate-700 dark:bg-slate-800"
        >
          <a
            href={`https://njump.me/${npub}`}
            target="_blank"
            rel="noopener noreferrer"
            onClick={closeToTrigger}
            className={CONTACT_ROW_CLASSES}
          >
            <Globe aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t("userProfile.viewOnWeb")}
          </a>
          <a href={`nostr:${npub}`} onClick={closeToTrigger} className={CONTACT_ROW_CLASSES}>
            <AppWindow aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t("userProfile.openInNostrApp")}
          </a>
          <button
            type="button"
            onClick={() => {
              closeToTrigger();
              void copyNpub(npub, t("userProfile.npubCopied"), t("userProfile.npubCopyFailed"));
            }}
            className={CONTACT_ROW_CLASSES}
          >
            <Copy aria-hidden="true" className="h-4 w-4 shrink-0" />
            {t("userProfile.copyNpub")}
          </button>
        </div>
      )}
    </div>
  );
}

function NpubCopyButton({ npub }: { npub: string }) {
  const { t } = useTranslation();
  return (
    <CopyNpubButton
      npub={npub}
      label={t("userProfile.copyNpub")}
      copiedMessage={t("userProfile.npubCopied")}
      failedMessage={t("userProfile.npubCopyFailed")}
      iconSize="sm"
      className="p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
    />
  );
}

/** The indexer values name their source: they are not relay data. */
function ProfileStats({
  follows,
  loading,
  indexer,
}: {
  follows: NostrFollowCount | null;
  loading: boolean;
  indexer: Loadable<NostrProfileIndexerStats | null>;
}) {
  const { t, i18n } = useTranslation();
  const counted = (count: number) => ({
    count,
    formattedCount: count.toLocaleString(i18n.language),
  });
  const stats = indexer.status === "ready" ? indexer.value : null;
  const items: string[] = [];
  if (follows?.status === "counted") items.push(t("userProfile.following", counted(follows.count)));
  if (stats?.followersCount != null)
    items.push(t("userProfile.followers", counted(stats.followersCount)));
  const firstSeen = stats?.firstActivityAt != null ? dateFromSeconds(stats.firstActivityAt) : null;
  if (firstSeen)
    items.push(
      t("userProfile.firstSeen", {
        date: firstSeen.toLocaleDateString(i18n.language, { year: "numeric", month: "long" }),
      }),
    );
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-600 dark:text-slate-400">
      {items.map((item) => (
        <span key={item}>{item}</span>
      ))}
      {loading && (
        <span
          aria-hidden="true"
          data-testid={indexer.status === "loading" ? "indexer-loading" : undefined}
          className="h-4 w-24 animate-pulse rounded bg-slate-200 dark:bg-slate-800"
        />
      )}
    </div>
  );
}

function SectionMessage({ children }: { children: React.ReactNode }) {
  return <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">{children}</p>;
}

function ProfileSection({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="mt-8 px-4 sm:px-6">
      <h2
        id={id}
        className="text-sm font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

function RecentNotes({
  page,
  indexed,
}: {
  page: Loadable<NostrProfilePageSnapshot>;
  /** The notes of the indexer, or null when the relays have notes or the indexer is off. */
  indexed: Loadable<NostrRecentNote[]> | null;
}) {
  const { t } = useTranslation();
  const relayNotes = page.status === "ready" ? page.value.notes : [];
  const notes = indexed?.status === "ready" ? indexed.value : relayNotes;
  const loading = page.status === "loading" || indexed?.status === "loading";
  const unavailable = page.status === "unavailable" || indexed?.status === "unavailable";
  return (
    <ProfileSection id="profile-notes-heading" title={t("userProfile.notes")}>
      {loading && <SectionMessage>{t("common.loading")}</SectionMessage>}
      {unavailable && <SectionMessage>{t("userProfile.notesUnavailable")}</SectionMessage>}
      {!loading && !unavailable && notes.length === 0 && (
        <SectionMessage>{t("userProfile.noNotes")}</SectionMessage>
      )}
      {notes.length > 0 && (
        <ol className="mt-3 space-y-3">
          {notes.map((note) => (
            <li
              key={note.id}
              data-testid="profile-note"
              className="rounded-lg border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900"
            >
              <NoteTime seconds={note.createdAt} />
              <p
                data-user-content
                className="mt-1 whitespace-pre-wrap text-sm text-slate-800 [overflow-wrap:anywhere] dark:text-slate-200"
              >
                {note.content}
              </p>
            </li>
          ))}
        </ol>
      )}
    </ProfileSection>
  );
}

/** The reader bounds note times. The check keeps an out-of-range time from failing the render. */
function NoteTime({ seconds }: { seconds: number }) {
  const { i18n } = useTranslation();
  const date = dateFromSeconds(seconds);
  if (!date) return null;
  return (
    <time dateTime={date.toISOString()} className="text-xs text-slate-500 dark:text-slate-400">
      {date.toLocaleString(i18n.language, { dateStyle: "medium", timeStyle: "short" })}
    </time>
  );
}

function marketStateLabel(market: Market, t: (key: string) => string): string {
  const resolution = marketResolutionState(market.state, market.finalOutcome);
  switch (resolution) {
    case "open":
      return t("marketStatus.active");
    case "awaitingResolution":
    case "resolved":
      return t(MARKET_RESOLUTION_LABEL_KEYS[resolution]);
    default:
      return assertNever(resolution);
  }
}

function ProfileMarkets({ pubkey, role }: { pubkey: string; role: "oracle" | "creator" }) {
  const { t } = useTranslation();
  const oracle = role === "oracle";
  const own = useConnectedSignerPubkey() === pubkey;
  const createdTitle = own ? "userProfile.yourMarkets" : "userProfile.createdMarkets";
  const markets = useAbortableLoad(`${role} ${pubkey}`, async (signal) => {
    const page = await getMarkets({
      signal,
      ...(oracle ? { oraclePubkey: pubkey } : { creatorPubkey: pubkey }),
      state: "All",
      sort: "new",
      pageSize: PROFILE_MARKETS_PAGE_SIZE,
    });
    // Only the newest 20 oracle markets are checked. Older matches can be missed.
    return oracle ? page.markets.filter((market) => market.creatorPubkey !== pubkey) : page.markets;
  });
  if (oracle && (markets.status !== "ready" || markets.value.length === 0)) return null;
  return (
    <ProfileSection
      id={`profile-${role}-markets-heading`}
      title={t(oracle ? "userProfile.oracleMarkets" : createdTitle)}
    >
      {markets.status === "loading" && <SectionMessage>{t("common.loading")}</SectionMessage>}
      {markets.status === "unavailable" && (
        <SectionMessage>{t("userProfile.createdMarketsUnavailable")}</SectionMessage>
      )}
      {markets.status === "ready" && markets.value.length === 0 && (
        <SectionMessage>
          {t(own ? "userProfile.noOwnMarkets" : "userProfile.noCreatedMarkets")}
        </SectionMessage>
      )}
      {markets.status === "ready" && markets.value.length > 0 && (
        <ul className="mt-3 space-y-2">
          {markets.value.map((market) => (
            <li key={market.id}>
              <ProfileMarketLink market={market} />
            </li>
          ))}
        </ul>
      )}
    </ProfileSection>
  );
}

function ProfileMarketLink({ market }: { market: Market }) {
  const { t } = useTranslation();
  const thumbnail = getMarketThumbnail(market);
  return (
    <Link
      to={`/markets/${encodeURIComponent(market.id)}`}
      className="flex items-center gap-3 rounded-lg border border-slate-200 bg-white p-3 transition-colors hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800"
    >
      {thumbnail ? (
        <img src={thumbnail} alt="" className="h-10 w-10 shrink-0 rounded-md object-cover" />
      ) : (
        <div className="h-10 w-10 shrink-0 rounded-md bg-slate-200 dark:bg-slate-800" />
      )}
      <span className="line-clamp-2 min-w-0 flex-1 break-words text-sm font-medium text-slate-900 dark:text-white">
        {market.title}
      </span>
      <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
        {marketStateLabel(market, t)}
      </span>
    </Link>
  );
}
