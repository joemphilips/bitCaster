import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { finalizeEvent, getPublicKey, type Event as NostrEvent } from "nostr-tools/pure";
import type { NostrProfileIndexerStats } from "@bitcaster/client-sdk/primalProfileIndexer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { npubEncode } from "nostr-tools/nip19";
import { MemoryRouter, Route, Routes } from "react-router";
import { MarketCreationWizard } from "../MarketCreationWizard";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settings";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import type { MarketCreationWizardProps, WizardDraft } from "@/types/market-creation";

const executeBrowserMarketFundingDelivery = vi.hoisted(() => vi.fn());
vi.mock("@/lib/browserMarketFundingDelivery", () => ({
  BrowserMarketFundingInsufficientBalanceError: class extends Error {},
  readBrowserMarketFundingHeadId: vi.fn().mockResolvedValue(null),
  readBrowserFundingRefusal: vi.fn().mockResolvedValue(null),
  executeBrowserMarketFundingDelivery,
}));
vi.mock("@/lib/identityOps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/identityOps")>()),
  resolveCreatorPubkey: () => "subject-1",
}));
const queryBrowserProfileRelayFilters = vi.hoisted(() =>
  vi.fn<(url: string, filters: unknown, onEvent: (event: NostrEvent) => void) => Promise<void>>(),
);
vi.mock("@/lib/browserProfileRelay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browserProfileRelay")>()),
  queryBrowserProfileRelayFilters,
}));
const saveExternalIdentity = vi.hoisted(() => vi.fn());
vi.mock("@/lib/browserExternalIdentity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browserExternalIdentity")>()),
  saveExternalIdentity,
}));
const readPrimalProfileStats = vi.hoisted(() =>
  vi.fn<
    (pubkey: string, options: { signal: AbortSignal }) => Promise<NostrProfileIndexerStats | null>
  >(),
);
vi.mock("@bitcaster/client-sdk/primalProfileIndexer", () => ({ readPrimalProfileStats }));
vi.mock("@/stores/wallet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/wallet")>()),
  useBalance: () => 200_000_000,
}));

// jsdom cannot open another document. Stop that default after the app handled the click.
function clickInAnotherTab(link: HTMLElement, init: MouseEventInit) {
  const stopNavigation = (event: Event) => event.preventDefault();
  window.addEventListener("click", stopNavigation);
  try {
    fireEvent.click(link, init);
  } finally {
    window.removeEventListener("click", stopNavigation);
  }
}

function makeDraft(outcomeType: "yesno" | "categorical"): WizardDraft {
  return {
    currentStep: 3,
    lastModified: "2026-09-16T00:00:00.000Z",
    stepGetStarted: { outcomeType },
    stepBasicInfo: {
      imageFile: null,
      title: "Will the event happen?",
      categoryTags: [],
      closingDate: "2027-01-01T00:00:00.000Z",
    },
    stepOutcomes: {
      outcomeType,
      outcomes:
        outcomeType === "yesno"
          ? [
              { id: "yes", label: "Yes", description: "" },
              { id: "no", label: "No", description: "" },
            ]
          : [
              { id: "alpha", label: "Alpha", description: "" },
              { id: "beta", label: "Beta", description: "" },
            ],
      baseAsset: "sat",
    },
    stepReviewAndCreate: { description: "Resolution criteria" },
  };
}

function makeProps(outcomeType: "yesno" | "categorical"): MarketCreationWizardProps {
  return {
    draft: makeDraft(outcomeType),
    hasSavedDraft: false,
    isSubmitting: false,
    submitError: null,
    registrationFeePrompt: null,
    registrationFeeTopUp: null,
    registrationFeeTopUpStage: "closed",
    createdMarketConditionId: null,
    createdMarketOutcomeCount: null,
    createdMarketBaseAsset: null,
    createdMarketDivisibility: null,
    onClose: vi.fn(),
    clearDraft: vi.fn(),
    onNext: vi.fn(),
    onBack: vi.fn(),
    onOutcomeTypeSelect: vi.fn(),
    onTitleChange: vi.fn(),
    onCategoryTagsChange: vi.fn(),
    onClosingDateChange: vi.fn(),
    onThumbnailUpload: vi.fn(),
    onAddOutcome: vi.fn(),
    onRemoveOutcome: vi.fn(),
    onOutcomeLabelChange: vi.fn(),
    onOutcomeColorChange: vi.fn(),
    onDescriptionChange: vi.fn(),
    onCreateMarket: vi.fn(),
    onConfirmRegistrationFee: vi.fn(),
    onCancelRegistrationFee: vi.fn(),
    onStartRegistrationFeeTopUp: vi.fn(),
    onCancelRegistrationFeeTopUp: vi.fn(),
    onRegistrationFeeTopUpSuccess: vi.fn(),
  };
}

describe("MarketCreationWizard outcome-step rendering", () => {
  let previousWalletState: ReturnType<typeof useWalletStore.getState>;

  afterEach(() => {
    cleanup();
    useWalletStore.setState(previousWalletState);
    useLoginDialogStore.setState({ isOpen: false });
    vi.useRealTimers();
  });

  beforeEach(async () => {
    previousWalletState = useWalletStore.getState();
    await i18n.changeLanguage("en");
    executeBrowserMarketFundingDelivery.mockReset();
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      nsecSecret: "nsec-test",
    });
  });

  it("keeps paid creation resume visible before the key gate and does not expose editable draft fields", () => {
    useSettingsStore.setState({ nostrSignerMode: "nip07", nsecSecret: null });
    const onResumeCreation = vi.fn();
    const onDismissCreationError = vi.fn();
    render(
      <MarketCreationWizard
        {...makeProps("yesno")}
        retainedCreation={{
          title: "Saved original title",
          mintConfirmed: true,
          owner: { kind: "current" },
          discardable: false,
        }}
        submitError="The paid creation is incomplete."
        onResumeCreation={onResumeCreation}
        onDismissCreationError={onDismissCreationError}
      />,
    );
    expect(screen.getByTestId("market-creation-resume")).toBeInTheDocument();
    expect(screen.getByText("Saved original title")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      i18n.t("marketCreation.creationMintConfirmed"),
    );
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create Market" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("resume-market-creation"));
    expect(onResumeCreation).toHaveBeenCalledTimes(1);
    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("marketCreation.dismissCreationError"),
      }),
    );
    expect(onDismissCreationError).toHaveBeenCalledTimes(1);
  });

  it("names the Nostr ID of a saved creation of another ID and discards it only when unpaid", () => {
    const creatorId = "4f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa";
    const npub = "npub1fu64hh9hes90w2808n8tjc2ajp5yhddjef0ctx4s7zmsgp6cwx4qgy4eg9";
    const onDiscardCreation = vi.fn();
    const props = makeProps("yesno");
    const { rerender } = render(
      <MarketCreationWizard
        {...props}
        retainedCreation={{
          title: "Saved by the first ID",
          mintConfirmed: false,
          owner: { kind: "creator", creatorId },
          discardable: true,
        }}
        onDiscardCreation={onDiscardCreation}
      />,
    );
    expect(screen.getByTestId("market-creation-owner")).toHaveTextContent(
      i18n.t("marketCreation.creationOtherCreator", { npub }),
    );
    expect(screen.queryByTestId("resume-market-creation")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("marketCreation.discardCreation") }));
    expect(onDiscardCreation).toHaveBeenCalledTimes(1);

    rerender(
      <MarketCreationWizard
        {...props}
        retainedCreation={{
          title: "Paid by the first ID",
          mintConfirmed: true,
          owner: { kind: "creator", creatorId },
          discardable: false,
        }}
        onDiscardCreation={onDiscardCreation}
      />,
    );
    expect(screen.getByTestId("market-creation-owner")).toHaveTextContent(npub);
    expect(
      screen.queryByRole("button", { name: i18n.t("marketCreation.discardCreation") }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("resume-market-creation")).not.toBeInTheDocument();

    rerender(
      <MarketCreationWizard
        {...props}
        retainedCreation={{
          title: "Saved in another wallet",
          mintConfirmed: false,
          owner: { kind: "other" },
          discardable: false,
        }}
      />,
    );
    expect(screen.getByTestId("market-creation-owner")).toHaveTextContent(
      i18n.t("marketCreation.creationResumeUnavailable"),
    );
    expect(screen.queryByTestId("resume-market-creation")).not.toBeInTheDocument();
  });

  it("asks for the mint of the markets before any step, and one press selects it", async () => {
    useWalletStore.setState({
      activeMintUrl: "https://old-mint.example",
      mints: [{ url: "https://old-mint.example" }, { url: DEFAULT_MINT_URL }],
    });
    const props = makeProps("yesno");
    const saved = {
      title: "Saved market",
      mintConfirmed: true,
      owner: { kind: "other" } as const,
      discardable: false,
    };
    const { rerender } = render(<MarketCreationWizard {...props} />);
    expect(screen.getByTestId("mint-switch")).toHaveTextContent(new URL(DEFAULT_MINT_URL).host);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    // The selected mint is also the reason that this saved creation cannot continue.
    rerender(<MarketCreationWizard {...props} retainedCreation={saved} />);
    expect(screen.queryByTestId("market-creation-resume")).not.toBeInTheDocument();
    rerender(<MarketCreationWizard {...props} />);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("wallet.switchMint") }));
    await waitFor(() => expect(screen.queryByTestId("mint-switch")).not.toBeInTheDocument());
    expect(useWalletStore.getState().activeMintUrl).toBe(DEFAULT_MINT_URL);
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });

  it("does not fund a new market while another mint is selected", () => {
    useWalletStore.setState({ activeMintUrl: "https://old-mint.example" });
    const props = makeProps("yesno");
    props.createdMarketConditionId = "a".repeat(64);
    props.createdMarketDivisibility = 1_000;
    render(<MarketCreationWizard {...props} />);
    expect(screen.getByTestId("mint-switch")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Market created!" })).not.toBeInTheDocument();
  });

  it("says that a market of another mint cannot be listed and offers only the discard", () => {
    const onDiscardCreation = vi.fn();
    render(
      <MarketCreationWizard
        {...makeProps("yesno")}
        retainedCreation={{
          title: "Market at the old mint",
          mintConfirmed: true,
          owner: { kind: "other-mint", mintUrl: "https://old-mint.example" },
          discardable: true,
        }}
        submitError="The market could not be listed."
        onDiscardCreation={onDiscardCreation}
      />,
    );
    expect(screen.getByTestId("market-creation-owner")).toHaveTextContent("old-mint.example");
    expect(screen.queryByTestId("resume-market-creation")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("marketCreation.discardCreation") }));
    expect(onDiscardCreation).toHaveBeenCalledTimes(1);
  });

  it("offers resume and discard for an unpaid saved creation of the current ID", () => {
    const onDiscardCreation = vi.fn();
    render(
      <MarketCreationWizard
        {...makeProps("yesno")}
        retainedCreation={{
          title: "Unpaid saved market",
          mintConfirmed: false,
          owner: { kind: "current" },
          discardable: true,
        }}
        onDiscardCreation={onDiscardCreation}
      />,
    );
    expect(screen.getByTestId("resume-market-creation")).toBeEnabled();
    expect(screen.queryByTestId("market-creation-owner")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("marketCreation.discardCreation") }));
    expect(onDiscardCreation).toHaveBeenCalledTimes(1);
  });

  it("offers only direct nsec registration while an extension is connected", () => {
    useSettingsStore.setState({ nostrSignerMode: "nip07", nsecSecret: null });
    render(
      <MemoryRouter>
        <MarketCreationWizard {...makeProps("yesno")} />
      </MemoryRouter>,
    );
    const link = screen.getByRole("link", { name: i18n.t("marketCreation.registerNsecDirectly") });
    expect(link).toHaveAttribute("href", "/settings?category=nostr");
    // A link opened in another tab must not leave the dialog open for a later page.
    clickInAnotherTab(link, { ctrlKey: true });
    clickInAnotherTab(link, { button: 1 });
    expect(useLoginDialogStore.getState().isOpen).toBe(false);
    // The login dialog of the app shell takes the private key.
    fireEvent.click(link);
    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Create Nostr key" })).toBeNull();
  });

  it("opens the account dialog without a Nostr ID", () => {
    useSettingsStore.setState({ nostrSignerMode: "none", nsecSecret: null });
    render(
      <MemoryRouter>
        <MarketCreationWizard {...makeProps("yesno")} />
      </MemoryRouter>,
    );
    const link = screen.getByRole("link", { name: i18n.t("marketCreation.registerOwnNostrKey") });
    expect(link).toHaveAttribute("href", "/settings?category=nostr");
    clickInAnotherTab(link, { metaKey: true });
    expect(useLoginDialogStore.getState().isOpen).toBe(false);
    fireEvent.click(link);
    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    expect(
      screen.queryByRole("link", { name: i18n.t("marketCreation.registerNsecDirectly") }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["sign", "Sign", "署名する"],
    ["fee", "Pay the fee", "手数料を支払う"],
    ["announcement", "Publish the announcement", "告知を公開する"],
    ["mint", "Register with the mint", "ミントに登録する"],
    ["engine", "List the market", "マーケットを掲載する"],
  ] as const)(
    "shows the current market creation step and completed steps in English and Japanese at %s",
    async (step, en, ja) => {
      render(<MarketCreationWizard {...makeProps("yesno")} isSubmitting creationStep={step} />);
      const items = screen.getAllByRole("listitem");
      expect(items).toHaveLength(5);
      const current = items.findIndex((item) => item.getAttribute("aria-current") === "step");
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(current + 1));
      expect(items[current]).toHaveTextContent(en);
      await act(() => i18n.changeLanguage("ja"));
      expect(items[current]).toHaveTextContent(ja);
      expect(screen.queryAllByLabelText(i18n.t("marketCreation.completedStep"))).toHaveLength(
        current,
      );
    },
  );

  it("shows progress instead of recovery while the saved creation is loading", () => {
    render(
      <MarketCreationWizard
        {...makeProps("yesno")}
        retainedCreation={{
          title: "Saved market",
          mintConfirmed: false,
          owner: { kind: "current" },
          discardable: true,
        }}
        isLoadingCreation
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(i18n.t("common.loading"));
    expect(screen.queryByTestId("market-creation-resume")).not.toBeInTheDocument();
  });

  it("keeps recovery hidden during creation and exposes the paid attempt only after failure", () => {
    const props = makeProps("yesno");
    const { rerender } = render(<MarketCreationWizard {...props} isSubmitting />);
    expect(screen.getByRole("status")).toHaveTextContent(i18n.t("marketCreation.creatingMarket"));
    const retainedCreation = {
      title: "Original paid attempt",
      mintConfirmed: true,
      owner: { kind: "current" } as const,
      discardable: false,
    };
    rerender(<MarketCreationWizard {...props} isSubmitting retainedCreation={retainedCreation} />);
    expect(screen.queryByTestId("market-creation-resume")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(i18n.t("marketCreation.creatingMarket"));
    rerender(
      <MarketCreationWizard
        {...props}
        retainedCreation={retainedCreation}
        submitError="The paid creation is incomplete."
      />,
    );
    expect(screen.getByTestId("resume-market-creation")).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("The paid creation is incomplete.");
    expect(screen.getByText("Original paid attempt")).toBeInTheDocument();
  });

  it("keeps fee confirmation usable while creation is busy", () => {
    const props = makeProps("yesno");
    render(
      <MarketCreationWizard
        {...props}
        isSubmitting
        registrationFeePrompt={{ feeSubunits: 7, balanceSubunits: 20, baseAsset: "sat" }}
      />,
    );
    expect(screen.queryByTestId("market-creation-resume")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("registration-fee-confirm"));
    expect(props.onConfirmRegistrationFee).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("registration-fee-cancel"));
    expect(props.onCancelRegistrationFee).toHaveBeenCalledTimes(1);
  });

  it("renders binary drafts directly in review without an outcomes editor", () => {
    render(<MarketCreationWizard {...makeProps("yesno")} />);

    expect(screen.getByRole("heading", { name: "Review & Create" })).toBeInTheDocument();
    expect(screen.getByText("YES / NO")).toBeInTheDocument();
    expect(screen.getByText("YES")).toBeInTheDocument();
    expect(screen.getByText("NO")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Define Outcomes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Outcome" })).not.toBeInTheDocument();
    expect(screen.queryByText("Automatic")).not.toBeInTheDocument();
  });

  it("keeps the categorical outcomes editor on the outcomes step", () => {
    render(<MarketCreationWizard {...makeProps("categorical")} />);

    expect(screen.getByRole("heading", { name: "Define Outcomes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add Outcome" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Alpha")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Beta")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Review & Create" })).not.toBeInTheDocument();
  });

  it("wires categorical color changes to the outcome callback", () => {
    const props = makeProps("categorical");
    const onOutcomeColorChange = vi.fn();
    render(<MarketCreationWizard {...props} onOutcomeColorChange={onOutcomeColorChange} />);

    fireEvent.change(screen.getByLabelText("Color for Alpha"), {
      target: { value: "#124578" },
    });
    expect(onOutcomeColorChange).toHaveBeenCalledWith("alpha", "#124578");
  });

  it("previews manual and visible palette colors in categorical review", () => {
    const props = makeProps("categorical");
    props.draft.currentStep = 4;
    props.draft.stepOutcomes!.outcomes![0] = {
      ...props.draft.stepOutcomes!.outcomes![0],
      color: "#123456",
    };
    render(<MarketCreationWizard {...props} />);

    expect(screen.getByText("#123456")).toBeInTheDocument();
    expect(screen.getByText("#59A14F")).toBeInTheDocument();
    expect(screen.queryByText("Automatic")).not.toBeInTheDocument();
  });

  it("keeps the created market handoff after draft reset and opens it only after the credit countdown", async () => {
    useWalletStore.setState({
      mnemonic: "test mnemonic",
      activeMintUrl: DEFAULT_MINT_URL,
    });
    executeBrowserMarketFundingDelivery.mockResolvedValue({
      progress: "credited",
      transfer: { transferId: "payment-1", requestedAmount: "100000" },
    });
    const props = makeProps("yesno");
    props.draft.currentStep = 1;
    props.createdMarketConditionId = "a".repeat(64);
    props.createdMarketOutcomeCount = 2;
    props.createdMarketBaseAsset = "sat";
    props.createdMarketDivisibility = 1_000;
    vi.useFakeTimers();
    render(
      <MemoryRouter initialEntries={["/creator/new"]}>
        <Routes>
          <Route path="/creator/new" element={<MarketCreationWizard {...props} />} />
          <Route path="/markets/:id" element={<div data-testid="market-detail-page" />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { name: "Market created!" })).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Attract Traders" })));
    fireEvent.change(screen.getByTestId("amm-funding-custom-budget"), {
      target: { value: "100" },
    });
    await act(async () => fireEvent.click(screen.getByTestId("confirm-amm-funding")));
    expect(screen.getByTestId("amm-funding-success")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(4_999));
    expect(screen.queryByTestId("market-detail-page")).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId("market-detail-page")).toBeInTheDocument();
    expect(executeBrowserMarketFundingDelivery).toHaveBeenCalledOnce();
  });
});

describe("MarketCreationWizard account without notes", () => {
  const WARNING = "Your Nostr account has no posts yet. Traders may not trust it.";
  const key = new Uint8Array(32).fill(9);
  const creator = getPublicKey(key);
  const other = getPublicKey(new Uint8Array(32).fill(10));
  const note = finalizeEvent({ kind: 1, created_at: 100, tags: [], content: "hello" }, key);
  const relays = ["wss://one.example", "wss://two.example"];
  const noNotes: NostrProfileIndexerStats = {
    followersCount: 0,
    followsCount: 0,
    noteCount: 0,
    replyCount: 0,
    firstActivityAt: null,
  };
  const initialSettings = useSettingsStore.getState();

  // A pass stays for the life of the module, so each test needs its own proof.
  let proofs = 0;
  let links: string[][] = [];
  const fetchPost = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  const gist = () => {
    const [user, created_at] = [{ login: "alice" }, "2026-12-01T00:00:00Z"];
    const content = `Verifying that I control the following Nostr public key: ${npubEncode(creator)}`;
    const history = [{ user, committed_at: created_at }];
    const files = { proof: { truncated: false, content } };
    return Response.json({ owner: user, created_at, fork_of: null, history, files });
  };

  type Answer = "note" | "none" | "failure";
  function answer(...answers: Answer[]) {
    queryBrowserProfileRelayFilters.mockImplementation(async (url, _filters, onEvent) => {
      const value = answers[relays.indexOf(url)];
      if (value === "failure") throw new Error("down");
      if (value === "note") onEvent(note);
      if (links.length)
        onEvent(finalizeEvent({ kind: 10011, created_at: 5, tags: links, content: "" }, key));
    });
  }
  /** Each relay read waits until the test settles it. */
  function holdReads() {
    const reads: Array<{ filters: unknown; finish: () => void }> = [];
    queryBrowserProfileRelayFilters.mockImplementation(
      (_url, filters) => new Promise((resolve) => reads.push({ filters, finish: () => resolve() })),
    );
    const finish = (pubkey: string) =>
      act(async () => {
        for (const read of reads) if (JSON.stringify(read.filters).includes(pubkey)) read.finish();
      });
    return { reads, finish };
  }
  async function settled(reads = relays.length) {
    await waitFor(() => expect(queryBrowserProfileRelayFilters).toHaveBeenCalledTimes(reads));
    await act(() => new Promise((resolve) => setTimeout(resolve)));
  }

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    // A development build does not ask the indexer.
    vi.stubEnv("PROD", true);
    queryBrowserProfileRelayFilters.mockReset();
    readPrimalProfileStats.mockReset().mockResolvedValue(noNotes);
    answer("none", "none");
    links = [];
    fetchPost.mockReset().mockImplementation(async () => gist());
    vi.stubGlobal("fetch", fetchPost);
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      nsecSecret: "nsec-test",
      signerConnectionStatus: "connected",
      signerPublicKey: creator,
      profileIndexerEnabled: true,
      relays: relays.map((url) => ({ url, connectionStatus: "disconnected" as const })),
    });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    useSettingsStore.setState(initialSettings, true);
  });

  it.each<[string, Answer[], NostrProfileIndexerStats | null, boolean]>([
    ["no source has a note", ["none", "none"], noNotes, true],
    ["no relay has a note and the indexer gives nothing", ["none", "none"], null, false],
    ["one relay has a note", ["none", "note"], noNotes, false],
    ["only the indexer has a note", ["none", "none"], { ...noNotes, noteCount: 1 }, false],
    ["only the indexer has a reply", ["none", "none"], { ...noNotes, replyCount: 1 }, false],
    ["no relay answers", ["failure", "failure"], noNotes, false],
    ["a part answers and the indexer counts none", ["none", "failure"], noNotes, true],
    ["a part answers and the indexer gives nothing", ["none", "failure"], null, false],
    [
      "a part answers and the indexer gives no reply count",
      ["none", "failure"],
      { ...noNotes, replyCount: null },
      false,
    ],
    [
      "a part answers and the indexer gives no note count",
      ["none", "failure"],
      { ...noNotes, noteCount: null },
      false,
    ],
  ])("%s", async (_name, answers, indexer, warns) => {
    answer(...answers);
    readPrimalProfileStats.mockResolvedValue(indexer);
    const props = makeProps("yesno");
    render(<MarketCreationWizard {...props} />);
    await settled();

    expect(screen.queryAllByText(WARNING)).toHaveLength(warns ? 1 : 0);
    const create = screen.getByRole("button", { name: "Create Market" });
    expect(create).toHaveAccessibleDescription(warns ? WARNING : "");
    fireEvent.click(create);
    expect(props.onCreateMarket).toHaveBeenCalledTimes(1);
  });

  it("shows the warning in Japanese, directly above the button", async () => {
    await i18n.changeLanguage("ja");
    try {
      render(<MarketCreationWizard {...makeProps("yesno")} />);
      const warning = await screen.findByText(
        "Nostrにまだ投稿がないため、トレーダーに信用されないかもしれません。",
      );
      expect(screen.getByRole("button", { name: "XかGitHubを連携" })).toBeVisible();
      expect(warning.parentElement!.nextElementSibling).toBe(
        screen.getByRole("button", { name: "マーケットを作成" }),
      );
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it.each([
    ["a relay has a note", () => answer("note", "none"), false],
    ["the setting is off", () => useSettingsStore.setState({ profileIndexerEnabled: false }), true],
    [
      "the setting is off and a relay fails",
      () => {
        useSettingsStore.setState({ profileIndexerEnabled: false });
        answer("none", "failure");
      },
      false,
    ],
    ["the build is for development", () => vi.stubEnv("PROD", false), true],
  ])("does not ask the indexer when %s", async (_name, arrange, warns) => {
    arrange();
    render(<MarketCreationWizard {...makeProps("yesno")} />);
    await settled();
    expect(readPrimalProfileStats).not.toHaveBeenCalled();
    expect(screen.queryAllByText(WARNING)).toHaveLength(warns ? 1 : 0);
  });

  it("reads one time when the wizard opens and has the answer at the review step", async () => {
    const props = makeProps("yesno");
    const first = { ...props, draft: { ...props.draft, currentStep: 1 as const } };
    const { rerender } = render(<MarketCreationWizard {...first} />);
    await settled();
    expect(screen.queryByText(WARNING)).toBeNull();

    rerender(<MarketCreationWizard {...props} />);
    expect(screen.getByText(WARNING)).toBeVisible();
    await settled();
    expect(readPrimalProfileStats.mock.calls.map(([pubkey]) => pubkey)).toEqual([creator]);
  });

  it("removes the warning when the signer changes and drops the late answer for the old signer", async () => {
    const { reads, finish } = holdReads();
    render(<MarketCreationWizard {...makeProps("yesno")} />);
    await waitFor(() => expect(reads).toHaveLength(2));
    act(() => useSettingsStore.setState({ signerPublicKey: other }));
    await waitFor(() => expect(reads).toHaveLength(4));
    await finish(creator);
    expect(screen.queryByText(WARNING)).toBeNull();

    await finish(other);
    expect(await screen.findByText(WARNING)).toBeVisible();
    act(() => useSettingsStore.setState({ signerPublicKey: creator }));
    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it.each([
    ["relay selection", { relays: [{ url: relays[0]!, connectionStatus: "disconnected" }] }],
    ["indexer setting", { profileIndexerEnabled: false }],
  ] as const)("reads again after a change of the %s", async (_name, change) => {
    const { reads } = holdReads();
    render(<MarketCreationWizard {...makeProps("yesno")} />);
    await waitFor(() => expect(reads).toHaveLength(2));
    act(() => useSettingsStore.setState(change as Partial<typeof initialSettings>));
    await waitFor(() => expect(reads.length).toBeGreaterThan(2));
    await act(async () => reads.slice(0, 2).forEach((read) => read.finish()));
    expect(screen.queryByText(WARNING)).toBeNull();
    await act(async () => reads.slice(2).forEach((read) => read.finish()));
    expect(await screen.findByText(WARNING)).toBeVisible();
  });

  it("does not ask the indexer after the wizard closes", async () => {
    const { reads, finish } = holdReads();
    const { unmount } = render(<MarketCreationWizard {...makeProps("yesno")} />);
    await waitFor(() => expect(reads).toHaveLength(2));
    unmount();
    await finish(creator);
    await settled();
    // The SDK sends nothing with an aborted signal.
    for (const [, { signal }] of readPrimalProfileStats.mock.calls)
      expect(signal.aborted).toBe(true);
  });

  it("describes the button with the error of an earlier step and the warning", async () => {
    const props = makeProps("yesno");
    props.draft.stepBasicInfo!.title = "";
    render(<MarketCreationWizard {...props} />);
    expect(await screen.findByText(WARNING)).toBeVisible();
    expect(screen.getByRole("button", { name: "Create Market" })).toHaveAccessibleDescription(
      `Enter a market title. ${WARNING}`,
    );
  });

  it("does not delay the creation, and a late answer does not change its progress", async () => {
    const { reads, finish } = holdReads();
    const props = makeProps("yesno");
    const { rerender } = render(<MarketCreationWizard {...props} />);
    await waitFor(() => expect(reads).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Create Market" }));
    expect(props.onCreateMarket).toHaveBeenCalledTimes(1);

    rerender(<MarketCreationWizard {...props} isSubmitting />);
    await finish(creator);
    expect(screen.getByTestId("market-creation-progress")).toBeVisible();
    expect(screen.queryByText(WARNING)).toBeNull();
    expect(props.onCreateMarket).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Promise<Response>, boolean]>([
    ["passes", async () => gist(), false],
    ["is gone", async () => new Response(null, { status: 404 }), true],
    ["names no key", async () => Response.json({}), true],
    ["cannot be checked now", async () => new Response(null, { status: 403 }), false],
    ["is on a platform that cannot be reached", () => Promise.reject(new Error("down")), false],
    ["gets a web page", async () => new Response("<html></html>"), false],
  ])("with a link that %s", async (_name, check, warns) => {
    links = [["i", "github:alice", (++proofs).toString(16).padStart(32, "c")]];
    fetchPost.mockImplementation(check);
    render(<MarketCreationWizard {...makeProps("yesno")} />);
    await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(1));
    await settled();
    expect(screen.queryAllByText(WARNING)).toHaveLength(warns ? 1 : 0);
  });

  it("shows no warning when one link of two passes", async () => {
    links = ["alice", "gone"].map((name) => [
      "i",
      `github:${name}`,
      name === "gone" ? "e".repeat(32) : "f".repeat(32),
    ]);
    fetchPost.mockImplementation(async (url) =>
      url.endsWith("f") ? gist() : new Response(null, { status: 404 }),
    );
    render(<MarketCreationWizard {...makeProps("yesno")} />);
    await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(2));
    await settled();
    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it("checks no link of an account with a note", async () => {
    links = [["i", "github:alice", (++proofs).toString(16).padStart(32, "c")]];
    answer("note", "none");
    render(<MarketCreationWizard {...makeProps("yesno")} />);
    await settled();
    expect(fetchPost).not.toHaveBeenCalled();
  });

  it("links an account in place, keeps the draft, and shows no warning after that", async () => {
    const props = makeProps("yesno");
    const { rerender } = render(<MarketCreationWizard {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Link X or GitHub" }));
    const create = screen.getByRole("button", { name: "Create Market" });
    // A browser refuses the focus behind an open dialog.
    const dialogAtFocus = vi.fn(() => screen.queryByRole("dialog"));
    create.addEventListener("focus", dialogAtFocus);
    const dialog = screen.getByRole("dialog", { name: "Link an account" });
    expect(dialog).toHaveTextContent(npubEncode(creator));
    saveExternalIdentity.mockResolvedValue([]);
    fireEvent.click(screen.getByRole("button", { name: "GitHub" }));
    const link = `https://gist.github.com/alice/${"d".repeat(32)}`;
    fireEvent.change(screen.getByLabelText("2. Paste the link to the gist"), {
      target: { value: link },
    });
    fireEvent.click(screen.getByRole("button", { name: "Link" }));

    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull());
    expect(create).toHaveFocus();
    expect(dialogAtFocus).toHaveReturnedWith(null);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue("Resolution criteria");
    expect(props.onClose).not.toHaveBeenCalled();
    rerender(<MarketCreationWizard {...props} draft={{ ...props.draft, currentStep: 1 }} />);
    rerender(<MarketCreationWizard {...props} />);
    expect(screen.queryByText(WARNING)).toBeNull();

    act(() => useSettingsStore.setState({ signerPublicKey: other }));
    expect(await screen.findByText(WARNING)).toBeVisible();
  });

  it("moves the focus to the description when it is still empty", async () => {
    const props = makeProps("yesno");
    props.draft.stepReviewAndCreate!.description = "";
    render(<MarketCreationWizard {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Link X or GitHub" }));
    saveExternalIdentity.mockResolvedValue([]);
    fireEvent.change(screen.getByLabelText("2. Paste the link to the post"), {
      target: { value: "https://x.com/alice/status/1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    await waitFor(() => expect(screen.queryByText(WARNING)).toBeNull());
    expect(screen.getByRole("textbox", { name: "Description" })).toHaveFocus();
  });

  it("closes the dialog when the signer changes", async () => {
    render(<MarketCreationWizard {...makeProps("yesno")} />);
    fireEvent.click(await screen.findByRole("button", { name: "Link X or GitHub" }));
    expect(screen.getByRole("dialog")).toBeVisible();
    act(() => useSettingsStore.setState({ signerPublicKey: other }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText(WARNING)).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["no signer", { signerConnectionStatus: "disconnected", signerPublicKey: null }],
    ["a browser extension", { nostrSignerMode: "nip07", nsecSecret: null }],
  ] as const)("reads nothing with %s", async (_name, signer) => {
    useSettingsStore.setState(signer);
    render(
      <MemoryRouter>
        <MarketCreationWizard {...makeProps("yesno")} />
      </MemoryRouter>,
    );
    await settled(0);
    expect(readPrimalProfileStats).not.toHaveBeenCalled();
    expect(screen.queryByText(WARNING)).toBeNull();
  });
});
