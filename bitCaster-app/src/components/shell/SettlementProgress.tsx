import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useId,
  type ReactNode,
  type RefObject,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useLiveQuery } from "dexie-react-hooks";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import { AlertCircle, CircleCheck, RefreshCw, RotateCcw, X } from "lucide-react";
import type { CtfRangeOrderPreparationPageCursor } from "@bitcaster/client-sdk/ctfRangeOrderJournal";
import { pageActiveCtfRangePreparations } from "@/stores/ctf-range-order-db";
import { readBrowserCtfRangeOrderRefusalOperations } from "@/stores/ctf-range-order-messages";
import {
  dismissOrderFailureNotices,
  isFinalFunds,
  failedStepOf,
  offersRetry,
  orderFailureFundsReader,
  orderFailureNoticeKey,
  readOrderFailureFundsObservations,
  showsOrderFailure,
  useOrderFailureNotices,
  type OrderFailureNotice,
} from "@/stores/orderFailureNotices";
import { requestTradeRetry } from "@/stores/tradeRetryRequest";
import { orderFailureReasonText } from "@/lib/orderFailureText";
import { ctfRangeOrderLock, type CtfRangeOrderLock } from "@/lib/ctfRangeOrderFunds";
import { useCtfRangeOrderLocks } from "@/hooks/useCtfRangeOrderLocks";
import { useWalletStore } from "@/stores/wallet";
import {
  browserWalletIdFromMnemonic,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostr";
import { binaryTradeOutcome } from "@/components/market-detail/commentTradePresentation";
import { splitMarketId } from "@/lib/orderStatus";
import { marketLabel, useMarketTitles } from "@/hooks/useMarketTitles";
import { futuresSide } from "@/lib/numericMarket";
import { isLocalCtfRangeOrderRefusal } from "@/lib/ctfRangeOrderLifecycle";
import {
  settlementEntryDisplay,
  useSettlementProgress,
  type SettlementProgressEntry,
  type SettlementProgressScope,
} from "@/hooks/useSettlementProgress";
import { TradePill, useCardView } from "./TradePill";
import { TradeSteps, RefundLine, type TradeDisplay } from "./TradeSteps";

/** A page of failures keeps the list short on a small screen. */
const FAILURES_PER_PAGE = 3;
// An icon control has a 44 px hit area. Its visible hover and focus mark is
// smaller, so the mark stays inside the pane border.
const ICON_BUTTON =
  "group -mr-3 flex h-11 w-11 items-center justify-center text-slate-500 focus-visible:outline-none dark:text-slate-400";
const ICON_MARK =
  "flex h-8 w-8 items-center justify-center rounded-md group-hover:bg-slate-100 group-focus-visible:ring-2 dark:group-hover:bg-slate-800";
const TEXT_CONTROL =
  "inline-flex min-h-11 min-w-11 items-center justify-center rounded px-2 underline disabled:no-underline disabled:opacity-50 focus-visible:ring-2";
const DIVIDER = "border-t border-slate-100 dark:border-slate-800";
const NO_ENTRIES: readonly SettlementProgressEntry[] = [];
const NO_OPERATIONS: readonly string[] = [];
const NO_LOCKS: Readonly<Record<string, CtfRangeOrderLock>> = {};

export function SettlementProgress({
  canReadStatus,
  onNavigate,
}: {
  canReadStatus: boolean;
  /** Opens a page of the app, as the bell does. */
  onNavigate?: (href: string) => void;
}) {
  const mnemonic = useWalletStore((state) => state.mnemonic);
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  const walletId = useMemo(() => browserWalletIdFromMnemonic(mnemonic), [mnemonic]);
  const signerRevision = useSyncExternalStore(
    subscribeToNostrSignerRevision,
    getNostrSignerRevision,
    getNostrSignerRevision,
  );
  const live = useRef<HTMLDivElement>(null);
  return (
    <>
      {createPortal(<div role="status" className="sr-only" ref={live} />, document.body)}
      {scopeId !== null && walletId !== null && (
        <ProgressPages
          key={`${scopeId}:${signerRevision}:${canReadStatus}`}
          scope={{ scopeId, walletId, signerRevision }}
          live={live}
          onNavigate={onNavigate}
          canReadStatus={canReadStatus}
        />
      )}
    </>
  );
}

/**
 * A final order failure stays after wallet recovery ends the journal
 * operation, until the user dismisses it. While the refund is pending, the
 * journal names the locked funds, and Retry starts the same order again.
 */
function useTradeFailures(
  scopeId: string,
  heading: RefObject<HTMLHeadingElement | null>,
  onNavigate?: (href: string) => void,
) {
  const { t } = useTranslation();
  const stored = useOrderFailureNotices((state) => state.notices);
  // A failure dismissed with the mouse keeps its place until the pointer
  // leaves the list, so the next dismiss control does not move under it.
  const [held, setHeld] = useState<readonly string[]>([]);
  const [page, setPage] = useState(0);
  const listed = useMemo(() => visibleFailures(stored, scopeId, held), [stored, scopeId, held]);
  const open = useMemo(() => listed.filter((notice) => !notice.dismissed), [listed]);
  const pageCount = Math.ceil(listed.length / FAILURES_PER_PAGE);
  const current = Math.min(page, Math.max(0, pageCount - 1));
  const titles = useMarketTitles();
  useRefundObservation(stored, scopeId);
  const pendingOperations = useMemo(
    () =>
      listed.filter((notice) => !isFinalFunds(notice.funds)).map((notice) => notice.operationId),
    [listed],
  );
  const locks = useCtfRangeOrderLocks(scopeId, pendingOperations);
  const dismissControls = useRef(new Map<string, HTMLButtonElement>());
  // After a keyboard dismissal, the failure whose dismiss control gets the
  // focus, or null for the heading.
  const focusAfterDismissal = useRef<string | null | undefined>(undefined);
  // A later failure must not show the place of an earlier one.
  useEffect(() => {
    if (open.length === 0) setHeld([]);
  }, [open.length]);
  useEffect(() => {
    const target = focusAfterDismissal.current;
    if (target === undefined) return;
    focusAfterDismissal.current = undefined;
    const control = target === null ? undefined : dismissControls.current.get(target);
    (control ?? heading.current ?? document.querySelector("main"))?.focus();
  });
  if (open.length === 0) return null;
  const notices = listed.slice(current * FAILURES_PER_PAGE, (current + 1) * FAILURES_PER_PAGE);
  const showPage = (next: number) => {
    setHeld([]);
    setPage(next);
  };
  const dismiss = (notice: OrderFailureNotice, event: ReactMouseEvent) => {
    // A touch pointer leaves the list before its click, so only a mouse holds the place.
    const mouse = (event.nativeEvent as Partial<PointerEvent>).pointerType === "mouse";
    if (mouse && open.length > 1) setHeld((ids) => [...ids, notice.operationId]);
    // A keyboard click has no click count.
    if (event.detail === 0)
      focusAfterDismissal.current =
        listed.slice(listed.indexOf(notice) + 1).find((next) => !next.dismissed)?.operationId ??
        null;
    void dismissOrderFailureNotices(notice.scopeId, [notice.operationId]);
  };
  const dismissAll = (event: ReactMouseEvent) => {
    if (event.detail === 0) focusAfterDismissal.current = null;
    setHeld([]);
    void dismissOrderFailureNotices(
      scopeId,
      open.map((notice) => notice.operationId),
    );
  };
  return (
    <>
      <ul onPointerLeave={() => setHeld([])}>
        {notices.map((notice) => {
          const market = marketLabel(notice.marketId, titles, notice.marketTitle);
          const pending = !isFinalFunds(notice.funds);
          const lock = locks?.[notice.operationId] ?? null;
          return (
            <TradeEntry
              key={notice.operationId}
              entry={notice}
              hidden={notice.dismissed}
              display={{ kind: "failed", step: failedStepOf(notice), reason: notice.reason }}
              refund={
                (!pending || locks !== undefined) && <RefundLine funds={notice.funds} lock={lock} />
              }
              retry={
                pending &&
                lock !== null &&
                offersRetry(notice.reason) && (
                  <button
                    type="button"
                    className="-my-3 -mr-2 inline-flex min-h-11 shrink-0 items-center gap-1 rounded px-2 text-sm font-medium text-blue-700 hover:bg-slate-100 focus-visible:ring-2 dark:text-blue-400 dark:hover:bg-slate-800"
                    aria-label={t("settlementProgress.retryTrade", { market })}
                    onClick={() => {
                      requestTradeRetry(lock.retry);
                      onNavigate?.(`/markets/${lock.retry.conditionId}`);
                    }}
                  >
                    <RotateCcw size={14} aria-hidden />
                    {t("settlementProgress.retry")}
                  </button>
                )
              }
              dismiss={
                <button
                  type="button"
                  className={`${ICON_BUTTON} -my-3 col-start-2 row-start-1 justify-self-end self-start lg:col-start-3`}
                  aria-label={t("settlementProgress.dismissFailure", { market })}
                  ref={(control) => {
                    if (control === null) return;
                    dismissControls.current.set(notice.operationId, control);
                    return () => {
                      dismissControls.current.delete(notice.operationId);
                    };
                  }}
                  onClick={(event) => dismiss(notice, event)}
                >
                  <span className={ICON_MARK}>
                    <X className="h-4 w-4" aria-hidden="true" />
                  </span>
                </button>
              }
            />
          );
        })}
      </ul>
      {(open.length > 1 || pageCount > 1) && (
        <div className={`${DIVIDER} -mx-2 flex flex-wrap items-center text-[13px]`}>
          {pageCount > 1 && (
            <>
              <button
                type="button"
                className={TEXT_CONTROL}
                disabled={current === 0}
                onClick={() => showPage(current - 1)}
              >
                {t("common.previous")}
              </button>
              <button
                type="button"
                className={TEXT_CONTROL}
                disabled={current === pageCount - 1}
                onClick={() => showPage(current + 1)}
              >
                {t("common.next")}
              </button>
            </>
          )}
          {open.length > 1 && (
            <button type="button" className={`ml-auto ${TEXT_CONTROL}`} onClick={dismissAll}>
              {t("settlementProgress.dismissAllFailures")}
            </button>
          )}
        </div>
      )}
    </>
  );
}

/**
 * Settle the funds of this wallet's notices when the refund, or another end,
 * changes the journal. The query reads the journal and the custody operation,
 * so a refund that commits both together updates it. It reads only the
 * database of this wallet; while another wallet's database is active, the
 * notices stay pending.
 */
function useRefundObservation(
  stored: Readonly<Record<string, OrderFailureNotice>>,
  scopeId: string,
) {
  const key = JSON.stringify(
    Object.values(stored)
      .filter((notice) => notice.scopeId === scopeId && !isFinalFunds(notice.funds))
      .map((notice) => notice.operationId)
      .sort(),
  );
  const observed = useLiveQuery(async () => {
    const read = orderFailureFundsReader(scopeId);
    return read === null
      ? {}
      : readOrderFailureFundsObservations(scopeId, JSON.parse(key) as string[], read);
  }, [scopeId, key]);
  useEffect(() => {
    if (observed !== undefined) useOrderFailureNotices.getState().settleFunds(observed);
  }, [observed]);
}

/** The failures of this wallet, with the dismissed ones that still hold their place. */
function visibleFailures(
  notices: Readonly<Record<string, OrderFailureNotice>>,
  scopeId: string,
  held: readonly string[],
): OrderFailureNotice[] {
  return Object.values(notices)
    .filter(
      (notice) =>
        notice.scopeId === scopeId &&
        (!notice.dismissed || held.includes(notice.operationId)) &&
        showsOrderFailure(notice),
    )
    .sort(
      (left, right) =>
        left.recordedAtMs - right.recordedAtMs || left.operationId.localeCompare(right.operationId),
    );
}

function ProgressPages({
  scope,
  live,
  onNavigate,
  canReadStatus,
}: {
  scope: SettlementProgressScope;
  live: RefObject<HTMLDivElement | null>;
  onNavigate?: (href: string) => void;
  canReadStatus: boolean;
}) {
  const { t } = useTranslation();
  const { scopeId } = scope;
  const [after, setAfter] = useState<CtfRangeOrderPreparationPageCursor>();
  const generation = JSON.stringify(after ?? null);
  const page = useLiveQuery(async () => {
    try {
      const result = await pageActiveCtfRangePreparations({
        scopeId,
        limit: 8,
        ...(after ? { after } : {}),
      });
      return {
        generation,
        unavailable: false,
        nextCursor: result.nextCursor,
        entries: result.preparations.map((record) => ({
          operationId: record.rangeOperationId,
          marketId: record.orderRouteId,
          side: record.side,
          tokenSide: record.tokenSide,
          lifecycleState: record.lifecycleState,
          orderId: record.capability?.orderId ?? null,
        })),
        refused: await refusedOperations(
          scopeId,
          result.preparations
            .filter((record) => isLocalCtfRangeOrderRefusal(record.lifecycleState))
            .map((record) => record.rangeOperationId),
        ),
        // Only a stopped order shows its funds in this list.
        locks: Object.fromEntries(
          result.preparations.flatMap((record) => {
            const lock = isLocalCtfRangeOrderRefusal(record.lifecycleState)
              ? ctfRangeOrderLock(record)
              : null;
            return lock === null ? [] : [[record.rangeOperationId, lock] as const];
          }),
        ),
      };
    } catch {
      return {
        generation,
        unavailable: true,
        nextCursor: null,
        entries: [],
        refused: NO_OPERATIONS,
        locks: NO_LOCKS,
      };
    }
  }, [scopeId, after]);
  const current = page?.generation === generation ? page : null;
  const visibleEntries = current?.entries ?? NO_ENTRIES;
  // Stable identities prevent journal-only revision changes from restarting reads.
  const key = JSON.stringify(visibleEntries);
  const entries = useMemo(() => visibleEntries, [key]);
  const progress = useSettlementProgress(entries, canReadStatus, scope);
  // A dismissed failure must not return as a trade in progress.
  const failures = useOrderFailureNotices((state) => state.notices);
  const { observations } = progress;
  const refused = current?.refused ?? NO_OPERATIONS;
  const inProgress = useMemo(
    () =>
      entries.flatMap((entry) => {
        if (failures[orderFailureNoticeKey(scopeId, entry.operationId)] !== undefined) return [];
        const display = settlementEntryDisplay(
          entry.lifecycleState,
          observations[entry.operationId],
          canReadStatus,
        );
        if (
          display.kind === "failed" ||
          (display.kind === "refusal" && refused.includes(entry.operationId))
        )
          return [];
        return [{ entry, display }];
      }),
    [entries, failures, scopeId, observations, canReadStatus, refused],
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const failureList = useTradeFailures(scopeId, heading, onNavigate);
  const { completed, loading, refresh } = progress;
  useAnnouncements(live, scopeId, failures, completed);
  const [card, setCard] = useState<HTMLElement | null>(null);
  const { inView, seenAtMs } = useCardView(card);
  const paging = current && (after !== undefined || current.nextCursor !== null);
  if (!failureList && !current?.unavailable && !inProgress.length && !completed.length && !paging)
    return null;
  const moving = inProgress.filter(
    ({ display }) => display.kind === "progress" && display.condition !== "signIn",
  );
  const failure = visibleFailures(failures, scopeId, []).at(-1);
  const ended = completed.at(-1) ?? failure;
  const newest: { entry: TradeRecord; display: TradeDisplay } | null =
    moving.at(-1) ??
    // The user saw the end of a trade while the card was in view.
    (ended === undefined || ended.recordedAtMs <= seenAtMs
      ? null
      : {
          entry: ended,
          display:
            "reason" in ended
              ? { kind: "failed", step: failedStepOf(ended), reason: ended.reason }
              : { kind: "complete" },
        });
  return (
    <>
      <section
        ref={setCard}
        className="mb-4 animate-enter-fade scroll-mt-20 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
        aria-labelledby={titleId}
      >
        <div className="flex h-9 items-center justify-between">
          <h2
            ref={heading}
            id={titleId}
            tabIndex={-1}
            className="font-medium text-slate-700 dark:text-slate-200"
          >
            {t("settlementProgress.title")}
          </h2>
          {canReadStatus && inProgress.some(({ display }) => display.kind === "progress") && (
            <button
              type="button"
              className={ICON_BUTTON}
              aria-label={t("settlementProgress.refresh")}
              disabled={loading}
              onClick={refresh}
            >
              <span className={ICON_MARK}>
                <RefreshCw
                  size={16}
                  aria-hidden
                  className={loading ? "motion-safe:animate-spin" : undefined}
                />
              </span>
            </button>
          )}
        </div>
        {failureList}
        {current?.unavailable && (
          <p className={`${DIVIDER} py-2`}>{t("settlementProgress.journalUnavailable")}</p>
        )}
        {inProgress.length > 0 && (
          <ul>
            {inProgress.map(({ entry, display }) => (
              <TradeEntry
                key={entry.operationId}
                entry={entry}
                display={display}
                refund={
                  display.kind === "refusal" && (
                    <RefundLine funds="pending" lock={current?.locks[entry.operationId] ?? null} />
                  )
                }
              />
            ))}
          </ul>
        )}
        {paging && (
          <div className={`${DIVIDER} flex gap-3 text-sm`}>
            {after && (
              <button type="button" className={TEXT_CONTROL} onClick={() => setAfter(undefined)}>
                {t("settlementProgress.first")}
              </button>
            )}
            {current.nextCursor && (
              <button
                type="button"
                className={TEXT_CONTROL}
                onClick={() => setAfter(current.nextCursor!)}
              >
                {t("common.next")}
              </button>
            )}
          </div>
        )}
        {completed.length > 0 && (
          <ul>
            {completed.map((entry) => (
              <TradeEntry key={entry.operationId} entry={entry} display={{ kind: "complete" }} />
            ))}
          </ul>
        )}
      </section>
      {!inView && newest !== null && (
        <TradePill
          side={tradeSide(t, newest.entry)}
          display={newest.display}
          more={Math.max(0, moving.length - 1)}
          onOpen={() => {
            card?.scrollIntoView({ behavior: "smooth" });
            heading.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

/** A failed alert read shows the neutral text; the alert itself still shows the refusal. */
async function refusedOperations(
  scopeId: string,
  operationIds: readonly string[],
): Promise<readonly string[]> {
  if (operationIds.length === 0) return NO_OPERATIONS;
  try {
    return [...(await readBrowserCtfRangeOrderRefusalOperations(scopeId, operationIds))].sort();
  } catch {
    return NO_OPERATIONS;
  }
}

type TradeRecord = OrderFailureNotice | SettlementProgressEntry;

/** What the trade buys or sells. */
function tradeSide(t: TFunction, entry: TradeRecord): string | null {
  if (!entry.side) return null;
  const name = splitMarketId(entry.marketId)?.outcomeName ?? entry.marketId;
  const complement = entry.tokenSide === "Complement";
  const outcome =
    binaryTradeOutcome(name, complement) ??
    (complement
      ? t("settlementProgress.notOutcome", { outcome: name })
      : (futuresSide(name) ?? name));
  return t(`settlementProgress.sideOutcome.${entry.side}`, { outcome });
}

function TradeEntry({
  entry,
  display,
  hidden,
  retry,
  dismiss,
  refund,
}: {
  entry: TradeRecord;
  display: TradeDisplay;
  hidden?: boolean;
  retry?: ReactNode;
  dismiss?: ReactNode;
  refund?: ReactNode;
}) {
  const { t } = useTranslation();
  const titles = useMarketTitles();
  const title = ("marketTitle" in entry ? entry.marketTitle : null) ?? titles.get(entry.marketId);
  const name = splitMarketId(entry.marketId)?.outcomeName ?? entry.marketId;
  const side = tradeSide(t, entry);
  return (
    <li
      aria-hidden={hidden || undefined}
      className={`${DIVIDER} grid grid-cols-[minmax(0,1fr)_28px] pb-3 pt-2.5 lg:grid-cols-[minmax(0,1fr)_26rem_28px] lg:gap-x-6 ${hidden ? "invisible" : ""}`}
    >
      <p
        className={`line-clamp-2 break-words lg:col-end-2 lg:block lg:truncate ${dismiss ? "" : "col-span-full"}`}
      >
        {side && <span className="mr-1.5 text-slate-500 dark:text-slate-400">{side}</span>}
        {((title && title !== name) || !side) && (
          <span className="font-medium">{title ?? name}</span>
        )}
      </p>
      <TradeSteps display={display} />
      <div className="col-span-full row-start-3 empty:hidden lg:col-end-2 lg:row-start-2">
        <TradeNote display={display} retry={retry} />
        {refund}
      </div>
      {dismiss}
    </li>
  );
}

function TradeNote({ display, retry }: { display: TradeDisplay; retry: ReactNode }) {
  const { t } = useTranslation();
  const base = "mt-2 flex items-start gap-1 text-xs lg:mt-1.5";
  switch (display.kind) {
    case "complete":
      return (
        <p className={`${base} font-medium text-emerald-700 dark:text-emerald-400`}>
          <CircleCheck size={14} aria-hidden className="animate-enter-pop" />
          {t("settlementProgress.completed")}
        </p>
      );
    case "refusal":
      return (
        <p className={`${base} font-semibold text-slate-700 dark:text-slate-300`}>
          {t("settlementProgress.ended")}
        </p>
      );
    case "failed":
      return (
        <div className="flex items-center justify-between gap-3 pt-2 lg:justify-start lg:gap-4 lg:pt-1.5">
          <p className="flex items-start gap-1 text-xs text-rose-700 dark:text-rose-400">
            <AlertCircle size={14} aria-hidden className="mt-px shrink-0" />
            <span>
              <strong className="font-semibold">{t("settlementProgress.failed")}</strong>{" "}
              <span>{orderFailureReasonText(t, display.reason)}</span>
            </span>
          </p>
          {retry}
        </div>
      );
    case "progress":
      if (display.condition === "normal") return null;
      if (display.condition === "slow")
        return (
          <p className={`${base} text-amber-700 dark:text-amber-400`}>
            {t("settlementProgress.slow")}
          </p>
        );
      return (
        <p className={`${base} text-slate-500 dark:text-slate-400`}>
          {t(
            display.condition === "unknown"
              ? "settlementProgress.statusUnknown"
              : "settlementProgress.signInForStatus",
          )}
        </p>
      );
  }
}

function useAnnouncements(
  live: RefObject<HTMLDivElement | null>,
  scopeId: string,
  notices: Readonly<Record<string, OrderFailureNotice>>,
  completed: readonly SettlementProgressEntry[],
) {
  const { t } = useTranslation();
  const titles = useMarketTitles();
  // Start from the hydrated wallet. A reload never replays existing notices.
  const previous = useRef({ notices, completed });
  useEffect(() => {
    const region = live.current;
    return () => region?.replaceChildren();
  }, [live]);
  useEffect(() => {
    const messages: string[] = [];
    for (const [key, notice] of Object.entries(notices)) {
      if (notice.scopeId !== scopeId || notice.dismissed || !showsOrderFailure(notice)) continue;
      const before = previous.current.notices[key];
      const market = marketLabel(notice.marketId, titles, notice.marketTitle);
      if (!before) messages.push(t("settlementProgress.announce.failed", { market }));
      else if (before.funds === "pending" && notice.funds === "refunded")
        messages.push(t("settlementProgress.announce.refunded", { market }));
    }
    for (const entry of completed) {
      if (!previous.current.completed.includes(entry))
        messages.push(
          t("settlementProgress.announce.complete", {
            market: marketLabel(entry.marketId, titles),
          }),
        );
    }
    previous.current = { notices, completed };
    if (messages.length) live.current?.replaceChildren(messages.join(" "));
  }, [notices, completed, live, scopeId, titles, t]);
}
