import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Loader2, Pin, Send } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  MARKET_CHAT_TEXT_MAX_CODE_POINTS,
  MarketChatError,
  MarketChatScoreNotPurchased,
  MarketChatSendFailed,
  createMarketChatDraft,
  mergeMarketChatTimeline,
  sendMarketChatMessageWithScorePurchase,
  validateMarketChatText,
  type MarketChatDraft,
  type MarketChatMessage,
  type MarketChatRoomView,
  type MarketChatScorePurchase,
  type MarketChatTimelineEntry,
} from "@bitcaster/client-sdk/marketChat";
import { formatMarketSubunits } from "@bitcaster/client-sdk/marketUnits";
import { assertNever } from "@/lib/enumDiscipline";
import { useMarketChatRoom } from "@/lib/marketChatRoom";
import { commentAuthorFallbackName, createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import {
  ensureParticipationScoreForNextMatch,
  reconcileParticipationScorePayment,
} from "@/lib/participationScorePayment";
import { mintHost } from "@/lib/mints";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { InsufficientBalanceModal } from "@/components/shared/InsufficientBalanceModal";
import { ParticipationScoreHelp } from "@/components/shared/ParticipationScoreHelp";
import type { Comment } from "@/types/market-detail";
import {
  chatMessageModeration,
  commentModeration,
  useChatModerationMenu,
  useChatOperator,
  type ChatModerationItem,
} from "./ChatModeration";
import { ChatLog } from "./ChatLog";
import { CommentAuthor } from "./CommentAuthor";
import type { SuperChatOutcomes } from "./commentTradePresentation";
import {
  SUPER_CHAT_ROW,
  SuperChatAmount,
  SuperChatDirectionBadge,
  superChatLook,
  superChatStyle,
  toMarketComment,
} from "./SuperChat";
import { TopUpOverlay } from "./TopUpOverlay";
import { ChatShown } from "./chatShown";

const EMPTY_ROOM: MarketChatRoomView = {
  messages: [],
  pins: [],
  hiddenMessageIds: new Set(),
  operatorSubjects: [],
};

interface MarketChatPanelProps {
  conditionId: string;
  /** Recent comments with a confirmed fill. */
  superChats: readonly Comment[];
  outcomes: SuperChatOutcomes;
  walletReady: () => boolean;
  /** Opens the wallet chooser. A rejection carries a message for the user. */
  onWalletRequired: () => Promise<void> | void;
}

/** The Score purchase did not finish after a payment started. */
class ChatScorePurchaseFailed extends Error {
  constructor(cause: unknown) {
    super("The chat Score purchase did not finish.", { cause });
  }
}

/** The Score that the wallet cannot pay, as the order form's Score top-up states it. */
interface ScoreShortfall {
  requiredSats: number;
  balanceSats: number | null;
  recoveryUnavailable: boolean;
}

interface ScoreTopUp extends ScoreShortfall {
  /** The order form's flow: the shortfall dialog first, then the wallet top-up. */
  stage: "shortfall" | "top-up";
  /** True after a top-up or a Retry: the purchase checks the wallet again. */
  settle: (completed: boolean) => void;
}

/** Open the Score top-up and wait for it. An abort closes it, and it never opens after an abort. */
function waitForScoreTopUp(
  shortfall: ScoreShortfall,
  show: (topUp: ScoreTopUp | null) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      show(null);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    show({
      ...shortfall,
      stage: "shortfall",
      settle: (completed) => {
        signal?.removeEventListener("abort", onAbort);
        show(null);
        if (completed) resolve();
        else reject(new Error("The Score top-up was cancelled."));
      },
    });
  });
}

/** The engine takes a Score payment only in the ecash of the mint that all markets use. */
class OtherMintSelected extends Error {}

/**
 * Buy exactly the missing Score from wallet proofs, with the order form's
 * durable delivery. When the wallet cannot pay, the order form's Score
 * shortfall dialog and then its top-up open; after a top-up or a Retry, the
 * purchase tries again. A failure before any payment starts throws
 * `MarketChatScoreNotPurchased`, so a retry of the draft can still buy.
 */
function useChatScorePurchase() {
  const { t } = useTranslation();
  const [topUp, setTopUp] = useState<ScoreTopUp | null>(null);
  const purchase = useCallback<MarketChatScorePurchase>(
    async ({ mode, minimumScore, neededScore }, signal) => {
      const mintUrl = useWalletStore.getState().activeMintUrl;
      if (mode === "reconcile") {
        // The draft already started a payment. Finish it; never pay again.
        if (!(await reconcileParticipationScorePayment({ mintUrl }))) {
          throw new Error("No earlier Score payment was credited.");
        }
        return;
      }
      let paymentStarted = false;
      try {
        if (mintUrl !== DEFAULT_MINT_URL) throw new OtherMintSelected();
        for (;;) {
          const result = await ensureParticipationScoreForNextMatch({
            mintUrl,
            requiredScore: minimumScore,
            exactMaxScore: neededScore,
            signal,
            onPaymentStart: () => {
              paymentStarted = true;
            },
          });
          if (result.kind !== "needs-regular-top-up") return;
          // The wallet was short before the delivery selected any proof.
          paymentStarted = false;
          const shortfall = {
            requiredSats: result.requiredSats,
            balanceSats: result.balanceSats,
            recoveryUnavailable: result.recoveryStatus === "unavailable",
          };
          await waitForScoreTopUp(shortfall, setTopUp, signal);
        }
      } catch (error) {
        throw paymentStarted
          ? new ChatScorePurchaseFailed(error)
          : new MarketChatScoreNotPurchased(error);
      }
    },
    [],
  );
  if (topUp === null) return { purchase, overlay: null };
  const formatScore = (sats: number) => formatMarketSubunits(Math.round(sats * 1_000), "sat");
  if (topUp.stage === "shortfall") {
    const overlay = (
      <InsufficientBalanceModal
        balance={topUp.balanceSats}
        required={topUp.requiredSats}
        title={t("insufficientBalance.scoreTitle")}
        titleHelp={<ParticipationScoreHelp />}
        requiredDescription={t("insufficientBalance.scoreNeeds")}
        formatAmount={formatScore}
        recoveryUnavailable={topUp.recoveryUnavailable}
        onRetry={topUp.recoveryUnavailable ? () => topUp.settle(true) : undefined}
        onCancel={() => topUp.settle(false)}
        onTopUp={() => setTopUp({ ...topUp, stage: "top-up" })}
      />
    );
    return { purchase, overlay };
  }
  const deficitSats = Math.max(topUp.requiredSats - (topUp.balanceSats ?? 0), 0);
  const overlay = (
    <TopUpOverlay
      deficit={Math.round(deficitSats * 1_000)}
      baseAsset="sat"
      proofUnit="msat"
      minimumErrorDescription={t("topUp.scoreMinimumError", { amount: formatScore(deficitSats) })}
      minimumErrorHelp={<ParticipationScoreHelp />}
      onSuccess={() => topUp.settle(true)}
      onCancel={() => topUp.settle(false)}
    />
  );
  return { purchase, overlay };
}

function sendFailureMessage(error: unknown, t: TFunction): string {
  const cause = error instanceof MarketChatSendFailed ? error.cause : error;
  if (cause instanceof MarketChatScoreNotPurchased && cause.cause instanceof OtherMintSelected) {
    return t("wallet.otherMintSelected", { mint: mintHost(DEFAULT_MINT_URL) });
  }
  if (cause instanceof ChatScorePurchaseFailed || cause instanceof MarketChatScoreNotPurchased) {
    return t("chat.scorePurchaseFailed");
  }
  if (!(cause instanceof MarketChatError)) return t("chat.sendFailed");
  const refusal = cause.refusal;
  switch (refusal.kind) {
    case "score-required":
      return t("chat.scoreStillRequired");
    case "rate-limited":
      return refusal.retryAfterSeconds === null
        ? t("chat.rateLimitedSoon")
        : t("chat.rateLimited", { count: refusal.retryAfterSeconds });
    case "muted":
      return t("chat.muted");
    case "invalid-request":
      return t("chat.invalid");
    case "not-found":
      return t("chat.unavailable");
    case "operator-required":
    case "stale-mutation":
    case "pin-limit":
      return t("chat.sendFailed");
    default:
      return assertNever(refusal);
  }
}

function timelineKey(entry: MarketChatTimelineEntry): string {
  return entry.kind === "message" ? `m-${entry.message.messageId}` : `s-${entry.comment.commentId}`;
}

function ChatMessageRow({
  message,
  moderation,
}: {
  message: MarketChatMessage;
  moderation: ChatModerationItem[] | null;
}) {
  const { t } = useTranslation();
  const menu = useChatModerationMenu(moderation);
  return (
    <div data-testid="market-chat-message" className="min-w-0 flex-1 py-1">
      <CommentAuthor
        compact
        userId={message.authorSubject}
        fallbackName={commentAuthorFallbackName(message.authorSubject)}
        badge={
          <>
            {message.operatorBadge && (
              <span className="shrink-0 rounded bg-blue-600 px-1.5 text-[10px] font-semibold leading-4 text-white">
                {t("chat.operator")}
              </span>
            )}
            {menu.trigger}
          </>
        }
      >
        <p
          data-user-content
          className="break-words text-sm text-slate-700 [overflow-wrap:anywhere] dark:text-slate-200"
        >
          {message.text}
        </p>
        {menu.actions}
      </CommentAuthor>
    </div>
  );
}

export function MarketChatPanel({
  conditionId,
  superChats,
  outcomes,
  walletReady,
  onWalletRequired,
}: MarketChatPanelProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const errorId = useId();
  const room = useMarketChatRoom(conditionId);
  const view = room.view ?? EMPTY_ROOM;
  const operator = useChatOperator(room.view);
  const timeline = useMemo(
    () => mergeMarketChatTimeline(superChats.map(toMarketComment), view),
    [superChats, view],
  );

  const { purchase, overlay } = useChatScorePurchase();
  // A shortfall of a hidden chat waits. Its dialog opens when the chat shows again.
  const shown = useContext(ChatShown);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  // State renders too late to stop a second submit in the same tick.
  const sendingRef = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [rateLimitNotice, setRateLimitNotice] = useState<string | null>(null);
  // A retry of the same text sends the same draft: the room adds it once, and
  // a draft that already bought Score never buys again.
  const draftRef = useRef<MarketChatDraft | null>(null);
  const sendAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => sendAbortRef.current?.abort(), []);
  const trimmed = text.trim();
  const problem = validateMarketChatText(trimmed);
  const textError =
    problem === null || problem.kind === "blank"
      ? null
      : problem.kind === "too-long"
        ? t("chat.tooLong", { limit: MARKET_CHAT_TEXT_MAX_CODE_POINTS, length: problem.length })
        : t("chat.invalid");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sendingRef.current || problem !== null) return;
    sendingRef.current = true;
    const controller = new AbortController();
    sendAbortRef.current = controller;
    setSending(true);
    setSendError(null);
    try {
      if (!walletReady()) {
        try {
          await onWalletRequired();
        } catch (error) {
          setSendError(error instanceof Error ? error.message : t("chat.sendFailed"));
        }
        return;
      }
      const draft =
        draftRef.current?.text === trimmed ? draftRef.current : createMarketChatDraft(trimmed);
      draftRef.current = draft;
      try {
        await sendMarketChatMessageWithScorePurchase(
          createAuthenticatedBrowserEngineClient(),
          conditionId,
          draft,
          purchase,
          {
            signal: controller.signal,
            onRateLimitWait: (seconds) =>
              setRateLimitNotice(t("chat.rateLimited", { count: seconds })),
          },
        );
        if (controller.signal.aborted) return;
        draftRef.current = null;
        setText("");
      } catch (error) {
        if (error instanceof MarketChatSendFailed) draftRef.current = error.draft;
        if (!controller.signal.aborted) setSendError(sendFailureMessage(error, t));
      }
    } finally {
      sendingRef.current = false;
      if (!controller.signal.aborted) {
        setSending(false);
        setRateLimitNotice(null);
      }
    }
  };

  // A phone gives the chat a fixed height. On desktop, the chat fills the rest
  // of the sticky column under Trade (see MarketDetail).
  return (
    <section
      aria-labelledby={titleId}
      data-testid="market-chat-panel"
      className="flex h-[28rem] flex-col rounded-2xl border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-800 lg:h-auto lg:min-h-[20rem] lg:flex-1"
    >
      <h3
        id={titleId}
        className="border-b border-slate-200 px-4 py-3 text-sm font-semibold text-slate-900 dark:border-slate-700 dark:text-white"
      >
        {t("chat.title")}
      </h3>
      {view.pins.length > 0 && (
        <ul
          aria-label={t("chat.pinned")}
          className="max-h-24 shrink-0 overflow-y-auto border-b border-slate-200 bg-slate-50 px-3 py-1 dark:border-slate-700 dark:bg-slate-900/40"
        >
          {view.pins.map((pin) => (
            <li key={pin.messageId} className="flex items-start gap-2">
              <Pin aria-hidden="true" className="mt-2 h-3.5 w-3.5 shrink-0 text-amber-500" />
              <ChatMessageRow
                message={pin}
                moderation={
                  operator ? chatMessageModeration(conditionId, pin, true, operator) : null
                }
              />
            </li>
          ))}
        </ul>
      )}
      <ChatLog
        entries={timeline}
        entryKey={timelineKey}
        label={t("chat.title")}
        renderEntry={(entry) =>
          entry.kind === "message" ? (
            <ChatMessageRow
              message={entry.message}
              moderation={
                operator
                  ? chatMessageModeration(conditionId, entry.message, entry.pinned, operator)
                  : null
              }
            />
          ) : (
            <SuperChatRow
              comment={entry.comment}
              outcomes={outcomes}
              moderation={operator ? commentModeration(conditionId, entry.comment.commentId) : null}
            />
          )
        }
        empty={
          (room.unavailable || room.view !== null) && (
            <p className="py-8 text-center text-sm text-slate-400 dark:text-slate-500">
              {room.unavailable ? t("chat.unavailable") : t("chat.empty")}
            </p>
          )
        }
      />
      <form
        onSubmit={(event) => void submit(event)}
        className="shrink-0 border-t border-slate-200 p-3 dark:border-slate-700"
      >
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={text}
            readOnly={sending}
            onChange={(event) => setText(event.target.value)}
            aria-label={t("chat.messageLabel")}
            placeholder={t("chat.placeholder")}
            aria-invalid={textError ? "true" : "false"}
            aria-describedby={textError ? errorId : undefined}
            // Focus scrolls the input, not the form, into view. The margin keeps the
            // focused input above the market actions. Without that bar it keeps the room
            // of the phone's floating navigation.
            className={`min-w-0 flex-1 scroll-mb-[calc(var(--page-actions-space,var(--shell-nav-space))+0.5rem)] rounded-lg border lg:scroll-mb-0 bg-slate-50 px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:bg-slate-900 dark:text-white dark:placeholder:text-slate-500 ${
              textError ? "border-red-400" : "border-slate-200 dark:border-slate-700"
            }`}
          />
          <button
            type="submit"
            aria-label={t("common.send")}
            disabled={sending || problem !== null}
            className="shrink-0 rounded-lg bg-blue-600 p-2 text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300 dark:disabled:bg-slate-700"
          >
            {sending ? (
              <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />
            ) : (
              <Send aria-hidden="true" className="h-4 w-4" />
            )}
          </button>
        </div>
        {textError ? (
          <p id={errorId} role="alert" className="mt-1 text-xs text-red-500 dark:text-red-400">
            {textError}
          </p>
        ) : sendError ? (
          <p
            role="alert"
            data-testid="market-chat-send-error"
            className="mt-1 select-text text-xs text-red-500 dark:text-red-400"
          >
            {sendError}
          </p>
        ) : (
          rateLimitNotice && (
            <p role="status" className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {rateLimitNotice}
            </p>
          )
        )}
      </form>
      {shown && overlay}
    </section>
  );
}

function SuperChatRow({
  comment,
  outcomes,
  moderation,
}: {
  comment: Parameters<typeof superChatLook>[0];
  outcomes: SuperChatOutcomes;
  moderation: ChatModerationItem[] | null;
}) {
  const look = superChatLook(comment, outcomes);
  const menu = useChatModerationMenu(moderation);
  return (
    <div
      data-testid="market-chat-super-chat"
      data-super-chat-tier={look.tier ?? undefined}
      className={`${SUPER_CHAT_ROW} px-2 py-1.5`}
      style={superChatStyle(look)}
    >
      <CommentAuthor
        compact
        userId={comment.authorPubkey}
        fallbackName={commentAuthorFallbackName(comment.authorPubkey)}
        badge={
          <>
            <SuperChatAmount look={look} />
            <SuperChatDirectionBadge look={look} />
            {menu.trigger}
          </>
        }
      >
        <p
          data-user-content
          className="break-words text-sm text-slate-900 [overflow-wrap:anywhere] dark:text-white"
        >
          {comment.content}
        </p>
        {menu.actions}
      </CommentAuthor>
    </div>
  );
}
