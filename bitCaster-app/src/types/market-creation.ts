// =============================================================================
// Get Started Types (Step 1)
// =============================================================================

export type OutcomeType = "yesno" | "categorical" | "numeric";
export type MarketBaseAsset = "sat";
export type MarketDivisibility = 1_000 | 1_000_000;

export interface WizardStepGetStarted {
  outcomeType: OutcomeType | null;
}

// =============================================================================
// Basic Info Types (Step 2)
// =============================================================================

export type CreationStep = "sign" | "fee" | "announcement" | "mint" | "engine";

export interface WizardStepBasicInfo {
  imageFile: string | null;
  title: string;
  categoryTags: string[];
  closingDate: string;
}

// =============================================================================
// Outcomes Types (Step 3)
// =============================================================================

export interface WizardOutcome {
  id: string;
  label: string;
  description: string;
  color?: string;
  imageUrl?: string;
}

export interface WizardStepOutcomes {
  outcomeType: OutcomeType;
  outcomes: WizardOutcome[] | null; // null for numeric
  loBound?: number;
  hiBound?: number;
  precision?: number;
  unit?: string;
  baseAsset: MarketBaseAsset;
}

// =============================================================================
// Review & Create Types (Step 4)
// =============================================================================

export interface WizardStepReviewAndCreate {
  description: string;
}

// =============================================================================
// Top-level Wizard Draft
// =============================================================================

export type WizardStep = 1 | 2 | 3 | 4;

export interface WizardDraft {
  /** Selection intent. Missing matching bytes must block preparation, not omit the image. */
  thumbnailId?: string;
  /** References one immutable local preparation. It carries no proof or oracle secret. */
  creation?: import("@/lib/browserMarketCreation").BrowserMarketCreationPointer;
  currentStep: WizardStep;
  lastModified: string;
  stepGetStarted: WizardStepGetStarted | null;
  stepBasicInfo: WizardStepBasicInfo | null;
  stepOutcomes: WizardStepOutcomes | null;
  stepReviewAndCreate: WizardStepReviewAndCreate | null;
}

// =============================================================================
// Component Props
// =============================================================================

/** The owner of a saved creation, compared with the current Nostr ID and wallet. */
export type RetainedCreationOwner =
  | { readonly kind: "current" }
  | { readonly kind: "creator"; readonly creatorId: string }
  | { readonly kind: "other" };

export interface MarketCreationWizardProps {
  retainedCreation?: {
    title: string;
    mintConfirmed: boolean;
    owner: RetainedCreationOwner;
    /** No fee payment can exist, so the saved creation can be discarded. */
    discardable: boolean;
  } | null;
  isLoadingCreation?: boolean;
  onResumeCreation?: () => void;
  onDismissCreationError?: () => void;
  onDiscardCreation?: () => void;
  /** Current wizard draft state */
  draft: WizardDraft;

  creationStep?: CreationStep;

  /** Whether market creation is in progress */
  isSubmitting: boolean;

  /** Error message from submission */
  submitError: string | null;

  registrationFeePrompt: {
    feeSubunits: number;
    balanceSubunits: number;
    baseAsset: MarketBaseAsset;
  } | null;
  registrationFeeTopUp: {
    feeSubunits: number;
    balanceSubunits: number;
    baseAsset: MarketBaseAsset;
  } | null;
  registrationFeeTopUpStage: "closed" | "modal" | "overlay";

  /**
   * Set after `createMarket` succeeds — the wizard renders the DepositStep
   * when this is non-null. The user can fund the market's LMSR bot or choose
   * no liquidity, then navigate to the market detail page. Held in component
   * state (not the localStorage draft) so reload doesn't replay
   * registration against a market that already exists.
   */
  createdMarketConditionId: string | null;

  /** Number of outcomes in the created market, used to scale AMM funding tiers. */
  createdMarketOutcomeCount: number | null;

  /** Base collateral unit of the created market, used by post-create funding. */
  createdMarketBaseAsset: MarketBaseAsset | null;

  /** Registered market denominator returned by the successful create response. */
  createdMarketDivisibility: MarketDivisibility | null;

  /** Open the wallet setup chooser before a wallet-owned action. */
  onRequireWallet?: () => void;

  /** True when the wizard is being re-entered with a previously-saved draft. */
  hasSavedDraft: boolean;

  /** Close the wizard without discarding the draft. */
  onClose: () => void;

  /** Discard the in-progress draft and reset the wizard to step 1. */
  clearDraft: () => void;

  // -------------------------------------------------------------------------
  // Navigation Callbacks
  // -------------------------------------------------------------------------

  /** Called when user advances to next step */
  onNext?: () => void;

  /** Called when user goes back to previous step */
  onBack?: () => void;

  /** Called when user changes outcome type in Get Started */
  onOutcomeTypeSelect?: (type: OutcomeType) => void;

  // -------------------------------------------------------------------------
  // Basic Info Callbacks (Step 3)
  // -------------------------------------------------------------------------

  /** Called when user updates title */
  onTitleChange?: (title: string) => void;

  /** Called when user updates category tags */
  onCategoryTagsChange?: (tags: string[]) => void;

  /** Called when user updates closing date */
  onClosingDateChange?: (date: string) => void;

  /** Called when user uploads a thumbnail */
  onThumbnailUpload?: (file: File) => void;
  onThumbnailRemove?: () => void;
  thumbnailPending?: boolean;
  thumbnailError?: string | null;
  /** The latest file was rejected. It is not the selection. This notice does not block the draft. */
  thumbnailRejectionNotice?: string | null;

  // -------------------------------------------------------------------------
  // Outcomes Callbacks (Step 4)
  // -------------------------------------------------------------------------

  /** Called when user adds an outcome */
  onAddOutcome?: () => void;

  /** Called when user removes an outcome */
  onRemoveOutcome?: (outcomeId: string) => void;

  /** Called when user updates an outcome label */
  onOutcomeLabelChange?: (outcomeId: string, label: string) => void;

  /** Called when user changes a categorical outcome color. Null means automatic. */
  onOutcomeColorChange?: (outcomeId: string, color: string | null) => void;

  /** Called when user updates numeric low bound */
  onLoBoundChange?: (value: number) => void;

  /** Called when user updates numeric high bound */
  onHiBoundChange?: (value: number) => void;

  /** Called when user updates numeric precision */
  onPrecisionChange?: (value: number) => void;

  /** Called when user updates numeric unit */
  onUnitChange?: (value: string) => void;

  // -------------------------------------------------------------------------
  // Review Callbacks (Step 4)
  // -------------------------------------------------------------------------

  /** Called when user updates the description */
  onDescriptionChange?: (description: string) => void;

  /** Called when user clicks Create Market */
  onCreateMarket?: () => void;

  onConfirmRegistrationFee: () => void;
  onCancelRegistrationFee: () => void;
  onStartRegistrationFeeTopUp: () => void;
  onCancelRegistrationFeeTopUp: () => void;
  onRegistrationFeeTopUpSuccess: () => void;
}
