import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Plus,
  TrendingUp,
  CheckCircle2,
  BarChart3,
  Coins,
  AlertCircle,
  Loader2,
} from "lucide-react";
import { formatBtc } from "@/lib/format";
import { formatMarketSubunits } from "@bitcaster/client-sdk/marketUnits";
import { OracleFirstSigningRefusedError } from "@bitcaster/client-sdk/oraclePublication";
import { publishBrowserOracleOutcome } from "@/lib/oracleAttestation";
import { ORACLE_EXPLANATION_UTF8_BYTES_MAX } from "@bitcaster/client-sdk/oracleResolutionExplanation";
import { NativeDialog } from "@/components/shared/NativeDialog";
import { useCreatorDashboardState } from "@/hooks/useCreatorDashboardState";
import { effectiveRelayUrls } from "@/lib/relayDefaults";
import { MyMarkets } from "@/components/portfolio/MyMarkets";
import { PrimaryGradientButton } from "@/components/shared/PrimaryGradientButton";
import { useCreatorMarketsStore } from "@/stores/creatorMarkets";
import { useSettingsStore } from "@/stores/settings";
import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostrSignerRevision";
import type { CreatorOraclePublication } from "./CreatorMarketActions";
import { AnalyticsComingSoon } from "./AnalyticsComingSoon";
import type { CreatorEngineDataStatus } from "@/types/portfolio";

// A refresh of known data shows one list-level indicator instead of a stale label.
const ENGINE_VOLUME_SUBLABELS: Record<CreatorEngineDataStatus, string> = {
  current: "creator.statTotalVolumeSub",
  stale: "creator.statTotalVolumeSub",
  unavailable: "creator.engineDataUnavailable",
};

type ActiveTab = "overview" | "analytics";

interface StatCardProps {
  label: string;
  value: string | number;
  subValue: string;
  icon: React.ReactNode;
}

function StatCard({ label, value, subValue, icon }: StatCardProps) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800">
      {/* A long label wraps before it can touch the icon. */}
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
          {label}
        </span>
        <span className="shrink-0 text-slate-400 dark:text-slate-500">{icon}</span>
      </div>
      <div className="mt-2 text-2xl font-bold text-slate-900 dark:text-white">{value}</div>
      <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">{subValue}</div>
    </div>
  );
}

/**
 * The user counts characters, not UTF-8 bytes. Estimate how many typed characters exceed the
 * byte limit from the average bytes per character of this text.
 */
function explanationExcessCharacters(text: string, bytes: number): number {
  const overflow = bytes - ORACLE_EXPLANATION_UTF8_BYTES_MAX;
  const bytesPerCharacter = bytes / Math.max(1, Array.from(text).length);
  return Math.max(1, Math.ceil(overflow / bytesPerCharacter));
}

function retainedResolution(marketId: string, state = useCreatorMarketsStore.getState()) {
  const imported = state.importedOracles.find((row) => row.binding.conditionId === marketId);
  const created = state.markets.find((row) => row.conditionId === marketId)?.oracle;
  return {
    outcome:
      imported?.publication?.chosenOutcome ?? created?.chosenOutcome ?? created?.attestedOutcome,
    explanation: imported?.explanationDraft ?? created?.explanationDraft,
  };
}

/**
 * Creator Dashboard at `/creator`.
 *
 * Three sections:
 *  - Overview — stats grid + list of markets the user has created (reuses the
 *    portfolio `MyMarkets` / `CreatedMarketRow` components so the look-and-
 *    feel is consistent with the bottom-of-portfolio section).
 *  - Analytics — placeholder until we have a real volume chart.
 *  - "Create Market" button — routes to the existing wizard at `/creator/new`.
 */
export function CreatorDashboard() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<ActiveTab>("overview");
  const [resolvingMarketId, setResolvingMarketId] = useState<string | null>(null);
  const [resolutionError, setResolutionError] = useState<
    "creator.oracleRecoveryRequired" | "creator.oracleFirstSigningRefused" | null
  >(null);
  const { stats, markets, isLoading, error, pubkey, refresh, engineDataStatus } =
    useCreatorDashboardState();
  const generation = useRef(0);
  const publication = useRef<symbol | null>(null);
  const signerMode = useSettingsStore((s) => s.nostrSignerMode);
  const signerKey = useSettingsStore((s) => s.nsecSecret);
  useEffect(() => {
    const clear = () => {
      generation.current++;
      publication.current = null;
      setResolutionDialog(null);
      setResolutionError(null);
      setResolvingMarketId(null);
    };
    clear();
    const unsubscribe = subscribeToNostrSignerRevision(clear);
    const unsubscribeSettings = useSettingsStore.subscribe((current, previous) => {
      if (
        current.nostrSignerMode !== previous.nostrSignerMode ||
        current.nsecSecret !== previous.nsecSecret ||
        current.nostrProfile?.pubkey !== previous.nostrProfile?.pubkey
      )
        clear();
    });
    return () => {
      generation.current++;
      unsubscribeSettings();
      unsubscribe();
    };
  }, [signerMode, signerKey, pubkey]);
  const relays = useSettingsStore((s) => s.relays);
  const [resolutionDialog, setResolutionDialog] = useState<{
    marketId: string;
    title: string;
    outcomes: string[];
    outcome: string;
    savedOutcome?: string;
    savedExplanation?: string;
    recovery?: boolean;
    relayUrls?: string[];
  } | null>(null);
  const [explanation, setExplanation] = useState("");
  const handleCreateMarket = () => navigate("/creator/new");
  const handleViewMarket = (marketId: string) => navigate(`/markets/${marketId}`);
  const storedOutcome = useCreatorMarketsStore((state) =>
    resolutionDialog ? retainedResolution(resolutionDialog.marketId, state).outcome : undefined,
  );
  const storedExplanation = useCreatorMarketsStore((state) =>
    resolutionDialog ? retainedResolution(resolutionDialog.marketId, state).explanation : undefined,
  );
  const restoredOracle = useCreatorMarketsStore((state) =>
    resolutionDialog
      ? state.importedOracles.some((row) => row.binding.conditionId === resolutionDialog.marketId)
      : false,
  );
  const immutableOutcome = storedOutcome ?? resolutionDialog?.savedOutcome;
  const selectedOutcome = immutableOutcome ?? resolutionDialog?.outcome ?? "";
  const displayedExplanation = immutableOutcome
    ? (storedExplanation ?? resolutionDialog?.savedExplanation ?? "")
    : explanation;
  const explanationBytes = new TextEncoder().encode(displayedExplanation).length;
  const explanationTooLong = explanationBytes > ORACLE_EXPLANATION_UTF8_BYTES_MAX;
  const explanationErrorId = useId();
  // A saved outcome is delivered automatically. The dialog only confirms the first choice.
  // If another tab saves a choice while it is open, confirmation sends that saved result.
  const resolutionAction = resolvingMarketId
    ? "creator.closingMarket"
    : "creator.confirmResolution";
  const handlePublishOracleAttestation = (marketId: string) => {
    if (publication.current) return;
    const market = markets.find((m) => m.id === marketId);
    if (!market?.oracle || !market.oracle.outcomes.length) return;
    const retained = retainedResolution(marketId);
    const savedOutcome =
      retained.outcome ?? market.oracle.chosenOutcome ?? market.oracle.attestedOutcome;
    generation.current++;
    setResolutionError(null);
    setExplanation(retained.explanation ?? market.oracle.explanationDraft ?? "");
    setResolutionDialog({
      marketId,
      title: market.title,
      outcomes: [...market.oracle.outcomes],
      outcome: savedOutcome ?? "",
      savedOutcome,
      savedExplanation: savedOutcome
        ? (retained.explanation ?? market.oracle.explanationDraft ?? "")
        : undefined,
    });
  };
  const handleRecoveryPublication: CreatorOraclePublication = (request) => {
    if (publication.current) return;
    const retained = retainedResolution(request.conditionId);
    const savedOutcome = retained.outcome;
    generation.current++;
    setResolutionError(null);
    setExplanation(retained.explanation ?? "");
    setResolutionDialog({
      marketId: request.conditionId,
      title: request.title,
      outcomes: [...request.outcomes],
      outcome: savedOutcome ?? "",
      savedOutcome,
      recovery: true,
      savedExplanation: savedOutcome ? (retained.explanation ?? "") : undefined,
      relayUrls: [...request.relayUrls],
    });
  };
  const dismissResolution = () => {
    if (publication.current) return;
    generation.current++;
    setResolutionDialog(null);
    setResolutionError(null);
  };
  const confirmResolution = async () => {
    if (!resolutionDialog || publication.current) return;
    const { marketId, recovery, relayUrls } = resolutionDialog;
    const retained = retainedResolution(marketId);
    const savedOutcome = retained.outcome ?? resolutionDialog.savedOutcome;
    const chosen = savedOutcome !== undefined;
    const outcome = savedOutcome ?? resolutionDialog.outcome;
    if (!outcome || !resolutionDialog.outcomes.includes(outcome)) return;
    const publicExplanation = chosen
      ? (retained.explanation ?? resolutionDialog.savedExplanation ?? "")
      : explanation;
    if (new TextEncoder().encode(publicExplanation).length > ORACLE_EXPLANATION_UTF8_BYTES_MAX)
      return;
    // Lock before the first await. React's disabled state alone does not prevent two submissions.
    const operation = Symbol("oracle-publication");
    publication.current = operation;
    const captured = generation.current;
    const revision = getNostrSignerRevision();
    const signer = useSettingsStore.getState();
    const sameSigner = () => {
      const current = useSettingsStore.getState();
      return (
        revision === getNostrSignerRevision() &&
        current.nostrSignerMode === signer.nostrSignerMode &&
        current.nsecSecret === signer.nsecSecret &&
        current.nostrProfile?.pubkey === signer.nostrProfile?.pubkey
      );
    };
    const isCurrent = () => captured === generation.current && sameSigner();
    // The dialog binds the close. The relay copies continue after it until the signer changes.
    let closing = true;
    const requireCurrent = () => {
      if (closing ? !isCurrent() : !sameSigner())
        throw new Error("The oracle publication action has expired.");
    };
    setResolvingMarketId(marketId);
    try {
      requireCurrent();
      // The row shows the result state. Automatic retry continues any failed delivery.
      await publishBrowserOracleOutcome(
        marketId,
        outcome,
        chosen ? undefined : publicExplanation,
        recovery ? (relayUrls ?? []) : effectiveRelayUrls(relays),
        useCreatorMarketsStore,
        undefined,
        { requireCurrent },
      );
      closing = false;
      if (!isCurrent()) return;
      setResolutionDialog(null);
      refresh();
    } catch (error) {
      if (isCurrent())
        setResolutionError(
          error instanceof OracleFirstSigningRefusedError
            ? "creator.oracleFirstSigningRefused"
            : "creator.oracleRecoveryRequired",
        );
    } finally {
      if (publication.current === operation) publication.current = null;
      if (isCurrent()) setResolvingMarketId(null);
    }
  };
  return (
    <div data-testid="creator-dashboard" className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 lg:px-8">
        {/* Header */}
        <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white sm:text-3xl">
              {t("creator.title")}
            </h1>
            <p className="mt-1 text-slate-500 dark:text-slate-400">{t("creator.subtitle")}</p>
          </div>

          <PrimaryGradientButton onClick={handleCreateMarket} icon={Plus}>
            {t("creator.createMarket")}
          </PrimaryGradientButton>
        </div>

        {/* Tab navigation */}
        <div className="mb-6 flex items-center gap-1 rounded-xl bg-slate-100 p-1.5 dark:bg-slate-800">
          {(["overview", "analytics"] as const).map((tab) => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className={`flex-1 rounded-lg px-4 py-2.5 text-sm font-semibold transition-all sm:flex-none ${
                activeTab === tab
                  ? "bg-white text-slate-900 shadow-sm dark:bg-slate-700 dark:text-white"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white"
              }`}
            >
              {tab === "overview" ? t("creator.tabOverview") : t("creator.tabAnalytics")}
            </button>
          ))}
        </div>

        {activeTab === "overview" && (
          <div className="space-y-6">
            {/* Wallet prompt — creator state lives on the client, so without a
               wallet we have nothing to scope this dashboard to. */}
            {!pubkey && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                {t("creator.walletPrompt")}
              </div>
            )}

            {/* Stats grid */}
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <StatCard
                label={t("creator.statActiveMarkets")}
                value={stats.activeMarketsCount}
                subValue={t("creator.statActiveMarketsSub")}
                icon={<TrendingUp className="h-5 w-5" />}
              />
              <StatCard
                label={t("creator.statResolved")}
                value={stats.resolvedMarketsCount}
                subValue={t("creator.statResolvedSub")}
                icon={<CheckCircle2 className="h-5 w-5" />}
              />
              <StatCard
                label={t("creator.statTotalVolume")}
                value={
                  engineDataStatus === "unavailable"
                    ? "—"
                    : formatMarketSubunits(stats.totalVolumeSubunits, "sat")
                }
                subValue={t(ENGINE_VOLUME_SUBLABELS[engineDataStatus])}
                icon={<BarChart3 className="h-5 w-5" />}
              />
              <StatCard
                label={t("creator.statFeesEarned")}
                value={formatBtc(stats.totalFeesEarnedSats)}
                subValue={t("creator.statFeesEarnedSub")}
                icon={<Coins className="h-5 w-5" />}
              />
            </div>

            {/* Error banner — markets still render from the client store, so
               this is informational only. */}
            {error && (
              <div className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300">
                <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0" />
                <div>
                  <p className="font-semibold">{t("creator.engineDataUnavailable")}</p>
                  <p className="mt-0.5 text-xs opacity-80">{error}</p>
                </div>
              </div>
            )}

            {resolutionError && (
              <div className="flex items-start gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300">
                <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0" />
                <div>
                  <p className="font-semibold">{t("creator.attestationErrorTitle")}</p>
                  <p className="mt-0.5 select-text text-xs opacity-80">{t(resolutionError)}</p>
                  <button
                    onClick={() => setResolutionError(null)}
                    aria-label={t("oracleBackup.dismiss")}
                  >
                    {t("oracleBackup.dismiss")}
                  </button>
                </div>
              </div>
            )}

            {/* Market list */}
            <div>
              {engineDataStatus === "stale" && isLoading && (
                <p
                  role="status"
                  className="mb-2 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400"
                >
                  <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
                  {t("creator.engineDataUpdating")}
                </p>
              )}
              {markets.length === 0 ? (
                <EmptyState isLoading={isLoading} onCreate={handleCreateMarket} />
              ) : (
                <MyMarkets
                  markets={markets}
                  onViewMarket={handleViewMarket}
                  onPublishOracleAttestation={handlePublishOracleAttestation}
                  onOraclePublication={handleRecoveryPublication}
                  publishingOracleAttestationMarketId={resolvingMarketId}
                />
              )}
            </div>
          </div>
        )}

        {activeTab === "analytics" && <AnalyticsComingSoon />}
        {resolutionDialog && (
          <NativeDialog
            ariaLabel={t("creator.resolveDialogTitle")}
            canDismiss={resolvingMarketId === null}
            onDismiss={dismissResolution}
          >
            {(dismiss) => (
              <div className="mx-auto mt-16 w-[calc(100%-2rem)] max-w-lg rounded-2xl bg-white p-6 text-slate-900 shadow-xl dark:bg-slate-900 dark:text-slate-100">
                <h2 className="text-xl font-semibold">{t("creator.resolveDialogTitle")}</h2>
                <p className="mt-3 break-words font-medium">{resolutionDialog.title}</p>
                {restoredOracle && !immutableOutcome && (
                  <p role="note" className="mt-4 text-sm text-amber-800 dark:text-amber-300">
                    {t("creator.restoredOracleSigningWarning")}
                  </p>
                )}
                {immutableOutcome ? (
                  <p data-testid="creator-oracle-saved-outcome" className="mt-4 break-words">
                    {t("oracleBackup.savedOutcome", {
                      outcome: immutableOutcome,
                    })}
                  </p>
                ) : (
                  <label className="mt-4 block">
                    <span className="block">{t("creator.winningOutcomeLabel")}</span>
                    <select
                      data-testid="creator-oracle-outcome"
                      value={resolutionDialog.outcome}
                      disabled={resolvingMarketId !== null}
                      onChange={(event) =>
                        setResolutionDialog(
                          (current) =>
                            current && {
                              ...current,
                              outcome: event.target.value,
                            },
                        )
                      }
                      className="mt-2 w-full rounded-lg border border-slate-300 bg-white p-3 dark:border-slate-700 dark:bg-slate-800"
                    >
                      <option value="">{t("oracleBackup.chooseOutcome")}</option>
                      {resolutionDialog.outcomes.map((outcome) => (
                        <option key={outcome} value={outcome}>
                          {outcome}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <p className="mt-3">{t("creator.resolveChoiceNotice")}</p>
                {resolutionError && (
                  <p role="alert" className="mt-3 text-sm text-red-500 dark:text-red-400">
                    {t(resolutionError)}
                  </p>
                )}
                {(!immutableOutcome || displayedExplanation) && (
                  <>
                    <label className="mt-4 block" htmlFor="oracle-explanation">
                      {t(
                        immutableOutcome
                          ? "creator.savedExplanation"
                          : "creator.explanationOptional",
                      )}
                    </label>
                    <textarea
                      id="oracle-explanation"
                      value={displayedExplanation}
                      readOnly={!!immutableOutcome}
                      disabled={!immutableOutcome && resolvingMarketId !== null}
                      onChange={(event) => setExplanation(event.target.value)}
                      aria-invalid={explanationTooLong ? "true" : "false"}
                      aria-describedby={explanationTooLong ? explanationErrorId : undefined}
                      className={`mt-2 min-h-28 w-full rounded-lg border p-3 dark:bg-slate-800 ${
                        explanationTooLong
                          ? "border-red-400 focus:border-red-400 focus:outline-none focus:ring-2 focus:ring-red-400"
                          : "border-slate-300 dark:border-slate-700"
                      }`}
                    />
                    {explanationTooLong && (
                      <p
                        id={explanationErrorId}
                        role="alert"
                        className="mt-2 text-sm text-red-500 dark:text-red-400"
                      >
                        {t("creator.explanationTooLong", {
                          count: explanationExcessCharacters(
                            displayedExplanation,
                            explanationBytes,
                          ),
                        })}
                      </p>
                    )}
                  </>
                )}
                <div className="mt-6 flex justify-end gap-3">
                  <button
                    type="button"
                    className="shrink-0 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-30"
                    disabled={resolvingMarketId !== null}
                    onClick={dismiss}
                  >
                    {t("common.cancel")}
                  </button>
                  <button
                    type="button"
                    data-testid="creator-oracle-confirm"
                    onClick={() => void confirmResolution()}
                    disabled={
                      resolvingMarketId !== null ||
                      !selectedOutcome ||
                      !resolutionDialog.outcomes.includes(selectedOutcome) ||
                      explanationTooLong
                    }
                    className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white disabled:cursor-not-allowed disabled:opacity-30"
                  >
                    {t(resolutionAction)}
                  </button>
                </div>
              </div>
            )}
          </NativeDialog>
        )}
      </div>
    </div>
  );
}

interface EmptyStateProps {
  isLoading: boolean;
  onCreate: () => void;
}

function EmptyState({ isLoading, onCreate }: EmptyStateProps) {
  const { t } = useTranslation();
  return (
    <div className="rounded-2xl border-2 border-dashed border-slate-200 bg-white/50 p-12 text-center dark:border-slate-700 dark:bg-slate-900/50">
      <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-blue-100 text-blue-600 dark:bg-blue-900/50 dark:text-blue-400">
        <Plus className="h-8 w-8" />
      </div>
      <h3 className="text-lg font-bold text-slate-900 dark:text-white">
        {isLoading ? t("creator.emptyLoading") : t("creator.emptyTitle")}
      </h3>
      <p className="mt-2 text-slate-500 dark:text-slate-400">{t("creator.emptyDesc")}</p>
      <button
        onClick={onCreate}
        className="mt-6 inline-flex items-center gap-2 rounded-lg bg-blue-600 px-6 py-3 font-bold text-white shadow-md transition-all hover:bg-blue-700 hover:shadow-lg"
      >
        <Plus className="h-5 w-5" />
        {t("creator.createMarket")}
      </button>
    </div>
  );
}
