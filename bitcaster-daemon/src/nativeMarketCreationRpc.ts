import { createHash } from 'node:crypto'
import {
  MAX_CONDITION_REGISTRATION_FEE_SUBUNITS,
  prepareNumericMarket,
  MintError,
  isRegistrationFeeRefusal,
  EngineClientError,
  CreateMarketError,
  verifyNumericCreationMint,
  requireNumericMarketRegistration,
  readMarketCreationMintRegistration,
  registerCtfCondition,
  createMarketViaEngine,
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
  normalizeMarketCreationInput,
  parseCtfSettingsFromMintInfo,
  readPublicMintMetadata,
  registrationFeeForPolicy,
  requiredMarketCreationOutcomeCollections,
  validateMarketCreateEngineUrl,
} from '@bitcaster-market/client-sdk'
import { WalletOperationTooLargeError } from '@bitcaster-market/client-sdk/walletOperationSize'
import { NUMERIC_OUTCOMES } from '@bitcaster-market/client-sdk/ctfNumericCondition'
import {
  currentNativeRegistrationFee,
  prepareNativeConditionRegistrationFee,
} from './nativeConditionRegistrationFee.ts'
import { COMBINE_PROOFS } from './walletOperationAdvice.ts'
import { ApprovedWalletDebitExceededError } from './approvedWalletDebit.ts'
import { createAuthenticatedBitcasterEngineClient } from './engineClient.ts'
import { DaemonDurableOutgoingCashuCoordinator } from './durableOutgoingCashuCoordinator.ts'
import { publishNativeOracleBackup } from './nativeOracleBackup.ts'
import { publishNativeOracleBackupEvent } from './nativeOracleBackupRelay.ts'
import { completeNativeMarketCreation } from './nativeMarketCreation.ts'
import {
  createNativeOracleCreationStore,
  NativeOracleSignerUnavailableError,
} from './nativeOracleCreationStore.ts'
import {
  NativeOracleSignerRequiredError,
  assertNewNativeMarketCreationInput,
} from './nativeMarketOracle.ts'
import { createNativeOracleHelperAdapter } from './nativeOracleHelper.ts'
import { normalizeOracleRelayUrls } from './nativeOraclePublication.ts'
import type { NativeMarketCreationInput } from './nativeMarketOracle.ts'
import { readMarketThumbnailFile } from '@bitcaster-market/client-sdk/marketThumbnailFile'
import { profileDir, readProfile, type DaemonProfile } from './profile.ts'
import { readSecrets, readSelectedDaemonSigner, type DaemonSecrets } from './secrets.ts'
import { createWallet, type WalletOpsDependencies } from './walletOps.ts'
import type { DaemonCommand, DaemonResponse } from './protocol.ts'

const creating = new Map<string, Promise<DaemonResponse>>()

type CreationCommand = Extract<
  DaemonCommand,
  {
    method:
      | 'market.create-numeric'
      | 'market.create-native'
      | 'market.creation-resume'
      | 'market.creation-status'
      | 'market.creation-quote'
  }
>

export async function dispatchNativeMarketCreation(
  command: CreationCommand,
  deps: WalletOpsDependencies,
): Promise<DaemonResponse> {
  try {
    return await runNativeMarketCreationCommand(command, deps)
  } catch (error) {
    if (
      error instanceof NativeOracleSignerRequiredError ||
      error instanceof NativeOracleSignerUnavailableError
    )
      return { ok: false, code: 'oracle-signer-required', error: error.message }
    if (error instanceof ApprovedWalletDebitExceededError)
      return {
        ok: false,
        code: 'market-creation-debit-exceeded',
        error:
          command.method === 'market.create-numeric'
            ? 'The fee exceeds the approved debit.'
            : 'The registration fee exceeds the approved wallet debit. Check creation-status. Use creation-quote before approving a registration fee, then retry the same creation ID.',
      }
    if (error instanceof WalletOperationTooLargeError)
      return { ok: false, code: error.code, error: `${error.message} ${COMBINE_PROOFS}` }
    // Mint errors can echo submitted fee proofs. Do not forward raw downstream error text.
    return {
      ok: false,
      code: 'market-creation-incomplete',
      error:
        command.method === 'market.create-numeric'
          ? 'Retry numeric creation with the same inputs.'
          : 'Market creation did not complete. Check creation-status and retry the same creation ID. Use creation-quote before approving a registration fee.',
    }
  }
}

async function runNativeMarketCreationCommand(
  command: CreationCommand,
  deps: WalletOpsDependencies,
): Promise<DaemonResponse> {
  const profile = await readProfile()
  const secrets = await readSecrets()
  if (!profile || !secrets) return { ok: false, error: 'daemon profile is not initialized' }
  let store: ReturnType<typeof createNativeOracleCreationStore> | undefined
  const getStore = () => (store ??= createNativeOracleCreationStore(profileDir()))
  if (command.method === 'market.creation-status') {
    const record = await getStore().readCreation(command.params.creationId)
    return {
      ok: true,
      result:
        record === null
          ? null
          : {
              creationId: record.creationId,
              eventId: record.eventId,
              conditionId: record.announcement?.conditionId ?? null,
              announcementPrepared: record.announcement !== null,
              chosenOutcome: record.chosenOutcome,
              attestationPrepared: record.attestation !== null,
              relayPublished: record.relayPublished,
              // The native resolution saves the evidence of the mint record in `engineEvidence`.
              mintRecorded: record.engineEvidence !== null,
              explanationPrepared: record.explanationEventJson !== null,
              explanationDraftSaved: record.explanationDraft !== null,
              explanationRelayPublished: record.explanationRelayPublished,
              mintRegistered: record.marketCreation?.mintConfirmed ?? false,
              engineRegistered: record.marketCreation?.engineResult != null,
            },
    }
  }
  if (command.method === 'market.create-native' && !(await readSelectedDaemonSigner()).enabled)
    return { ok: false, error: 'Application signer is disconnected.' }
  const validation = validateMarketCreateEngineUrl(profile.engineBaseUrl, true)
  if (!validation.ok) return { ok: false, error: validation.error, code: validation.code }
  if (!deps.getCustodyFence)
    return { ok: false, error: 'Market creation requires custody authority.' }
  const getCustodyFence = deps.getCustodyFence
  let coordinator: DaemonDurableOutgoingCashuCoordinator | undefined
  const payment = {
    get coordinator() {
      return (coordinator ??= new DaemonDurableOutgoingCashuCoordinator(
        profileDir(),
        getCustodyFence,
        deps,
      ))
    },
  }
  if (command.method === 'market.create-numeric')
    return createNumeric(command.params, profile, secrets, deps, payment.coordinator)
  if (command.method === 'market.creation-quote') {
    const registration = await readRegistrationPolicy(profile.mintUrl, command.params.outcomes)
    if (registration.requiredFeeMsat === 0)
      return {
        ok: true,
        result: {
          requiredFeeMsat: 0,
          sendPreparationFeeMsat: 0,
          totalWalletDebitMsat: 0,
        },
      }
    const wallet = createWallet(profile.mintUrl, secrets, deps, 'sat', 'msat')
    await wallet.loadMint()
    const quote = await payment.coordinator.quoteSend({
      amountMsat: registration.requiredFeeMsat,
      mintUrl: profile.mintUrl,
      wallet,
    })
    return { ok: true, result: { requiredFeeMsat: registration.requiredFeeMsat, ...quote } }
  }
  let thumbnail =
    command.params.thumbnailPath === undefined
      ? undefined
      : await readMarketThumbnailFile(command.params.thumbnailPath)
  let input: NativeMarketCreationInput
  if (command.method === 'market.creation-resume') {
    const record = await getStore().readCreation(command.params.creationId)
    if (record === null) return { ok: false, error: 'Native market creation was not found.' }
    thumbnail ??= record.marketCreation?.thumbnail ?? undefined
    input = {
      ...JSON.parse(record.canonicalInput),
      creationId: record.creationId,
      eventId: record.eventId,
    }
    if (
      input.destination.engineBaseUrl !== profile.engineBaseUrl ||
      input.destination.mintUrl !== profile.mintUrl
    ) {
      return { ok: false, error: 'Resume requires the original engine and mint configuration.' }
    }
  } else {
    const saved = await getStore().readCreation(command.params.creationId)
    const destination = {
      engineBaseUrl: profile.engineBaseUrl,
      mintUrl: profile.mintUrl,
      relayUrls: normalizeOracleRelayUrls(command.params.relayUrls),
    }
    const normalized =
      saved === null
        ? assertNewNativeMarketCreationInput({
            market: command.params.market,
            eventId: command.params.eventId,
            destination,
          })
        : normalizeMarketCreationInput(command.params.market)
    thumbnail ??= saved?.marketCreation?.thumbnail ?? undefined
    const registration =
      saved === null
        ? await readRegistrationPolicy(profile.mintUrl, normalized.outcomeLabels)
        : (JSON.parse(saved.canonicalInput) as NativeMarketCreationInput).registration
    input = {
      creationId: command.params.creationId,
      eventId: command.params.eventId,
      market: command.params.market,
      registration,
      destination: {
        ...destination,
        ...(thumbnail === undefined
          ? {}
          : {
              thumbnailSha256: createHash('sha256')
                .update(thumbnail.data as Uint8Array)
                .digest('hex'),
              thumbnailFilename: thumbnail.filename,
              thumbnailContentType: thumbnail.contentType,
            }),
      },
    }
  }
  const savedCreation = await getStore().readCreation(input.creationId)
  const walletId = deriveDurableCustodyWalletId(Buffer.from(secrets.walletSeedHex, 'hex'))
  const walletScopeId = deriveDurableCustodyScopeId({ scopeKind: 'wallet', walletId })
  if (
    savedCreation !== null &&
    (savedCreation.walletId !== walletId || savedCreation.walletScopeId !== walletScopeId)
  )
    return { ok: false, error: 'Resume requires the original wallet.' }
  const creationSigner =
    savedCreation === null
      ? { publicKeyHex: secrets.nostrPublicKeyHex, secretKeyHex: secrets.nostrSecretKeyHex }
      : await getStore().readCreationSigner(input.creationId)
  const wallet =
    input.registration.requiredFeeMsat > 0
      ? createWallet(profile.mintUrl, secrets, deps, 'sat', 'msat')
      : undefined
  if (wallet) await wallet.loadMint()
  const result = await completeNativeMarketCreation(
    {
      oracle: {
        get store() {
          return getStore()
        },
        helper: createNativeOracleHelperAdapter(),
        oracleSecretKeyHex: creationSigner.secretKeyHex,
        nonceSeedHex: secrets.nativeOracleNonceSeedHex,
      },
      get coordinator() {
        return payment.coordinator
      },
      wallet,
      readFee: async (outcomes) =>
        (await readRegistrationPolicy(profile.mintUrl, outcomes)).requiredFeeMsat,
      createWallet: (source) =>
        createWallet(profile.mintUrl, secrets, deps, 'sat', 'msat', undefined, source),
      seed: Buffer.from(secrets.walletSeedHex, 'hex'),
      engine: createAuthenticatedBitcasterEngineClient({
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: creationSigner.secretKeyHex,
      }),
      creatorPubkey: creationSigner.publicKeyHex,
    },
    input,
    { thumbnail, maxWalletDebitMsat: command.params.maxWalletDebitMsat },
  )
  // Owner installation has completed. Backup does not affect fees or the primary result.
  try {
    const owner = await getStore().readCreation(input.creationId)
    if (
      result.status === 'created' &&
      owner?.announcement !== null &&
      owner?.announcement !== undefined
    )
      await publishNativeOracleBackup(
        {
          store: getStore(),
          helper: createNativeOracleHelperAdapter(),
          nowSeconds: () => Math.floor(Date.now() / 1000),
          publishRelay: publishNativeOracleBackupEvent,
        },
        owner.announcement.conditionId,
      )
  } catch {
    /* Pending preparation is reconstructed from durable owner status. */
  }
  return { ok: true, result }
}

async function readRegistrationPolicy(mintUrl: string, outcomes: readonly string[]) {
  normalizeMarketCreationInput({
    title: 'Quote',
    description: 'Quote',
    outcomeType: 'categorical',
    outcomeDetails: outcomes.map((name) => ({ name })),
    maturityEpoch: 1,
    categoryTags: [],
    baseAsset: 'sat',
  })
  const { info } = await readPublicMintMetadata(mintUrl)
  const settings = parseCtfSettingsFromMintInfo(info as unknown as Record<string, unknown>)
  const requiredFeeMsat = registrationFeeForPolicy(outcomes, settings, 'msat')
  if (requiredFeeMsat > MAX_CONDITION_REGISTRATION_FEE_SUBUNITS)
    throw new Error('Mint registration fee exceeds the supported limit.')
  return {
    requiredFeeMsat,
    ...(settings.defaultKeysetCreation === 'none'
      ? { outcomeCollections: requiredMarketCreationOutcomeCollections(outcomes) }
      : {}),
  }
}

async function createNumeric(
  params: Extract<CreationCommand, { method: 'market.create-numeric' }>['params'],
  profile: DaemonProfile,
  secrets: DaemonSecrets,
  deps: WalletOpsDependencies,
  coordinator: DaemonDurableOutgoingCashuCoordinator,
): Promise<DaemonResponse> {
  let market: ReturnType<typeof prepareNumericMarket>
  try {
    if (
      (params.step !== 'mint' && params.step !== 'engine') ||
      !Number.isSafeInteger(params.maxWalletDebitMsat) ||
      params.maxWalletDebitMsat < 0
    )
      throw new Error()
    market = prepareNumericMarket(params)
  } catch {
    return { ok: false, code: 'invalid-numeric-creation', error: 'Invalid numeric market request.' }
  }
  const { conditionId, metadata } = market
  const ended = () => Date.now() >= params.maturityEpoch * 1000
  const result = (state: 'absent' | 'mint' | 'engine' | 'uncertain', code?: string) => ({
    ok: true as const,
    result: { conditionId, state, ...(code && { code }) },
  })
  const seed = Buffer.from(secrets.walletSeedHex, 'hex')
  const walletId = deriveDurableCustodyWalletId(seed)
  const scopeId = deriveDurableCustodyScopeId({ scopeKind: 'wallet', walletId })
  if (deps.getCustodyFence!().scopeId !== scopeId)
    return { ok: false, error: 'Market creation requires the selected wallet.' }
  const { mintUrl, engineBaseUrl } = profile
  const walletFor = (source?: import('@cashu/cashu-ts').CounterSource) =>
    createWallet(mintUrl, secrets, deps, 'sat', 'msat', undefined, source)
  const fetchStep: typeof fetch = (url, init) =>
    fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10000) })
  const lookup = () => readMarketCreationMintRegistration(mintUrl, conditionId, fetchStep)
  // The daemon owns the profile. Concurrent calls must look again after the first write.
  const run = (creating.get(conditionId) ?? Promise.resolve()).then(step, step)
  creating.set(conditionId, run)
  try {
    return await run
  } finally {
    if (creating.get(conditionId) === run) creating.delete(conditionId)
  }

  async function step() {
    let reason = 'mint-unavailable'
    try {
      let record = await lookup()
      reason = 'fee-pending'
      const { attempt, transferId, saved, costs } = await currentNativeRegistrationFee(
        coordinator,
        conditionId,
        mintUrl,
      )
      const maxWalletDebitMsat = params.maxWalletDebitMsat - costs
      if (saved && saved.mintUrl !== mintUrl) return result('uncertain', 'different-mint')
      let wallet: ReturnType<typeof walletFor> | undefined
      if (record === null) {
        if (saved?.deliveryState === 'reclaim-prepared') {
          wallet = walletFor()
          await wallet.loadMint()
          await coordinator.reclaim({ transferId, wallet })
          return result('absent', '13044')
        }
        if (params.step === 'engine') return result('absent', 'missing-condition')
        if (ended()) return result('absent', 'ended')
        const requiredFeeMsat = saved
          ? Number(saved.requestedAmount)
          : (await readRegistrationPolicy(mintUrl, NUMERIC_OUTCOMES)).requiredFeeMsat
        if (requiredFeeMsat > maxWalletDebitMsat)
          throw new ApprovedWalletDebitExceededError('Numeric fee exceeds the approved debit.')
        if (ended()) return result('absent', 'ended')
        if (requiredFeeMsat) {
          wallet = walletFor()
          await wallet.loadMint()
        }
        const fee = await prepareNativeConditionRegistrationFee(
          { coordinator },
          {
            creationId: conditionId,
            mintUrl,
            requiredFeeMsat,
            seed,
            wallet,
            createWallet: walletFor,
            maxWalletDebitMsat,
            attempt,
          },
        )
        if (fee.kind === 'pending' || fee.kind === 'already-spent')
          return result('uncertain', 'fee-' + fee.kind)
        if (ended()) return result('absent', 'ended')
        let refusal: unknown
        reason = await registerCtfCondition(
          {
            ...market,
            collateral: 'msat',
            ...(fee.kind === 'prepared' ? { fee: fee.feeProofs } : {}),
          },
          { fetch: fetchStep, endpoint: mintUrl.replace(/\/+$/, '') + '/v1/conditions' },
        ).then(
          () => 'mint-unconfirmed',
          (error) => {
            refusal = error
            return creationCode(error)
          },
        )
        record = await lookup()
        if (record === null) {
          if (isRegistrationFeeRefusal(refusal) && fee.kind === 'prepared') {
            const id = fee.transferId
            await coordinator.reclaimRegistrationFee(seed, id, mintUrl, wallet!, walletFor)
          }
          return result('absent', reason)
        }
      }
      reason = 'different-condition'
      const condition = verifyNumericCreationMint(market, mintUrl, record)
      reason = 'fee-pending'
      if (wallet || saved?.deliveryState === 'delivery-pending') {
        if (!wallet) {
          wallet = walletFor()
          await wallet.loadMint()
        }
        await coordinator.classifyBearerTransfer({ transferId, wallet })
      }
      if (params.step === 'mint') return result('mint')
      const engine = createAuthenticatedBitcasterEngineClient({
        baseUrl: engineBaseUrl,
        fetchImpl: fetchStep,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      reason = 'engine-unavailable'
      let registration = await engine.getMarketRegistration(conditionId)
      if (registration === null) {
        if (ended()) return result('mint', 'ended')
        reason = await createMarketViaEngine(engine, conditionId, metadata).then(
          () => 'engine-unconfirmed',
          creationCode,
        )
        registration = await engine.getMarketRegistration(conditionId)
      }
      if (registration === null) return result('mint', reason)
      reason = 'different-registration'
      requireNumericMarketRegistration(registration, conditionId, condition)
      return result('engine')
    } catch (error) {
      if (error instanceof ApprovedWalletDebitExceededError) throw error
      if (error instanceof WalletOperationTooLargeError) throw error
      return result('uncertain', creationCode(error, reason))
    }
  }
}

function creationCode(error: unknown, fallback = 'unconfirmed') {
  if (error instanceof MintError) {
    if (Number.isSafeInteger(error.code) && error.code > 0) return String(error.code)
  } else if (error instanceof EngineClientError || error instanceof CreateMarketError) {
    if (error.code && /^[a-z][a-z0-9_-]{0,63}$/.test(error.code)) return error.code
  } else return fallback
  return error.status && error.status >= 400 ? String(error.status) : fallback
}
