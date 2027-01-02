import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { I18nextProvider } from "react-i18next";
import i18n from "@/i18n";
import { MarketOracle } from "../MarketOracle";
import { ToastContainer } from "@/components/ui/Toast";
import { useToastStore } from "@/stores/toast";
import type { NumericMarketDetail, YesNoMarketDetail } from "@/types/market-detail";
import { fetchPublicNostrProfile } from "@/lib/nostr";
import { defaultProfileIconSource } from "@/test/defaultProfileIcon";
import { creatorPubkey, makeYesNoMarket as makeMarket, oraclePubkey } from "./yesNoMarketFixture";

vi.mock("@/lib/nostr", () => ({
  fetchPublicNostrProfile: vi.fn().mockResolvedValue(null),
}));

const oracleNpub = nip19.npubEncode(oraclePubkey);
const shortOracleNpub = `${oracleNpub.slice(0, 12)}...${oracleNpub.slice(-8)}`;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface NavigatorMutable {
  clipboard?: { writeText: (text: string) => Promise<void> };
}

describe("MarketOracle", () => {
  let originalClipboard: NavigatorMutable["clipboard"];

  beforeEach(() => {
    vi.mocked(fetchPublicNostrProfile).mockClear();
    originalClipboard = (navigator as unknown as NavigatorMutable).clipboard;
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    if (originalClipboard === undefined) {
      delete (navigator as unknown as NavigatorMutable).clipboard;
    } else {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
        writable: true,
      });
    }
  });

  function renderOracle(market: YesNoMarketDetail | NumericMarketDetail) {
    return render(
      <MemoryRouter>
        <MarketOracle market={market} />
        <ToastContainer />
      </MemoryRouter>,
    );
  }

  it("names the row and shows the short Nostr ID of an oracle without a profile", async () => {
    renderOracle(makeMarket());

    expect(screen.getByText("Oracle")).toBeInTheDocument();
    expect(
      await screen.findByText(shortOracleNpub, { selector: "p.font-mono" }),
    ).toBeInTheDocument();
  });

  it("keeps the npub when the profile service has no name or picture", async () => {
    vi.mocked(fetchPublicNostrProfile).mockResolvedValueOnce({
      pubkey: oraclePubkey,
      displayName: "",
      avatar: "",
    });
    renderOracle(makeMarket());
    expect(screen.queryByText("Identity unknown")).toBeNull();
    expect(await screen.findByText("Identity unknown")).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveTextContent(shortOracleNpub);
  });

  it("renders unavailable Nostr profile state and copies the full npub", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
      writable: true,
    });
    renderOracle(makeMarket());

    expect(await screen.findByText("Identity unknown")).toBeInTheDocument();
    expect(screen.getByText(shortOracleNpub)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy oracle Nostr ID" }));

    expect(writeText).toHaveBeenCalledWith(oracleNpub);
    expect(await screen.findByRole("status")).toHaveTextContent("Oracle Nostr ID copied.");
  });

  it("names our oracle in a numeric market, which has no Nostr profile", async () => {
    const market = { ...makeMarket(), type: "numeric" } as unknown as NumericMarketDetail;
    renderOracle(market);

    await waitFor(() => expect(fetchPublicNostrProfile).toHaveBeenCalled());
    expect(await screen.findByText("bitCaster")).toBeInTheDocument();
    expect(screen.queryByText("Identity unknown")).not.toBeInTheDocument();
    expect(screen.queryByText(shortOracleNpub)).not.toBeInTheDocument();
    // Our mark stands in place of the icon that is generated from a key.
    expect(screen.getByTestId("oracle-bitcaster-mark")).toBeInTheDocument();
    expect(screen.queryByTestId("default-profile-icon")).not.toBeInTheDocument();
  });

  it("keeps the generated icon for the oracle of a market that a user created", async () => {
    renderOracle(makeMarket());

    expect(await screen.findByTestId("default-profile-icon")).toBeInTheDocument();
    expect(screen.queryByTestId("oracle-bitcaster-mark")).not.toBeInTheDocument();
  });

  it("reports success only after the oracle clipboard write completes", async () => {
    const user = userEvent.setup();
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(() => pending) },
    });
    renderOracle(makeMarket());
    await user.click(screen.getByRole("button", { name: "Copy oracle Nostr ID" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(async () => {
      complete();
      await pending;
    });
    expect(screen.getByRole("status")).toHaveTextContent("Oracle Nostr ID copied.");
  });

  it.each(["rejected", "unavailable"])(
    "reports an oracle copy failure when clipboard is %s",
    async (state) => {
      const user = userEvent.setup();
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value:
          state === "unavailable"
            ? undefined
            : { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      });
      renderOracle(makeMarket());
      await user.click(screen.getByRole("button", { name: "Copy oracle Nostr ID" }));
      expect(await screen.findByRole("status")).toHaveTextContent(
        "Could not copy the oracle Nostr ID.",
      );
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({
          type: "error",
          message: "Could not copy the oracle Nostr ID.",
        }),
      ]);
    },
  );

  it("announces the oracle copy result in Japanese", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <MemoryRouter>
          <MarketOracle market={makeMarket()} />
          <ToastContainer />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await user.click(screen.getByRole("button", { name: "オラクルのNostr IDをコピー" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "オラクルのNostr IDをコピーしました。",
    );
  });

  it("does not render a copy button when the detail has no announcement signer", () => {
    renderOracle(makeMarket({ oraclePubkey: undefined }));

    expect(screen.getByText("Oracle Nostr ID unavailable")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Without the oracle Nostr ID, you cannot verify the outcome signature here.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy oracle Nostr ID" })).not.toBeInTheDocument();
  });

  it("labels a missing oracle Nostr ID in Japanese", () => {
    render(
      <I18nextProvider i18n={i18n.cloneInstance({ lng: "ja" })}>
        <MemoryRouter>
          <MarketOracle market={makeMarket({ oraclePubkey: undefined })} />
        </MemoryRouter>
      </I18nextProvider>,
    );

    expect(screen.getByText("オラクルのNostr IDを利用できません")).toBeInTheDocument();
  });

  it("links the oracle to its profile page and keeps the copy button outside the link", async () => {
    renderOracle(makeMarket());

    const link = await screen.findByRole("link", {
      name: new RegExp(escapeRegExp(shortOracleNpub)),
    });
    expect(link).toHaveAttribute("href", `/user/${oracleNpub}`);
    expect(link).toHaveAttribute("title", "Open the oracle's profile");
    expect(link).not.toContainElement(screen.getByRole("button", { name: "Copy oracle Nostr ID" }));
  });

  it("shows the announcement signer and not the market creator", async () => {
    renderOracle(makeMarket());

    const link = await screen.findByRole("link", {
      name: new RegExp(escapeRegExp(shortOracleNpub)),
    });
    expect(link).toHaveAttribute("href", `/user/${oracleNpub}`);
    expect(fetchPublicNostrProfile).toHaveBeenCalledWith(oraclePubkey, expect.any(AbortSignal));
    expect(fetchPublicNostrProfile).not.toHaveBeenCalledWith(creatorPubkey, expect.anything());
    const creatorNpub = nip19.npubEncode(creatorPubkey);
    expect(screen.queryByText(new RegExp(escapeRegExp(creatorNpub.slice(0, 12))))).toBeNull();
  });

  it.each([
    ["no announcement signer", undefined],
    ["an invalid announcement signer", "not-a-key"],
  ])("does not link a market with %s, even with a valid creator", (_case, signer) => {
    renderOracle(makeMarket({ oraclePubkey: signer }));

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByText("Oracle Nostr ID unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy oracle Nostr ID" })).not.toBeInTheDocument();
    expect(fetchPublicNostrProfile).not.toHaveBeenCalledWith(creatorPubkey, expect.anything());
  });

  it("loads only an https oracle picture on a public host or a data image and sends no referrer", async () => {
    for (const avatar of [
      "javascript:alert(1)",
      "http://img.example/oracle.png",
      "https://127.0x1/oracle.png",
      "https://printer.local/oracle.png",
      "data:text/html;base64,PHNjcmlwdD4=",
      "data:image/svg+xml,<svg onload=alert(1)>",
    ]) {
      vi.mocked(fetchPublicNostrProfile).mockResolvedValueOnce({
        pubkey: oraclePubkey,
        displayName: "Alice Oracle",
        avatar,
      });
      const unsafe = renderOracle(makeMarket());
      expect(
        await screen.findByText("Alice Oracle", { selector: "p:not(.font-mono)" }),
      ).toBeInTheDocument();
      expect(unsafe.container.querySelector("img"), avatar).toHaveAttribute(
        "src",
        defaultProfileIconSource(oraclePubkey),
      );
      unsafe.unmount();
    }

    vi.mocked(fetchPublicNostrProfile).mockResolvedValueOnce({
      pubkey: oraclePubkey,
      displayName: "Alice Oracle",
      avatar: "https://img.example/oracle.png",
    });
    const safe = renderOracle(makeMarket());
    await waitFor(() =>
      expect(safe.container.querySelector("img")).toHaveAttribute("referrerpolicy", "no-referrer"),
    );
    const image = screen.getByTestId("profile-picture");
    expect(screen.queryByTestId("default-profile-icon")).toBeNull();
    fireEvent.error(image);
    expect(screen.queryByTestId("profile-picture")).toBeNull();
    expect(screen.getByTestId("default-profile-icon")).toHaveAttribute(
      "src",
      defaultProfileIconSource(oraclePubkey),
    );
    safe.unmount();

    const picture = "data:image/png;base64,AAAA";
    vi.mocked(fetchPublicNostrProfile).mockResolvedValueOnce({
      pubkey: oraclePubkey,
      displayName: "Alice Oracle",
      avatar: picture,
    });
    const embedded = renderOracle(makeMarket());
    await waitFor(() =>
      expect(embedded.container.querySelector("img")).toHaveAttribute("src", picture),
    );
  });

  it("shows the oracle name as bounded single-line text without invisible characters", async () => {
    vi.mocked(fetchPublicNostrProfile).mockResolvedValueOnce({
      pubkey: oraclePubkey,
      displayName: "Evil\u202Egnp.exe\u200B\nline",
      avatar: "",
    });
    const hostile = renderOracle(makeMarket());
    expect(
      await screen.findByText("Evilgnp.exe line", { selector: "p:not(.font-mono)" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Identity unknown")).toBeNull();
    hostile.unmount();

    vi.mocked(fetchPublicNostrProfile).mockResolvedValueOnce({
      pubkey: oraclePubkey,
      displayName: "n".repeat(500),
      avatar: "",
    });
    const long = renderOracle(makeMarket());
    expect(
      await screen.findByText(`${"n".repeat(100)}…`, { selector: "p:not(.font-mono)" }),
    ).toBeInTheDocument();
    long.unmount();

    vi.mocked(fetchPublicNostrProfile).mockResolvedValueOnce({
      pubkey: oraclePubkey,
      displayName: "\u3164\u200B\u2060",
      avatar: "",
    });
    renderOracle(makeMarket());
    expect(
      await screen.findByText(shortOracleNpub, { selector: "p.font-mono" }),
    ).toBeInTheDocument();
  });
});
