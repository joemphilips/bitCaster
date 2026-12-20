import { accountKey, incompleteAccounts, storeBrowserAccount } from "@/test/secretWriterTabs";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { useSettingsStore } from "@/stores/settings";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccountDialog } from "@/components/login/LoginModal";
import { MarketCreationPage } from "../MarketCreationPage";
import type { MarketCreationWizardProps } from "@/types/market-creation";

const mockCreateMarket = vi.hoisted(() => vi.fn());
const creationResume = vi.hoisted(() => ({
  resume: vi.fn(),
  dismiss: vi.fn(),
  retained: null as { title: string; mintConfirmed: boolean } | null,
}));
const walletState = vi.hoisted(() => ({
  mnemonic: "",
  ensureImplicitWallet: vi.fn(async () => undefined),
  recoverFromMnemonic: vi.fn(async (_words: string[] = []) => ({
    valid: true,
  })),
}));
vi.mock("@/lib/nostr", () => ({
  hasInstalledNostrSigner: () => true,
  isNip07Available: () => true,
}));

vi.mock("@/stores/wallet", () => ({
  walletSecrets: () => walletState.mnemonic,
  useWalletStore: Object.assign(
    (selector: (state: typeof walletState) => unknown) => selector(walletState),
    { getState: () => walletState },
  ),
}));

vi.mock("@/hooks/useMarketCreationState", () => ({
  useMarketCreationState: () => ({
    draft: {
      currentStep: 3,
      lastModified: "2026-06-13T00:00:00.000Z",
      stepGetStarted: { outcomeType: "categorical" },
      stepBasicInfo: {
        imageFile: "blob:thumbnail",
        title: "Market",
        categoryTags: [],
        closingDate: "",
      },
      stepOutcomes: {
        outcomeType: "categorical",
        outcomes: [
          { id: "a", label: "A", description: "" },
          { id: "b", label: "B", description: "" },
        ],
        baseAsset: "sat",
      },
      stepReviewAndCreate: null,
    },
    hasSavedDraft: false,
    categoryTags: [],
    isSubmitting: false,
    submitError: null,
    retainedCreation: creationResume.retained,
    isLoadingCreation: false,
    onResumeCreation: creationResume.resume,
    onDismissCreationError: creationResume.dismiss,
    registrationFeePrompt: null,
    registrationFeeTopUp: null,
    registrationFeeTopUpStage: "closed",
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
    onLoBoundChange: vi.fn(),
    onHiBoundChange: vi.fn(),
    onPrecisionChange: vi.fn(),
    onUnitChange: vi.fn(),
    onDescriptionChange: vi.fn(),
    onCreateMarket: mockCreateMarket,
    onConfirmRegistrationFee: vi.fn(),
    onCancelRegistrationFee: vi.fn(),
    onStartRegistrationFeeTopUp: vi.fn(),
    onCancelRegistrationFeeTopUp: vi.fn(),
    onRegistrationFeeTopUpSuccess: vi.fn(),
    createdMarketConditionId: null,
    createdMarketOutcomeCount: null,
    createdMarketBaseAsset: null,
    createdMarketDivisibility: null,
  }),
}));

vi.mock("@/components/market-creation", () => ({
  MarketCreationWizard: (props: MarketCreationWizardProps) => (
    <div>
      <AccountDialog creator />
      <div>creation wizard</div>
      <img alt="draft" src={props.draft.stepBasicInfo?.imageFile ?? ""} />
      <div data-testid="draft-title">{props.draft.stepBasicInfo?.title}</div>
      {props.retainedCreation && (
        <div data-testid="market-creation-resume">
          <span>{props.retainedCreation.title}</span>
          <button onClick={props.onResumeCreation}>Resume saved creation</button>
          <button onClick={props.onDismissCreationError}>Dismiss creation message</button>
        </div>
      )}
      <button type="button" onClick={props.onCreateMarket}>
        Create Market
      </button>
    </div>
  ),
}));

describe("MarketCreationPage", () => {
  beforeEach(async () => {
    useSettingsStore.getState().confirmNostrIdentity(accountKey);
    storeBrowserAccount({});
    await useSettingsStore.persist.rehydrate();
    useLoginDialogStore.getState().closeLogin();
    walletState.mnemonic = "";
    walletState.ensureImplicitWallet.mockReset().mockImplementation(async () => {
      if (!walletState.mnemonic) walletState.mnemonic = "generated wallet seed";
    });
    walletState.recoverFromMnemonic.mockReset().mockImplementation(async (words: string[] = []) => {
      walletState.mnemonic = words.join(" ");
      return { valid: true };
    });
    mockCreateMarket.mockReset();
    creationResume.retained = null;
    creationResume.resume.mockReset();
    creationResume.dismiss.mockReset();
  });

  it("renders the sat-only creation wizard", () => {
    render(<MarketCreationPage />);
    expect(screen.getByText("creation wizard")).toBeInTheDocument();
  });

  it("forwards the saved creation and exact resume action without starting wallet setup or a new creation", async () => {
    creationResume.retained = {
      title: "Saved paid market",
      mintConfirmed: true,
    };
    const user = userEvent.setup();
    render(<MarketCreationPage />);
    expect(screen.getByTestId("market-creation-resume")).toHaveTextContent("Saved paid market");
    await user.click(screen.getByRole("button", { name: "Resume saved creation" }));
    await user.click(screen.getByRole("button", { name: "Dismiss creation message" }));
    expect(creationResume.resume).toHaveBeenCalledOnce();
    expect(creationResume.dismiss).toHaveBeenCalledOnce();
    expect(mockCreateMarket).not.toHaveBeenCalled();
    expect(walletState.ensureImplicitWallet).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: /wallet setup/i })).not.toBeInTheDocument();
  });

  it("opens wallet setup before creation and preserves the draft when canceled", async () => {
    const user = userEvent.setup();
    render(<MarketCreationPage />);

    storeBrowserAccount(incompleteAccounts[2][1]);
    expect(screen.getByTestId("draft-title")).toHaveTextContent("Market");
    await user.click(screen.getByRole("button", { name: "Create Market" }));

    expect(screen.getByRole("heading", { name: /wallet setup/i })).toBeInTheDocument();
    expect(mockCreateMarket).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("heading", { name: /wallet setup/i })).not.toBeInTheDocument();
    expect(screen.getByTestId("draft-title")).toHaveTextContent("Market");
    expect(mockCreateMarket).not.toHaveBeenCalled();
    expect(walletState.ensureImplicitWallet).not.toHaveBeenCalled();
  });

  it.each(incompleteAccounts)("keeps draft through %s", async (label, device) => {
    storeBrowserAccount(device);
    const user = userEvent.setup();
    const view = render(<MarketCreationPage />);

    await user.click(screen.getByRole("button", { name: "Create Market" }));
    expect(screen.getByText(label)).toBeVisible();
    const image = screen.getByAltText("draft");
    storeBrowserAccount({});
    act(() => useLoginDialogStore.getState().closeLogin());
    expect(screen.getByAltText("draft")).toBe(image);
    expect(image).toHaveAttribute("src", "blob:thumbnail");
    expect(screen.getByTestId("draft-title")).toHaveTextContent("Market");
    expect(mockCreateMarket).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: /wallet setup/i })).not.toBeInTheDocument();

    view.rerender(<MarketCreationPage />);
    await user.click(screen.getByRole("button", { name: "Create Market" }));
    expect(mockCreateMarket).toHaveBeenCalledOnce();
  });

  it("bypasses setup for an existing wallet without replacing its seed", async () => {
    const user = userEvent.setup();
    walletState.mnemonic = "existing wallet seed";
    render(<MarketCreationPage />);

    await user.click(screen.getByRole("button", { name: "Create Market" }));

    expect(mockCreateMarket).toHaveBeenCalledOnce();
    expect(walletState.ensureImplicitWallet).not.toHaveBeenCalled();
    expect(walletState.mnemonic).toBe("existing wallet seed");
    expect(screen.queryByRole("heading", { name: /wallet setup/i })).not.toBeInTheDocument();
  });

  it("requires the local nsec of P even with a connected extension", async () => {
    storeBrowserAccount({ mode: "nip07" });
    render(<MarketCreationPage />);
    await userEvent.click(screen.getByText("Create Market"));
    expect(screen.getByText("Reconnect")).toBeVisible();
    expect(screen.queryByText("Log in with browser extension")).toBeNull();
    expect(mockCreateMarket).not.toHaveBeenCalled();
  });
});
