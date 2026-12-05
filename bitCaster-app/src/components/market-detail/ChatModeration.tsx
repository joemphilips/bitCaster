import { useId, useRef, useState, type ReactNode } from "react";
import { Ellipsis, EyeOff, Pin, PinOff, VolumeX, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import {
  MarketChatError,
  isMarketChatOperator,
  nip98AccountSubject,
  type MarketChatMessage,
  type MarketChatRoomView,
} from "@bitcaster/client-sdk/marketChat";
import { assertNever } from "@/lib/enumDiscipline";
import { useConnectedSignerPubkey } from "@/hooks/useConnectedSignerPubkey";
import { createAuthenticatedBrowserEngineClient } from "@/lib/markets";
import { useToastStore } from "@/stores/toast";

type ChatModerationAction = "hide" | "pin" | "unpin" | "mute";

/** One operator action. The engine client signs each request with NIP-98. */
export interface ChatModerationItem {
  action: ChatModerationAction;
  run: (client: BitcasterEngineClient) => Promise<void>;
}

const ACTION_LOOK: Record<ChatModerationAction, { icon: LucideIcon; label: string }> = {
  hide: { icon: EyeOff, label: "chat.moderation.hide" },
  pin: { icon: Pin, label: "chat.moderation.pin" },
  unpin: { icon: PinOff, label: "chat.moderation.unpin" },
  mute: { icon: VolumeX, label: "chat.moderation.mute" },
};

/**
 * The signed-in subject when the operator list of the room read has it, else
 * null. The list only selects the controls; the server authorizes each request.
 */
export function useChatOperator(
  room: Pick<MarketChatRoomView, "operatorSubjects"> | null,
): string | null {
  // The connected signer signs the NIP-98 requests, also without a relay profile.
  const signer = useConnectedSignerPubkey();
  return room !== null && isMarketChatOperator(room, signer) ? nip98AccountSubject(signer) : null;
}

/** Hide, pin or unpin as the pin state selects, and mute an author who is not `operator`. */
export function chatMessageModeration(
  conditionId: string,
  { messageId, authorSubject }: MarketChatMessage,
  pinned: boolean,
  operator: string,
): ChatModerationItem[] {
  const items: ChatModerationItem[] = [
    { action: "hide", run: (client) => client.hideMarketChatMessage(conditionId, messageId) },
    pinned
      ? { action: "unpin", run: (client) => client.unpinMarketChatMessage(conditionId, messageId) }
      : { action: "pin", run: (client) => client.pinMarketChatMessage(conditionId, messageId) },
  ];
  if (authorSubject !== operator) {
    items.push({
      action: "mute",
      run: (client) => client.changeMarketChatMute(authorSubject, true),
    });
  }
  return items;
}

/** A super chat is a comment, so the operator can only hide it. */
export function commentModeration(conditionId: string, commentId: string): ChatModerationItem[] {
  return [{ action: "hide", run: (client) => client.hideMarketComment(conditionId, commentId) }];
}

function refusalMessage(error: unknown, t: TFunction): string {
  if (!(error instanceof MarketChatError)) return t("chat.moderation.failed");
  const refusal = error.refusal;
  switch (refusal.kind) {
    case "operator-required":
      return t("chat.moderation.operatorRequired");
    case "stale-mutation":
      return t("chat.moderation.stale");
    case "pin-limit":
      return t("chat.moderation.pinLimit");
    case "score-required":
    case "rate-limited":
    case "muted":
    case "invalid-request":
    case "not-found":
      return t("chat.moderation.failed");
    default:
      return assertNever(refusal);
  }
}

const ACTION_CLASS =
  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-600 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white";

/**
 * A compact operator menu. Put `trigger` on the name line and `actions`
 * below the text. Mute asks for one confirmation. The view changes only
 * from the server; a refusal shows an error toast.
 */
export function useChatModerationMenu(items: readonly ChatModerationItem[] | null): {
  trigger: ReactNode;
  actions: ReactNode;
} {
  const { t } = useTranslation();
  const actionsId = useId();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<ChatModerationItem | null>(null);
  const [busy, setBusy] = useState(false);
  // State renders too late to stop a second click in the same tick.
  const pending = useRef(false);
  if (items === null) return { trigger: null, actions: null };

  const close = () => {
    setOpen(false);
    setConfirming(null);
  };
  const run = async (item: ChatModerationItem) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await item.run(createAuthenticatedBrowserEngineClient());
    } catch (error) {
      useToastStore.getState().addToast({ type: "error", message: refusalMessage(error, t) });
    } finally {
      pending.current = false;
      setBusy(false);
      close();
    }
  };

  const trigger = (
    <button
      type="button"
      aria-label={t("chat.moderation.menu")}
      aria-expanded={open}
      aria-controls={open ? actionsId : undefined}
      onClick={() => (open ? close() : setOpen(true))}
      className="ml-auto shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-700 dark:hover:text-white"
    >
      <Ellipsis aria-hidden="true" className="h-4 w-4" />
    </button>
  );
  const actions = open && (
    <div
      id={actionsId}
      role="group"
      aria-label={t("chat.moderation.menu")}
      className="mt-1 flex flex-wrap items-center gap-1 text-xs"
    >
      {confirming ? (
        <>
          <span className="text-slate-700 dark:text-slate-200">
            {t("chat.moderation.muteConfirm")}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run(confirming)}
            className="rounded bg-red-600 px-1.5 py-0.5 font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            {t("chat.moderation.mute")}
          </button>
          <button type="button" disabled={busy} onClick={close} className={ACTION_CLASS}>
            {t("common.cancel")}
          </button>
        </>
      ) : (
        items.map((item) => {
          const { icon: Icon, label } = ACTION_LOOK[item.action];
          return (
            <button
              key={item.action}
              type="button"
              disabled={busy}
              onClick={() => (item.action === "mute" ? setConfirming(item) : void run(item))}
              className={ACTION_CLASS}
            >
              <Icon aria-hidden="true" className="h-3.5 w-3.5" />
              {t(label)}
            </button>
          );
        })
      )}
    </div>
  );
  return { trigger, actions };
}
