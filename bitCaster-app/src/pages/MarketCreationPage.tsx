import { MarketCreationWizard } from "@/components/market-creation";
import { accountReady, useLoginDialogStore } from "@/stores/loginDialog";
import { useMarketCreationState } from "@/hooks/useMarketCreationState";

export function MarketCreationPage() {
  const state = useMarketCreationState();
  const { openLogin } = useLoginDialogStore.getState();
  function requireOracle(action: () => void) {
    return () => (accountReady(true) ? action() : openLogin());
  }

  return (
    <>
      <MarketCreationWizard
        draft={state.draft}
        hasSavedDraft={state.hasSavedDraft}
        creationStep={state.creationStep}
        isSubmitting={state.isSubmitting}
        submitError={state.submitError}
        retainedCreation={state.retainedCreation}
        isLoadingCreation={state.isLoadingCreation}
        onResumeCreation={requireOracle(state.onResumeCreation)}
        onDismissCreationError={state.onDismissCreationError}
        onDiscardCreation={state.onDiscardCreation}
        registrationFeePrompt={state.registrationFeePrompt}
        registrationFeeTopUp={state.registrationFeeTopUp}
        registrationFeeTopUpStage={state.registrationFeeTopUpStage}
        onClose={state.onClose}
        clearDraft={state.clearDraft}
        onNext={state.onNext}
        onBack={state.onBack}
        onOutcomeTypeSelect={state.onOutcomeTypeSelect}
        onTitleChange={state.onTitleChange}
        onCategoryTagsChange={state.onCategoryTagsChange}
        onClosingDateChange={state.onClosingDateChange}
        onThumbnailUpload={state.onThumbnailUpload}
        onThumbnailRemove={state.onThumbnailRemove}
        thumbnailPending={state.thumbnailPending}
        thumbnailError={state.thumbnailError}
        thumbnailRejectionNotice={state.thumbnailRejectionNotice}
        onAddOutcome={state.onAddOutcome}
        onRemoveOutcome={state.onRemoveOutcome}
        onOutcomeLabelChange={state.onOutcomeLabelChange}
        onOutcomeColorChange={state.onOutcomeColorChange}
        onLoBoundChange={state.onLoBoundChange}
        onHiBoundChange={state.onHiBoundChange}
        onPrecisionChange={state.onPrecisionChange}
        onUnitChange={state.onUnitChange}
        onDescriptionChange={state.onDescriptionChange}
        onCreateMarket={requireOracle(state.onCreateMarket)}
        onRequireWallet={openLogin}
        onConfirmRegistrationFee={requireOracle(state.onConfirmRegistrationFee)}
        onCancelRegistrationFee={state.onCancelRegistrationFee}
        onStartRegistrationFeeTopUp={state.onStartRegistrationFeeTopUp}
        onCancelRegistrationFeeTopUp={state.onCancelRegistrationFeeTopUp}
        onRegistrationFeeTopUpSuccess={state.onRegistrationFeeTopUpSuccess}
        createdMarketConditionId={state.createdMarketConditionId}
        createdMarketOutcomeCount={state.createdMarketOutcomeCount}
        createdMarketBaseAsset={state.createdMarketBaseAsset}
        createdMarketDivisibility={state.createdMarketDivisibility}
      />
    </>
  );
}
