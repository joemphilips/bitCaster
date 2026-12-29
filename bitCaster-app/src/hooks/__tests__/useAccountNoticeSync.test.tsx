import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NDKPrivateKeySigner, type NDKSigner } from "@nostr-dev-kit/ndk";
import { getPublicKey } from "nostr-tools/pure";
import i18n from "@/i18n";
import { NotificationBell } from "@/components/shell/NotificationBell";
import { formatNotificationText } from "@/lib/notificationText";
import { getNdk } from "@/lib/nostr";
import { useNotificationsStore, type Notification } from "@/stores/notifications";
import { useSettingsStore } from "@/stores/settings";
import { readAccountNotices, useAccountNoticeSync } from "../useAccountNoticeSync";

// ADR-059 decision 7: the bell catch-up of the notices of the account. The fake answers like the REST contract.
vi.mock("@/hooks/useCtfRangeOrderLocks", () => ({ useCtfRangeOrderLocks: () => ({}) }));

const SIGNER_KEY = "11".repeat(32);
const SUBJECT = getPublicKey(new Uint8Array(32).fill(0x11));
const CREATED = "a".repeat(64);
const RESOLVED = "b".repeat(64);
const TITLES: Record<string, string> = { [CREATED]: "Title A", [RESOLVED]: "Title B" };
const CREATOR = "c".repeat(64);
const NOTICES = [
  {
    noticeId: `${CREATED}-created`,
    kind: "created",
    conditionId: CREATED,
    creatorPubkey: CREATOR,
    occurredAt: "2026-12-14T10:00:00Z",
  },
  {
    noticeId: `${RESOLVED}-resolved`,
    kind: "resolved",
    conditionId: RESOLVED,
    creatorPubkey: null,
    occurredAt: "2026-12-13T10:00:00Z",
  },
];
const ORDER: Notification = {
  id: "order-1-Filled",
  kind: "Filled",
  orderId: "order-1",
  marketId: `${CREATED}-Yes`,
  filledAmountSubunits: 1_000,
  remainingAmountSubunits: 0,
  unit: "sat",
  divisibility: 1_000,
  occurredAt: Date.parse("2026-12-15T00:00:00Z"),
  read: false,
  marketTitle: "Title A",
};

function engine(
  options: { catalogueDown?: boolean; holdNotices?: Promise<void>; notices?: object[] } = {},
) {
  const requests: Array<{ path: string; signed: boolean; ids?: string[] }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      // The public profile cache reads a relative path.
      const url = new URL(String(input), window.location.origin);
      const signed = new Headers(init.headers).get("authorization")?.startsWith("Nostr ") ?? false;
      const ids = url.searchParams.get("ids")?.split(",");
      requests.push({ path: url.pathname, signed, ...(ids ? { ids } : {}) });
      if (url.pathname === "/api/v1/account/notices") {
        await options.holdNotices;
        return Response.json({ notices: options.notices ?? NOTICES });
      }
      if (url.pathname === "/api/v1/nostr-profiles")
        return Response.json({
          profiles: url.searchParams
            .get("pubkeys")!
            .split(",")
            .map((pubkey) => ({ pubkey, name: pubkey === CREATOR ? "Carol" : "", picture: null })),
        });
      if (url.pathname === "/api/v1/markets/query" && !options.catalogueDown)
        return Response.json({
          markets: (ids ?? [])
            .filter((id) => id !== RESOLVED || url.searchParams.get("numeric") === "include")
            .map((conditionId) => ({ conditionId, title: TITLES[conditionId] })),
          nextCursor: null,
        });
      return Response.json({ code: "unavailable" }, { status: 503 });
    }),
  );
  return { requests };
}

const texts = () =>
  useNotificationsStore.getState().items.map((n) => formatNotificationText(n, i18n.t));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  useNotificationsStore.setState({ items: [], accountNotices: null });
});

afterEach(() => {
  getNdk().signer = undefined;
  vi.unstubAllGlobals();
});

describe("readAccountNotices", () => {
  it("adds one bell notice for each notice identity, by time, and opens its market", async () => {
    const fake = engine();
    useNotificationsStore.getState().add(ORDER);
    const signer = new NDKPrivateKeySigner(SIGNER_KEY);
    getNdk().signer = signer;

    await readAccountNotices(signer);
    await readAccountNotices(signer);

    expect(useNotificationsStore.getState().items.map(({ id }) => id)).toEqual([
      ORDER.id,
      `${CREATED}-created`,
      `${RESOLVED}-resolved`,
    ]);
    // The titles and the creator names are read once, for the new notices only.
    expect(fake.requests).toEqual([
      { path: "/api/v1/account/notices", signed: true },
      { path: "/api/v1/markets/query", signed: false, ids: [CREATED, RESOLVED] },
      { path: "/api/v1/nostr-profiles", signed: false },
      { path: "/api/v1/account/notices", signed: true },
    ]);
    const navigate = vi.fn();
    render(<NotificationBell onNavigate={navigate} />);
    fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
    expect(screen.getByText("Resolved: Title B")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Carol created “Title A”"));
    expect(navigate).toHaveBeenCalledWith(`/markets/${CREATED}`);
  });

  it("says that a Futures market ended and that the next one opened", async () => {
    const notice = (id: string, kind: string, slot: string, facts: object = {}) => ({
      noticeId: `${id.repeat(64)}-${kind}`,
      kind,
      conditionId: id.repeat(64),
      feed: "usd1",
      slot,
      occurredAt: `2026-12-1${id}T10:00:00Z`,
      ...facts,
    });
    const end = new Date(new Date().getFullYear() + 1, 0, 8, 12);
    const fake = engine({
      notices: [
        notice("6", "successor", "n10", { previousEndsAt: end.toISOString() }),
        notice("5", "successor", "n20", { previousEndsAt: null }),
        notice("4", "successor", "w202706251500", { previousEndsAt: "2026-12-14T10:00:01Z" }),
        notice("3", "ended", "n10", { reason: "knock-out" }),
        notice("2", "ended", "n20", { reason: "end-date" }),
        notice("1", "ended", "w202703261500", { reason: null }),
      ],
    });
    const signer = new NDKPrivateKeySigner(SIGNER_KEY);
    getNdk().signer = signer;

    await readAccountNotices(signer);

    expect(texts()).toEqual([
      "US dollar 10x ends Jan 8, 12:00 PM. Positions can now move to the next market.",
      "The next US dollar 5x market opened",
      "The next US dollar 1x market opened",
      "US dollar 10x ended early",
      "US dollar 5x ended",
      "US dollar 1x ended",
    ]);
    // The asset and the range name the market. No list read is needed.
    expect(fake.requests.map(({ path }) => path)).toEqual(["/api/v1/account/notices"]);
    const navigate = vi.fn();
    render(<NotificationBell onNavigate={navigate} />);
    fireEvent.click(screen.getByRole("button", { name: "Notifications" }));
    fireEvent.click(screen.getByText("The next US dollar 1x market opened"));
    expect(navigate).toHaveBeenCalledWith(`/markets/${"4".repeat(64)}`);
  });

  it("names the creator only when the name is known", () => {
    const created: Notification = {
      ...ORDER,
      id: `${CREATED}-created`,
      kind: "market_created",
      orderId: "",
      marketId: CREATED,
    };
    expect(formatNotificationText(created, i18n.t)).toBe("A user you follow created “Title A”");
    expect(formatNotificationText({ ...created, creatorName: "Carol" }, i18n.t)).toBe(
      "Carol created “Title A”",
    );
    expect(
      formatNotificationText({ ...created, creatorName: "Carol", marketTitle: undefined }, i18n.t),
    ).toBe("A user you follow created a market");
  });

  it("does not add a cleared notice again and shows the plain text without a title", async () => {
    engine({ catalogueDown: true });
    const signer = new NDKPrivateKeySigner(SIGNER_KEY);
    getNdk().signer = signer;

    await readAccountNotices(signer);
    expect(texts()).toEqual(["A user you follow created a market", "A bookmarked market resolved"]);
    useNotificationsStore.getState().clear();
    await readAccountNotices(signer);

    expect(useNotificationsStore.getState().items).toEqual([]);
    expect(useNotificationsStore.getState().accountNotices).toEqual({
      subject: SUBJECT,
      ids: NOTICES.map(({ noticeId }) => noticeId),
    });
  });

  it("adds nothing when the signer leaves during the read", async () => {
    let release!: () => void;
    engine({ holdNotices: new Promise((resolve) => (release = resolve)) });
    const signer = new NDKPrivateKeySigner(SIGNER_KEY);
    getNdk().signer = signer;

    const read = readAccountNotices(signer);
    getNdk().signer = undefined;
    release();
    await read;

    expect(useNotificationsStore.getState().items).toEqual([]);
  });
});

describe("useAccountNoticeSync", () => {
  it("reads at login and when the tab becomes visible, and stops at logout", () => {
    const read = vi.fn(async (_signer: NDKSigner, _signal?: AbortSignal) => {});
    const signer = new NDKPrivateKeySigner(SIGNER_KEY);
    getNdk().signer = signer;
    useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: SUBJECT });

    renderHook(() => useAccountNoticeSync(read));
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => useSettingsStore.setState({ signerConnectionStatus: "disconnected" }));
    act(() => document.dispatchEvent(new Event("visibilitychange")));

    expect(read.mock.calls.map(([called]) => called)).toEqual([signer, signer]);
    expect(read.mock.calls[0]![1]!.aborted).toBe(true);
  });
});
