import {
  checkOnchainWithdrawal,
  checkOnchainMeltQuote,
} from '@bitcaster-market/client-sdk/onchainWithdrawalInput'
import type { Bolt11Network } from '@bitcaster-market/client-sdk/lnurlPay'
import {
  Amount,
  normalizeMintUrl,
  type MeltQuoteOnchainResponse,
  type CounterSource,
  type OperationCounters,
  type MeltPreview,
  type MeltQuoteResponse,
  type Proof,
} from '@cashu/cashu-ts'
import {
  deriveDurableCustodyArtifactFingerprint,
  deriveDurableCustodyWalletId,
} from '@bitcaster-market/client-sdk/durableCustody'
import type { DurableWalletMeltUnpaidReason } from '@bitcaster-market/client-sdk/durableWalletMelt'
import { serializeDurableWalletMeltOperation } from '@bitcaster-market/client-sdk/durableWalletOperation'
import {
  computeInputFeeSubunitsForProofs,
  amountToNumber,
  sumProofs,
} from '@bitcaster-market/client-sdk/proofSelection'
import {
  isWalletPaymentOperationId,
  isWalletPaymentQuote,
  type WalletPaymentQuote,
} from '@bitcaster-market/client-sdk/walletPaymentQuote'
import { bolt11InvoiceAmountMsat } from '@bitcaster-market/client-sdk/mintPaymentLimits'
import type { DaemonCommand } from './protocol.ts'
import type { DaemonProfile } from './profile.ts'
import {
  assertNativeMintPaymentAmount,
  explainNativeMintAmountRefusal,
  type ReadMintInfo,
} from './nativeMintPaymentLimits.ts'
import { profileDir } from './profile.ts'
import {
  createWallet,
  type CashuWalletLike,
  type WalletOpsDependencies,
  type WalletOpsSecrets,
} from './walletOps.ts'
import type { CustodyScopeFence } from './profileFencing.ts'
import {
  readSpendableWalletProofsFenced,
  CustodyRepairRequiredError,
  guardedDaemonCounterTranscript,
  DaemonCounterSnapshotConflictError,
} from './state.ts'
import { assertNewWalletOperationFits } from '@bitcaster-market/client-sdk/walletOperationSize'
import type { SeedCounterRestoreClient } from '@bitcaster-market/client-sdk/seedCounterGapScan'
import type { StateSqliteFaultPhase } from './stateSqlite.ts'
import { createDaemonStateSqliteSession } from './stateSqlite.ts'
import { DurableCustodySqliteStore } from './durableCustodySqliteStore.ts'
import { withDurableCustodyFencedRead } from './durableCustodyUnitOfWork.ts'
import {
  NativeWalletMeltCoordinator,
  checkedMeltReserve,
  type NativeMeltQuote,
  type NativeWalletMeltApprovalContext,
  type NativeWalletMeltResult,
  type NativeWalletMeltStatusProjection,
  type NativeWalletMeltWallet,
} from './nativeWalletMeltCoordinator.ts'

const WALLET_MELT_OPERATION_PREFIX = 'wallet-melt:'

export interface NativeWalletPaymentWallet extends NativeWalletMeltWallet {
  readonly mint?: SeedCounterRestoreClient
  loadMint(): Promise<unknown>
  createMeltQuoteOnchain(address: string, amount: number): Promise<MeltQuoteOnchainResponse>
  createMeltQuoteBolt11(invoice: string): Promise<MeltQuoteResponse>
  prepareMelt(
    method: 'bolt11' | 'onchain',
    quote: NativeMeltQuote,
    proofs: readonly Proof[],
    config?: {
      readonly keysetId: string
      readonly onCountersReserved: (range: OperationCounters) => void
    },
  ): Promise<MeltPreview<NativeMeltQuote>>
  selectProofsToSend(
    proofs: Proof[],
    amountToSend: number,
    includeFees?: boolean,
    exactMatch?: boolean,
  ): { readonly keep: Proof[]; readonly send: Proof[] }
}

class InsufficientPaymentFunds extends Error {}

export class WithdrawalError extends Error {
  feeOptions?: readonly ReturnType<typeof checkOnchainMeltQuote>[]
}

export type NativeWalletPaymentQuoteView = WalletPaymentQuote

export interface NativeWalletPaymentApproval extends WalletPaymentQuote {
  readonly approvedMaxDebitMsat: number
}

export type NativeWalletPaymentResult =
  | {
      readonly operationId: string
      readonly state: 'paid' | 'pending'
      readonly outpoint?: string | null
      readonly changeCount: number
    }
  | {
      readonly operationId: string
      readonly state: 'unpaid'
      /** Null when an earlier call ended the payment: the saved state holds no reason. */
      readonly unpaidReason: DurableWalletMeltUnpaidReason | null
      readonly changeCount: 0
    }

export interface NativeWalletPaymentRecoveryItem {
  readonly operationId: string
  readonly outcome: 'recovered' | 'confirming' | 'pending' | 'error'
  readonly error?: string
}

export interface NativeWalletPaymentRecoveryPage {
  readonly outcomes: readonly NativeWalletPaymentRecoveryItem[]
  readonly nextCursor: string | null
  readonly hasMore: boolean
}

export interface NativeWalletPaymentOpsOptions {
  readonly network?: Bolt11Network
  readonly profile: DaemonProfile
  readonly secrets: WalletOpsSecrets
  readonly getFence: () => CustodyScopeFence
  readonly deps?: WalletOpsDependencies
  readonly directory?: string
  readonly now?: () => number
  readonly observePrepared?: (
    operation: Readonly<ReturnType<typeof serializeDurableWalletMeltOperation>>,
  ) => Promise<void>
  readonly injectPreparationFault?: (phase: StateSqliteFaultPhase) => void
  readonly walletFor?: (
    mintUrl: string,
    unit: 'msat',
    counterSource?: CounterSource,
  ) => Promise<NativeWalletPaymentWallet> | NativeWalletPaymentWallet
  /** Read mint info for the NUT-05 limit check. Omit it to let the mint enforce its limits alone. */
  readonly readMintInfo?: ReadMintInfo
}

/** Native wallet payment quotes and saved melt operations for the configured mint. */
export class NativeWalletPaymentOps {
  readonly #network: Bolt11Network
  readonly #profile: DaemonProfile
  readonly #secrets: WalletOpsSecrets
  readonly #getFence: () => CustodyScopeFence
  readonly #deps: WalletOpsDependencies
  readonly #directory: string
  readonly #now: () => number
  readonly #walletFor: NonNullable<NativeWalletPaymentOpsOptions['walletFor']> | undefined
  readonly #observePrepared: NativeWalletPaymentOpsOptions['observePrepared']
  readonly #injectPreparationFault: NativeWalletPaymentOpsOptions['injectPreparationFault']
  readonly #readMintInfo: ReadMintInfo | undefined
  readonly #coordinator: NativeWalletMeltCoordinator

  constructor(options: NativeWalletPaymentOpsOptions) {
    this.#network = options.network ?? 'bitcoin'
    this.#profile = options.profile
    this.#secrets = options.secrets
    this.#getFence = options.getFence
    this.#deps = {
      ...options.deps,
      getCustodyFence: options.deps?.getCustodyFence ?? options.getFence,
    }
    this.#directory = options.directory ?? profileDir()
    this.#now = options.now ?? Date.now
    this.#walletFor = options.walletFor
    this.#observePrepared = options.observePrepared
    this.#injectPreparationFault = options.injectPreparationFault
    this.#readMintInfo = options.readMintInfo
    this.#coordinator = new NativeWalletMeltCoordinator(
      this.#directory,
      options.getFence,
      this.#now,
      this.#destination.bind(this),
    )
  }

  /** Inspect the exact invoice and spendable input fee without preparing outputs or reserving funds. */
  async quote(input: { readonly invoice: string }): Promise<NativeWalletPaymentQuoteView> {
    requireInvoice(input.invoice)
    const mintUrl = requireConfiguredMint(this.#profile)
    const limitCheck = {
      readMintInfo: this.#readMintInfo,
      mintUrl,
      direction: 'withdrawal',
      amountMsat: readableInvoiceAmountMsat(input.invoice),
    } as const
    await assertNativeMintPaymentAmount(limitCheck)
    const wallet = await this.#loadedWallet(mintUrl)
    const quote = await explainNativeMintAmountRefusal(limitCheck, () =>
      wallet.createMeltQuoteBolt11(input.invoice),
    )
    return this.#view(mintUrl, wallet, quote, input.invoice, {
      feeReserveMsat: amountToNumber(quote.fee_reserve),
    })
  }

  #destination(address: string, amountMsat: number) {
    const checked = checkOnchainWithdrawal(address, { network: this.#network, amountMsat })
    if (checked.ok) return checked.address
    if (checked.problem === 'wrong-network')
      throw new WithdrawalError(`Address is not for ${this.#network}. Check --bitcoin-network.`)
    throw new WithdrawalError(`Invalid withdrawal (${checked.problem}).`)
  }

  async quoteOnchain(input: Extract<DaemonCommand, { method: 'wallet.onchain.quote' }>['params']) {
    const amountMsat = input.amountSat * 1000
    const address = this.#destination(input.address, amountMsat)
    const mintUrl = normalizeMintUrl(requireConfiguredMint(this.#profile))
    const check = {
      readMintInfo: this.#readMintInfo,
      mintUrl,
      direction: 'withdrawal',
      method: 'onchain',
      amountMsat,
    } as const
    await assertNativeMintPaymentAmount(check)
    const wallet = await this.#loadedWallet(mintUrl)
    const quote =
      input.quoteId === undefined
        ? await explainNativeMintAmountRefusal(check, () =>
            wallet.createMeltQuoteOnchain(address, amountMsat),
          )
        : await wallet.checkMeltQuote('onchain', input.quoteId)
    if (!('fee_options' in quote) || (input.quoteId !== undefined && quote.quote !== input.quoteId))
      throw new WithdrawalError('Invalid withdrawal quote.')
    if (!quote.fee_options?.length) throw new WithdrawalError('Mint supplied no fee options.')
    const feeOptions = quote.fee_options.map(
      ({ fee_index: feeIndex, estimated_blocks: estimatedBlocks }) => {
        if (!Number.isInteger(feeIndex) || feeIndex < 0 || feeIndex > 0xffff_ffff)
          throw new WithdrawalError('Invalid fee index.')
        if (!Number.isSafeInteger(estimatedBlocks) || estimatedBlocks < 0)
          throw new WithdrawalError('Invalid confirmation estimate.')
        return {
          ...checkOnchainMeltQuote(quote, { address, amountMsat, feeIndex }),
          estimatedBlocks,
        }
      },
    )
    if (input.feeIndex === undefined) {
      assertFreshQuote(quote, address, this.#now())
      return { quoteId: quote.quote, feeOptions }
    }
    const option = feeOptions.find((o) => o.feeIndex === input.feeIndex)
    if (!option) throw new WithdrawalError('Fee index is unavailable.')
    try {
      const consent = await this.#view(mintUrl, wallet, quote, address, option)
      return { consent, feeOptions }
    } catch (error) {
      if (!(error instanceof InsufficientPaymentFunds)) throw error
      const refusal = new WithdrawalError('Insufficient funds for the selected fee.')
      refusal.feeOptions = feeOptions
      throw refusal
    }
  }

  async #view(
    mintUrl: string,
    wallet: NativeWalletPaymentWallet,
    quote: NativeMeltQuote,
    invoice: string,
    { feeReserveMsat, feeIndex }: { feeReserveMsat: number; feeIndex?: number },
  ): Promise<WalletPaymentQuote> {
    assertFreshQuote(quote, invoice, this.#now())
    const selected = await selectCanonicalInputs({
      mintUrl,
      quote,
      feeReserveMsat,
      wallet,
      getFence: this.#getFence,
      now: this.#now,
    })
    const amountMsat = amountToNumber(quote.amount)
    const totalWalletDebitMsat = checkedAdd(
      checkedAdd(amountMsat, feeReserveMsat),
      selected.inputFeeMsat,
    )
    assertInputCoverage(selected.inputs, totalWalletDebitMsat)
    return {
      operationId: meltOperationId(mintUrl, quote),
      walletId: deriveDurableCustodyWalletId(Buffer.from(this.#secrets.walletSeedHex, 'hex')),
      mintUrl,
      unit: 'msat',
      method: feeIndex === undefined ? 'bolt11' : 'onchain',
      ...(feeIndex !== undefined && { feeIndex }),
      invoice,
      quoteId: quote.quote,
      amountMsat,
      feeReserveMsat,
      selectedInputFeeMsat: selected.inputFeeMsat,
      totalWalletDebitMsat,
      expiryUnixSeconds: quote.expiry,
      state: 'UNPAID',
    }
  }

  /** Prepare and execute one explicitly approved payment, or retry its saved exact operation. */
  async pay(input: NativeWalletPaymentApproval): Promise<NativeWalletPaymentResult> {
    const approval = requirePaymentApproval(input, this.#profile, this.#secrets)
    if (
      approval.method === 'onchain' &&
      this.#destination(approval.invoice, approval.amountMsat) !== approval.invoice
    )
      throw new WithdrawalError('Invalid withdrawal address.')
    const capturedFence = this.#getFence()
    const requireCurrent = () => assertOperationFence(capturedFence, this.#getFence())
    if (capturedFence.scopeId !== `custody:wallet:${approval.walletId}`)
      throw new Error('native wallet payment wallet scope conflicts')
    const saved = await this.#coordinator.readStatus(approval.operationId)
    requireCurrent()
    if (saved !== null) {
      assertSavedApproval(saved, approval)
      const wallet = isLocallyComplete(saved)
        ? terminalOnlyWallet()
        : await this.#loadedWallet(approval.mintUrl)
      requireCurrent()
      return this.#execute(approval.operationId, wallet)
    }

    return this.#payNewApproval(approval, capturedFence)
  }

  /** Return only the validated local operation and approval facts. This method never pays. */
  async status(input: {
    readonly operationId: string
  }): Promise<NativeWalletMeltStatusProjection | null> {
    requireOperationId(input.operationId)
    return this.#coordinator.readStatus(input.operationId)
  }

  /** Recover one bounded page from the shared custody active-work index. */
  async recoverActivePage(input: {
    readonly cursor: string | null
  }): Promise<NativeWalletPaymentRecoveryPage> {
    const fence = this.#getFence()
    const active = await withDurableCustodyFencedRead(
      createDaemonStateSqliteSession(this.#directory),
      fence,
      this.#now(),
      (database) =>
        new DurableCustodySqliteStore(database).listActiveWorkPage(fence.scopeId, input.cursor),
    )
    const outcomes: NativeWalletPaymentRecoveryItem[] = []
    for (const row of active.rows) {
      try {
        const saved = await this.#coordinator.readActiveMeltStatus(row.operationId)
        if (saved === null) continue
        const wallet = isLocallyComplete(saved)
          ? terminalOnlyWallet()
          : await this.#loadedWallet(saved.mintUrl)
        try {
          // Paid and unpaid are both final: an unpaid payment released its inputs.
          const result = await this.#coordinator.recover({ operationId: saved.operationId, wallet })
          outcomes.push({
            operationId: saved.operationId,
            outcome: result.state === 'pending' ? 'confirming' : 'recovered',
          })
        } catch (error) {
          if (error instanceof Error && error.cause instanceof WithdrawalError) {
            const { operationId } = saved
            outcomes.push({ operationId, outcome: 'error', error: error.cause.message })
            continue
          }
          const current = await this.#coordinator.readStatus(saved.operationId)
          outcomes.push({
            operationId: saved.operationId,
            outcome:
              current !== null &&
              current.operationState !== 'aborted' &&
              current.resultState !== 'applied'
                ? 'pending'
                : 'error',
            ...(current === null ||
            current.operationState === 'aborted' ||
            current.resultState === 'applied'
              ? { error: 'native wallet payment recovery failed' }
              : {}),
          })
        }
      } catch {
        outcomes.push({
          operationId: row.operationId,
          outcome: 'error',
          error: 'native wallet payment recovery failed',
        })
      }
    }
    return {
      outcomes,
      nextCursor: active.nextCursor,
      hasMore: active.nextCursor !== null,
    }
  }

  async #payNewApproval(
    approval: NativeWalletPaymentApproval,
    capturedFence: CustodyScopeFence,
  ): Promise<NativeWalletPaymentResult> {
    const requireOperationFence = () => assertOperationFence(capturedFence, this.#getFence())
    requireOperationFence()
    const wallet = await this.#loadedWallet(approval.mintUrl)
    if (approval.method === 'onchain')
      await assertNativeMintPaymentAmount({
        ...approval,
        direction: 'withdrawal',
        readMintInfo: this.#readMintInfo,
      })
    const quote = await wallet.checkMeltQuote(approval.method, approval.quoteId)
    assertApprovalQuote(approval, quote, this.#now())
    const selected = await selectCanonicalInputs({
      mintUrl: approval.mintUrl,
      quote,
      feeReserveMsat: approval.feeReserveMsat,
      wallet,
      getFence: requireOperationFence,
      now: this.#now,
    })
    const totalWalletDebitMsat = checkedAdd(
      checkedAdd(approval.amountMsat, approval.feeReserveMsat),
      selected.inputFeeMsat,
    )
    if (totalWalletDebitMsat > approval.approvedMaxDebitMsat) {
      throw new Error('native wallet payment exceeds the approved maximum debit')
    }
    assertInputCoverage(selected.inputs, totalWalletDebitMsat)
    const approvalContext: NativeWalletMeltApprovalContext = {
      invoice: approval.invoice,
      expiryUnixSeconds: approval.expiryUnixSeconds,
      amountMsat: approval.amountMsat,
      feeReserveMsat: approval.feeReserveMsat,
      quotedSelectedInputFeeMsat: approval.selectedInputFeeMsat,
    }
    const overage =
      selected.inputs.reduce((total, proof) => total + BigInt(amountToNumber(proof.amount)), 0n) -
      BigInt(amountToNumber(quote.amount))
    if (overage === 0n) {
      let callbacks = 0
      const preview = await wallet.prepareMelt(approval.method, quote, selected.inputs, {
        keysetId: wallet.getKeyset().id,
        onCountersReserved: () => {
          callbacks += 1
        },
      })
      if (callbacks !== 0 || preview.outputData.length !== 0)
        throw new Error('native wallet payment no-change plan conflicts')
      if (preview.quote.quote !== approval.quoteId) throw new Error('Payment preview changed quote')
      const operation = serializeDurableWalletMeltOperation({
        feeIndex: approval.feeIndex,
        operationId: approval.operationId,
        mintUrl: approval.mintUrl,
        unit: 'msat',
        preview,
      })
      await this.#observePrepared?.(structuredClone(operation))
      await this.#coordinator.prepare({
        operation,
        wallet,
        approvalContext,
        approvedMaxDebitMsat: approval.approvedMaxDebitMsat,
        operationFence: requireOperationFence(),
        injectFault: this.#injectPreparationFault,
      })
      requireOperationFence()
      return this.#execute(approval.operationId, wallet)
    }
    const selectedKeyset = wallet.getKeyset()
    const pinned = {
      id: selectedKeyset.id,
      unit: selectedKeyset.unit,
      keys: { ...selectedKeyset.keys },
      fee: selectedKeyset.fee,
      expiry: selectedKeyset.expiry,
      conditional: selectedKeyset.conditional,
    }
    if (
      !/^01[0-9a-f]{64}$/.test(pinned.id) ||
      pinned.unit !== 'msat' ||
      pinned.conditional !== undefined ||
      selectedKeyset.verify?.() !== true
    )
      throw new Error('native wallet payment output keyset is invalid')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const transcript = await guardedDaemonCounterTranscript(
        {
          storage: createDaemonStateSqliteSession(this.#directory),
          mutation: { fence: requireOperationFence(), observedAtMs: this.#now() },
          keysetIds: [pinned.id],
          binding: { normalizedMint: approval.mintUrl, unit: 'msat' },
        },
        Buffer.from(this.#secrets.walletSeedHex, 'hex'),
        wallet.mint,
      )
      const draftWallet = await this.#loadedWallet(approval.mintUrl, transcript.counterSource)
      await draftWallet.ensureOperableKeysets?.(selected.inputs.map(({ id }) => id))
      const keyset = draftWallet.getKeyset(pinned.id)
      if (
        keyset.id !== pinned.id ||
        keyset.unit !== pinned.unit ||
        keyset.fee !== pinned.fee ||
        keyset.expiry !== pinned.expiry ||
        keyset.conditional !== undefined ||
        keyset.verify?.() !== true ||
        JSON.stringify(Object.entries(keyset.keys).sort()) !==
          JSON.stringify(Object.entries(pinned.keys).sort())
      )
        throw new Error('native wallet payment pinned keyset changed')
      let callbacks = 0
      let reserved: OperationCounters | undefined
      const preview = await draftWallet.prepareMelt(approval.method, quote, selected.inputs, {
        keysetId: pinned.id,
        onCountersReserved: (range) => {
          callbacks += 1
          reserved = range
        },
      })
      const allocations = transcript.allocations()
      const allocation = allocations[0]
      const expectedCount = overage > 0n ? Math.max((overage - 1n).toString(2).length, 1) : 0
      if (
        preview.outputData.length !== expectedCount ||
        (expectedCount === 0
          ? callbacks !== 0 || allocations.length !== 0
          : callbacks !== 1 ||
            allocations.length !== 1 ||
            !allocation ||
            !reserved ||
            allocation.keysetId !== pinned.id ||
            reserved.keysetId !== pinned.id ||
            allocation.start !== reserved.start ||
            allocation.count !== reserved.count ||
            reserved.next !== allocation.start + allocation.count ||
            reserved.count !== expectedCount) ||
        preview.outputData.some(
          (output) =>
            output.blindedMessage.id !== pinned.id ||
            amountToNumber(output.blindedMessage.amount) !== 0,
        )
      )
        throw new Error('native wallet payment change counter transcript conflicts')
      if (preview.quote.quote !== approval.quoteId) throw new Error('Payment preview changed quote')
      const operation = serializeDurableWalletMeltOperation({
        feeIndex: approval.feeIndex,
        operationId: approval.operationId,
        mintUrl: approval.mintUrl,
        unit: 'msat',
        preview,
      })
      await this.#observePrepared?.(structuredClone(operation))
      requireOperationFence()
      try {
        await this.#coordinator.prepare({
          operation,
          wallet: draftWallet,
          approvalContext,
          approvedMaxDebitMsat: approval.approvedMaxDebitMsat,
          counterTranscript: transcript,
          operationFence: requireOperationFence(),
          injectFault: this.#injectPreparationFault,
        })
        requireOperationFence()
        return this.#execute(approval.operationId, draftWallet)
      } catch (error) {
        requireOperationFence()
        if (!(error instanceof DaemonCounterSnapshotConflictError) || attempt === 2) throw error
      }
    }
    throw new Error('native wallet payment preparation exhausted')
  }

  async #execute(
    operationId: string,
    wallet: NativeWalletMeltWallet,
  ): Promise<NativeWalletPaymentResult> {
    try {
      return publicResult(await this.#coordinator.execute({ operationId, wallet }))
    } catch (error) {
      const current = await this.#coordinator.readStatus(operationId)
      if (
        current !== null &&
        current.operationState !== 'aborted' &&
        current.resultState !== 'applied'
      ) {
        return { operationId, state: 'pending', changeCount: 0 }
      }
      throw error
    }
  }

  async #loadedWallet(
    mintUrl: string,
    counterSource?: CounterSource,
  ): Promise<NativeWalletPaymentWallet> {
    const wallet = this.#walletFor
      ? await this.#walletFor(mintUrl, 'msat', counterSource)
      : (createWallet(
          mintUrl,
          this.#secrets,
          this.#deps,
          'sat',
          'msat',
          undefined,
          counterSource,
        ) as CashuWalletLike & NativeWalletPaymentWallet)
    await wallet.loadMint()
    return wallet
  }
}

function assertOperationFence(
  captured: CustodyScopeFence,
  current: CustodyScopeFence,
): CustodyScopeFence {
  if (
    current.scopeId !== captured.scopeId ||
    current.incarnationId !== captured.incarnationId ||
    current.fencingEpoch !== captured.fencingEpoch
  )
    throw new Error('native wallet payment operation fence changed')
  return current
}

async function selectCanonicalInputs(input: {
  readonly mintUrl: string
  readonly quote: NativeMeltQuote
  readonly feeReserveMsat: number
  readonly wallet: NativeWalletPaymentWallet
  readonly getFence: () => CustodyScopeFence
  readonly now: () => number
}): Promise<{ readonly inputs: Proof[]; readonly inputFeeMsat: number }> {
  const amountMsat = amountToNumber(input.quote.amount)
  const feeReserveMsat = input.feeReserveMsat
  const target = checkedAdd(amountMsat, feeReserveMsat)
  const available = await readSpendableWalletProofsFenced({
    mintUrl: input.mintUrl,
    asset: { kind: 'sats', baseAsset: 'sat', unit: 'msat' },
    mutation: { fence: input.getFence(), observedAtMs: input.now() },
  })
  const candidates = available.proofs.map(({ proof }) => proof as Proof)
  const selected = input.wallet.selectProofsToSend(candidates, target, true).send
  if (selected.length === 0) {
    // Proofs outside custody count in the balance, but a payment cannot spend them.
    if (sumProofs(candidates) + available.custodyRepairAmount >= target)
      throw new CustodyRepairRequiredError()
    throw new InsufficientPaymentFunds('native wallet payment has insufficient msat proofs')
  }
  // The mint returns an unused reserve in at most one blank output for each bit of the overage.
  const overage = BigInt(sumProofs(selected)) - BigInt(amountMsat)
  assertNewWalletOperationFits(selected, overage.toString(2).length)
  const fees: Record<string, number> = {}
  const ids = [...new Set(selected.map(({ id }) => id))]
  await input.wallet.ensureOperableKeysets?.(ids)
  for (const keysetId of ids) {
    const keyset = input.wallet.getKeyset(keysetId)
    if (
      !keyset ||
      keyset.id !== keysetId ||
      keyset.unit !== 'msat' ||
      keyset.conditional !== undefined ||
      keyset.verify?.() !== true ||
      !Number.isSafeInteger(keyset.fee) ||
      keyset.fee! < 0
    ) {
      throw new Error('native wallet payment keyset authority is invalid')
    }
    fees[keysetId] = keyset.fee!
  }
  return {
    inputs: selected,
    inputFeeMsat: computeInputFeeSubunitsForProofs(selected, fees),
  }
}

function assertFreshQuote(quote: NativeMeltQuote, invoice: string, nowMs: number): void {
  assertQuoteShape(quote, invoice)
  if (quote.state !== 'UNPAID' || quote.expiry <= Math.floor(nowMs / 1_000)) {
    throw new Error('native wallet payment quote is not currently payable')
  }
}

function assertApprovalQuote(
  approval: NativeWalletPaymentApproval,
  quote: NativeMeltQuote,
  nowMs: number,
): void {
  assertQuoteShape(quote, approval.invoice)
  if (
    quote.quote !== approval.quoteId ||
    amountToNumber(quote.amount) !== approval.amountMsat ||
    checkedMeltReserve(quote, approval) !== approval.feeReserveMsat ||
    quote.expiry !== approval.expiryUnixSeconds ||
    quote.expiry <= Math.floor(nowMs / 1_000) ||
    quote.state !== 'UNPAID'
  ) {
    throw new Error('native wallet payment quote changed or is not unpaid')
  }
}

function assertQuoteShape(quote: NativeMeltQuote, invoice: string): void {
  if (
    typeof quote.quote !== 'string' ||
    quote.quote.length === 0 ||
    quote.quote.length > 2_048 ||
    quote.unit !== 'msat' ||
    quote.request !== invoice ||
    !Number.isSafeInteger(quote.expiry) ||
    quote.expiry <= 0
  ) {
    throw new Error('native wallet payment quote authority is foreign or malformed')
  }
  const amountMsat = amountToNumber(quote.amount)
  if (amountMsat <= 0 || ('fee_reserve' in quote && amountToNumber(quote.fee_reserve) < 0)) {
    throw new Error('native wallet payment quote amounts are invalid')
  }
}

function requirePaymentApproval(
  value: NativeWalletPaymentApproval,
  profile: DaemonProfile,
  secrets: WalletOpsSecrets,
): NativeWalletPaymentApproval {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('native wallet payment approval is invalid')
  }
  if (!Object.hasOwn(value, 'approvedMaxDebitMsat')) {
    throw new Error('native wallet payment approval has unexpected fields')
  }
  const { approvedMaxDebitMsat, ...quote } = value
  if (!isWalletPaymentQuote(quote)) {
    throw new Error('native wallet payment approval is invalid')
  }
  requireInvoice(quote.invoice)
  const mintUrl = requireConfiguredMint(profile)
  const walletId = deriveDurableCustodyWalletId(Buffer.from(secrets.walletSeedHex, 'hex'))
  if (
    quote.walletId !== walletId ||
    quote.mintUrl !== (quote.method === 'onchain' ? normalizeMintUrl(mintUrl) : mintUrl) ||
    quote.operationId !== meltOperationIdFromView(quote)
  ) {
    throw new Error('native wallet payment approval is foreign')
  }
  positiveSafeInteger(approvedMaxDebitMsat, 'approved maximum debit')
  if (approvedMaxDebitMsat < quote.totalWalletDebitMsat) {
    throw new Error('native wallet payment approval is below the quoted total debit')
  }
  return { ...quote, approvedMaxDebitMsat }
}

function assertSavedApproval(
  saved: NativeWalletMeltStatusProjection,
  approval: NativeWalletPaymentApproval,
): void {
  if (
    saved.operationId !== approval.operationId ||
    saved.walletId !== approval.walletId ||
    saved.mintUrl !== approval.mintUrl ||
    saved.unit !== approval.unit ||
    saved.method !== approval.method ||
    saved.feeIndex !== approval.feeIndex ||
    saved.quoteId !== approval.quoteId ||
    saved.invoice !== approval.invoice ||
    saved.expiryUnixSeconds !== approval.expiryUnixSeconds ||
    saved.amountMsat !== approval.amountMsat ||
    saved.feeReserveMsat !== approval.feeReserveMsat ||
    saved.quotedSelectedInputFeeMsat !== approval.selectedInputFeeMsat ||
    saved.approvedMaxDebitMsat !== approval.approvedMaxDebitMsat
  ) {
    throw new Error('native wallet payment retry conflicts with saved quote or approval')
  }
}

function isLocallyComplete(status: NativeWalletMeltStatusProjection): boolean {
  return (
    status.resultState === 'verified-staged' ||
    status.resultState === 'applied' ||
    status.operationState === 'aborted'
  )
}

function publicResult(result: NativeWalletMeltResult): NativeWalletPaymentResult {
  const { operationId } = result
  switch (result.state) {
    case 'pending':
    case 'paid':
      return {
        operationId,
        state: result.state,
        changeCount: result.proofs.length,
        ...(result.outpoint && { outpoint: result.outpoint }),
      }
    case 'unpaid':
      return { operationId, state: 'unpaid', unpaidReason: result.unpaidReason, changeCount: 0 }
    default:
      return assertNever(result)
  }
}

function assertNever(value: never): never {
  throw new Error(`unsupported native wallet payment result: ${JSON.stringify(value)}`)
}

function terminalOnlyWallet(): NativeWalletMeltWallet {
  const noTransport = async (): Promise<never> => {
    throw new Error('native wallet payment terminal result attempted transport')
  }
  return {
    checkMeltQuote: noTransport,
    completeMelt: noTransport,
    createMeltChangeProofs() {
      throw new Error('native wallet payment terminal result requested change proofs')
    },
    checkProofsStates: noTransport,
    getKeyset() {
      throw new Error('native wallet payment terminal result requested a keyset')
    },
  }
}

function meltOperationId(mintUrl: string, quote: NativeMeltQuote): string {
  return `${WALLET_MELT_OPERATION_PREFIX}${deriveDurableCustodyArtifactFingerprint({
    mintUrl,
    unit: 'msat',
    quote: { quote: quote.quote, amount: Amount.from(quote.amount).toString() },
  })}`
}

function meltOperationIdFromView(quote: WalletPaymentQuote): string {
  return `${WALLET_MELT_OPERATION_PREFIX}${deriveDurableCustodyArtifactFingerprint({
    mintUrl: quote.mintUrl,
    unit: quote.unit,
    quote: { quote: quote.quoteId, amount: String(quote.amountMsat) },
  })}`
}

function requireOperationId(value: string): void {
  if (!isWalletPaymentOperationId(value)) {
    throw new Error('native wallet payment operation id is invalid')
  }
}

function requireInvoice(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > 10_000) {
    throw new Error('native wallet payment invoice is invalid')
  }
}

function requireConfiguredMint(profile: DaemonProfile): string {
  if (typeof profile.mintUrl !== 'string' || profile.mintUrl.length === 0) {
    throw new Error('native wallet payment requires a configured mint')
  }
  return profile.mintUrl
}

function positiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`native wallet payment ${label} is invalid`)
  }
  return value
}

function assertInputCoverage(proofs: readonly Proof[], debitMsat: number): void {
  const amount = proofs.reduce((total, proof) => checkedAdd(total, amountToNumber(proof.amount)), 0)
  if (amount < debitMsat) {
    throw new InsufficientPaymentFunds(
      'native wallet payment selected inputs do not cover the approved debit',
    )
  }
}

function checkedAdd(left: number, right: number): number {
  const result = left + right
  if (!Number.isSafeInteger(result) || left < 0 || right < 0) {
    throw new Error('native wallet payment amount exceeds the safe integer range')
  }
  return result
}

/** The invoice amount for the limit check, or null when the mint must read the invoice. */
function readableInvoiceAmountMsat(invoice: string): number | null {
  try {
    return bolt11InvoiceAmountMsat(invoice)
  } catch {
    return null
  }
}
