import type { DatabaseSync } from 'node:sqlite'
import { normalizeMintUrl, type Wallet } from '@cashu/cashu-ts'
import type { Bolt11Network } from '@bitcaster-market/client-sdk/lnurlPay'
import * as chain from '@bitcaster-market/client-sdk/onchainDeposit'
import * as limitsApi from '@bitcaster-market/client-sdk/mintPaymentLimits'
import * as quotes from '@bitcaster-market/client-sdk/durableOnchainMintQuote'
import { parseOnchainWithdrawalDestination } from '@bitcaster-market/client-sdk/onchainWithdrawalInput'
import { NUT20_QUOTE_KEY_COUNTER_MAX } from '@bitcaster-market/client-sdk'
import * as counters from '@bitcaster-market/client-sdk/seedCounterGapScan'
import { advanceDaemonKeysetCounterFromDatabase, readExactBoundCounter } from './state.ts'
import {
  confirmedRestore,
  restoreSignedOnchainMintOutputs,
} from '@bitcaster-market/client-sdk/durableWalletOperation'
import * as custodyDb from './durableCustodyUnitOfWork.ts'
import { createDaemonStateSqliteSession } from './stateSqlite.ts'
import type { Proof } from '@cashu/cashu-ts'
import type { DurableWalletOutputData } from '@bitcaster-market/client-sdk/durableWalletOperation'
import { readPublicMintInfo } from '@bitcaster-market/client-sdk/mintMetadata'
import {
  NativeBolt11MintQuoteCoordinator,
  requireMintOutputKeyset,
  type NativeBolt11MintQuoteCoordinatorOptions,
  type NativeBolt11MintQuoteRecoveryItem,
  type NativeBolt11MintQuoteView,
  type NativeBolt11MintQuoteWallet,
} from './nativeBolt11MintQuoteCoordinator.ts'
import type { CustodyScopeFence } from './profileFencing.ts'
import type { StoredOutputData } from './state.ts'
import { createWallet, restoreOutputGroups } from './walletOps.ts'
import {
  createBoundedRecoveryPager,
  type BoundedRecoveryPage,
  type NormalizedRecoveryOutcome,
} from './boundedRecoveryPager.ts'
import {
  assertNativeMintPaymentAmount,
  explainNativeMintAmountRefusal,
  NativeMintPaymentAmountError,
  type NativeMintPaymentLimitCheck,
  type ReadMintInfo,
} from './nativeMintPaymentLimits.ts'

const RESTORE_GROUP = 'native-bolt11-mint-quote'

export type NativeLightningRecoveryPage = BoundedRecoveryPage

export interface NativeLightningOps {
  onchain?: ReturnType<typeof onchainDeposits>
  createInvoice(amountMsat: number): Promise<NativeBolt11MintQuoteView>
  showInvoice(quoteRecordId: string): Promise<NativeBolt11MintQuoteView | null>
  hideInvoice(quoteRecordId: string): Promise<NativeBolt11MintQuoteView>
  replaceInvoice(
    quoteRecordId: string,
    amountMsat: number,
  ): Promise<NativeLightningInvoiceReplacement>
  recoverPage(): Promise<NativeLightningRecoveryPage>
  restartRecoveryScan(): void
}

export interface NativeLightningInvoiceReplacement {
  readonly invoice: NativeBolt11MintQuoteView
}

export type NativeBolt11MintQuoteCoordinatorLike = Pick<
  NativeBolt11MintQuoteCoordinator,
  'create' | 'get' | 'hide' | 'recoverActivePage'
>

export interface NativeLightningOpsOptions {
  /** Read mint info for the NUT-04 limit check. Omit it to let the mint enforce its limits alone. */
  readonly readMintInfo?: ReadMintInfo
}

/** Build the deposit adapter for one fenced daemon runtime. */
export function createNativeLightningOps(input: {
  readonly network?: Bolt11Network
  readonly walletFor?: NativeBolt11MintQuoteCoordinatorOptions['walletFor']
  readonly directory: string
  readonly mintUrl: string
  readonly walletSeedHex: string
  readonly getCustodyFence: () => CustodyScopeFence
  readonly now?: () => number
}): NativeLightningOps {
  const coordinatorOptions: NativeBolt11MintQuoteCoordinatorOptions = {
    directory: input.directory,
    getFence: input.getCustodyFence,
    walletFor: async (mintUrl, unit, counterSource) =>
      createWallet(
        mintUrl,
        { walletSeedHex: input.walletSeedHex },
        { getCustodyFence: input.getCustodyFence },
        'sat',
        unit,
        undefined,
        counterSource,
      ) as unknown as NativeBolt11MintQuoteWallet,
    ...(input.walletFor && { walletFor: input.walletFor }),
    restoreExactOutputs: (restore) => restoreNativeMintOutputs(restore),
    ...(input.now === undefined ? {} : { now: input.now }),
  }
  const coordinator = new NativeBolt11MintQuoteCoordinator(coordinatorOptions)
  const onchain = onchainDeposits(input, coordinatorOptions, coordinator)
  const invoices = createNativeLightningOpsWithCoordinator(coordinator, input.mintUrl, {
    readMintInfo: (mintUrl) => readPublicMintInfo(mintUrl),
  })
  return {
    ...invoices,
    onchain,
    async recoverPage() {
      const page = await invoices.recoverPage()
      const retry = !page.hasMore && (await onchain.check().catch(() => true))
      return { ...page, retryPending: retry || page.retryPending }
    },
  }
}

/** Keep quote lifecycle policy and cursor aggregation testable without a mint. */
export function createNativeLightningOpsWithCoordinator(
  coordinator: NativeBolt11MintQuoteCoordinatorLike,
  mintUrl: string,
  options: NativeLightningOpsOptions = {},
): NativeLightningOps {
  const recovery = createNativeLightningRecoveryPager((cursor) =>
    coordinator.recoverActivePage({ cursor }),
  )
  const limitCheck = (amountMsat: number): NativeMintPaymentLimitCheck => ({
    readMintInfo: options.readMintInfo,
    mintUrl,
    direction: 'deposit',
    amountMsat,
  })
  const createQuote = (amountMsat: number) =>
    explainNativeMintAmountRefusal(limitCheck(amountMsat), () =>
      coordinator.create({ mintUrl, amountMsat }),
    )

  return {
    createInvoice: async (amountMsat) => {
      await assertNativeMintPaymentAmount(limitCheck(amountMsat))
      const invoice = await createQuote(amountMsat)
      recovery.restart()
      return invoice
    },
    showInvoice: (quoteRecordId) => coordinator.get(quoteRecordId),
    hideInvoice: (quoteRecordId) => coordinator.hide(quoteRecordId),
    replaceInvoice: async (quoteRecordId, amountMsat) => {
      const previous = await coordinator.get(quoteRecordId)
      if (previous === null) throw new Error('native BOLT11 mint quote was not found')
      // Keep the old invoice visible when the mint cannot accept the new amount.
      await assertNativeMintPaymentAmount(limitCheck(amountMsat))

      try {
        await coordinator.hide(quoteRecordId)
        try {
          return { invoice: await createQuote(amountMsat) }
        } catch (error) {
          if (!(error instanceof NativeMintPaymentAmountError)) throw error
          throw new NativeMintPaymentAmountError(
            error.direction,
            error.amountMsat,
            error.rejection,
            true,
          )
        }
      } finally {
        recovery.restart()
      }
    },
    recoverPage: recovery.recoverPage,
    restartRecoveryScan: recovery.restart,
  }
}

export function createNativeLightningRecoveryPager(
  recover: (cursor: string | null) => Promise<{
    readonly outcomes: readonly NativeBolt11MintQuoteRecoveryItem[]
    readonly nextCursor: string | null
    readonly hasMore: boolean
  }>,
): { recoverPage(): Promise<NativeLightningRecoveryPage>; restart(): void } {
  const pager = createBoundedRecoveryPager(recover, normalizeNativeLightningOutcome)
  return { recoverPage: pager.recoverPage, restart: pager.restart }
}

function normalizeNativeLightningOutcome(
  outcome: NativeBolt11MintQuoteRecoveryItem,
): NormalizedRecoveryOutcome {
  switch (outcome.outcome) {
    case 'recovered':
      return { kind: 'recovered', operationId: outcome.quoteRecordId }
    case 'unpaid':
    case 'pending':
      return { kind: 'retry' }
    case 'error':
      return {
        kind: 'blocking',
        operationId: `native-bolt11-mint-quote:${outcome.quoteRecordId}`,
        error: 'invoice recovery needs attention',
      }
    default:
      return assertNever(outcome)
  }
}

function assertNever(value: never): never {
  throw new Error(`native BOLT11 invoice recovery outcome is unsupported: ${String(value)}`)
}

async function restoreNativeMintOutputs(input: {
  readonly mintUrl: string
  readonly unit: string
  readonly outputs: readonly DurableWalletOutputData[]
}): Promise<readonly Proof[]> {
  if (input.unit !== 'msat') throw new Error('native BOLT11 invoice output unit is invalid')
  const outputs = input.outputs.map((output): StoredOutputData => {
    const amount = Number(output.blindedMessage.amount)
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error('native BOLT11 invoice output amount is invalid')
    }
    return {
      blindedMessage: {
        amount,
        id: output.blindedMessage.id,
        B_: output.blindedMessage.B_,
      },
      // The durable plan has decimal and UTF-8 text. The stored form has hexadecimal text.
      blindingFactor: BigInt(output.blindingFactor).toString(16),
      secret: Buffer.from(output.secret, 'utf8').toString('hex'),
      ...(output.ephemeralE === null ? {} : { ephemeralE: output.ephemeralE }),
    }
  })
  const restored = await restoreOutputGroups(input.mintUrl, { [RESTORE_GROUP]: outputs })
  const proofs = restored[RESTORE_GROUP]
  if (!proofs || proofs.length !== outputs.length) {
    throw new Error('native BOLT11 invoice output restore was incomplete')
  }
  return proofs
}

export class OnchainDepositError extends Error {}

function onchainDeposits(
  input: Parameters<typeof createNativeLightningOps>[0],
  options: NativeBolt11MintQuoteCoordinatorOptions,
  custody: NativeBolt11MintQuoteCoordinator,
) {
  const { network = 'bitcoin', now = Date.now } = input
  const mintUrl = normalizeMintUrl(input.mintUrl)
  const seed = Buffer.from(input.walletSeedHex, 'hex')
  const storage = createDaemonStateSqliteSession(input.directory)
  const scope = options.getFence().scopeId
  const read = <T>(fn: (db: DatabaseSync) => T) =>
    custodyDb.withDurableCustodyFencedRead(storage, options.getFence(), now(), fn)
  const write = <T>(fn: (db: DatabaseSync) => T) =>
    custodyDb.withDurableCustodyUnitOfWork(storage, options.getFence(), now(), fn)
  const decode = (row: { body?: unknown }) => {
    const q = JSON.parse(String(row.body))
    q.mintUrl = normalizeMintUrl(q.mintUrl)
    return quotes.decodeDurableOnchainMintQuote(q)
  }
  const select = 'SELECT body FROM daemon_onchain_mint_quotes WHERE scope_id=?'
  const list = () =>
    read((db) => {
      const rows = db.prepare(select).all(scope)
      return rows.map(decode).filter((q) => q.mintUrl === mintUrl)
    })
  function update(db: DatabaseSync, q: quotes.DurableOnchainMintQuote, revision: number) {
    const sql = `UPDATE daemon_onchain_mint_quotes SET body=? WHERE scope_id=? AND id=?
      AND json_extract(body,'$.revision')=?`
    const result = db.prepare(sql).run(JSON.stringify(q), scope, q.quoteRecordId, revision)
    if (!result.changes) throw new Error('Stale deposit')
  }
  function address(q: quotes.DurableOnchainMintQuote) {
    const parsed = parseOnchainWithdrawalDestination(q.address, network)
    if (!parsed.ok && parsed.problem === 'wrong-network')
      throw new OnchainDepositError(`Address is not for ${network}. Check --bitcoin-network.`)
    if (!parsed.ok || parsed.destination.address !== q.address)
      throw new Error('Invalid deposit address')
    return q.address
  }
  const store = {
    ...custody.onchainOperations,
    reserveQuoteKeyCounter: () =>
      write((db) => {
        const sql = `INSERT INTO daemon_nut20_counters VALUES (?,1)
        ON CONFLICT DO UPDATE SET next=next+1 RETURNING next-1 AS counter`
        return Number(db.prepare(sql).get(scope)!.counter)
      }),
    insertQuote: (q) =>
      write((db) => {
        address(q)
        const insert = db.prepare('INSERT INTO daemon_onchain_mint_quotes VALUES (?,?,?)')
        insert.run(scope, q.quoteRecordId, JSON.stringify(q))
        const sql = `INSERT INTO daemon_nut20_counters VALUES (?,?)
        ON CONFLICT DO UPDATE SET next=max(next,excluded.next)`
        db.prepare(sql).run(scope, q.quoteKeyCounter + 1)
      }),
    loadQuote: (id) =>
      read((db) => {
        const row = db.prepare(select + ' AND id=?').get(scope, id)
        return row ? decode(row) : null
      }),
    updateQuote: ({ quote, expectedRevision }) =>
      write((db) => update(db, quote, expectedRevision)),
  } satisfies Omit<chain.OnchainDepositStore, 'prepareMintOperation'>
  const waits = new Map<string, { delay: number; until: number }>()
  function refuse(id: string, error: unknown) {
    if (!chain.isMintRefusal(error)) throw error
    const delay = Math.min((waits.get(id)?.delay ?? 150_000) * 2, 3_600_000)
    waits.set(id, { delay, until: now() + delay })
  }
  const due = (id: string) => (waits.get(id)?.until ?? 0) <= now()
  let tail: Promise<unknown> = Promise.resolve()
  function locked<T>(action: () => Promise<T>) {
    const result = tail.then(action)
    tail = result.catch(() => undefined)
    return result
  }
  async function context(deposit = false) {
    const w = (await options.walletFor(mintUrl, 'msat')) as unknown as Wallet
    await w.loadMint()
    const info = w.getMintInfo().cache
    const selection = { method: 'onchain', unit: 'msat', direction: 'deposit' } as const
    const limits = limitsApi.parseMintPaymentLimits(info, selection)
    if (limits.state !== 'enabled') {
      const rejection = { kind: 'not-accepted' } as const
      throw new NativeMintPaymentAmountError('deposit', null, rejection, false, 'onchain')
    }
    if (deposit) requireMintOutputKeyset(w.getKeyset())
    async function scan(id: string, planned?: counters.PlannedSeedOutput[]) {
      const binding = { normalizedMint: mintUrl, unit: 'msat' } as const
      const mint: counters.SeedCounterRestoreClient = {
        restore: (payload) => confirmedRestore(w.mint, payload),
      }
      const unavailable = (): never => {
        throw new OnchainDepositError(
          'Output restore failed. Retry recovery when the mint is available.',
        )
      }
      let last: number | null
      if (planned) {
        const signed = await counters.findSignedSeedOutputs(mint, planned).catch(unavailable)
        if (!signed.length) return false
        last = Math.max(...signed.map((output) => output.counter))
      } else {
        const startCounter = await read((db) => readExactBoundCounter(db, scope, id, binding))
        last = await counters
          .findLastSignedSeedCounter({ mint, seed, keysetId: id, startCounter })
          .catch(unavailable)
        if (last === null) return false
        if (
          last - startCounter + counters.SEED_COUNTER_GAP_LIMIT >=
          counters.SEED_COUNTER_SCAN_COUNTERS_MAX
        )
          throw new OnchainDepositError('Run recover-seed before recovering this deposit.')
      }
      const next = counters.nextSeedCounterAfterLastSigned(last)
      await write((db) =>
        advanceDaemonKeysetCounterFromDatabase(db, scope, id, next, now(), binding),
      )
      return true
    }
    const port: chain.OnchainDepositContext = {
      seed,
      store: {
        ...store,
        prepareMintOperation: (part) =>
          custody.prepareOnchain(part, scan, (db, q) => update(db, q, part.quote.revision)),
      },
      restoreExactOutputs: (args) => restoreSignedOnchainMintOutputs(w, args),
      wallet: {
        mint: w.mint,
        createMintQuoteOnchain: (k) => w.createMintQuoteOnchain(k),
        checkMintQuoteOnchain: (id) => w.checkMintQuoteOnchain(id),
        checkMintQuoteBatchOnchain: (ids) => w.checkMintQuoteBatch('onchain', ids),
        completeMint: (p) => w.completeMint(p),
      },
    }
    return { ...port, limits, batchSize: chain.onchainQuoteCheckBatchSize(info) }
  }
  const expired = (q: quotes.DurableOnchainMintQuote) =>
    q.expiryUnixSeconds !== null && q.expiryUnixSeconds * 1000 <= now()
  function view(q: quotes.DurableOnchainMintQuote) {
    const { quoteRecordId, quoteId, amountPaid, amountIssued, expiryUnixSeconds } = q
    let status = expired(q) ? 'expired' : 'unpaid'
    if (amountPaid !== '0') status = 'issued'
    if (q.activeMintOperation || amountPaid !== amountIssued) status = 'pending'
    if (q.mintState === 'unknown') status = 'unknown'
    return { quoteRecordId, quoteId, amountPaid, amountIssued, expiryUnixSeconds, status }
  }
  return {
    show: async (id: string) => {
      const q = await store.loadQuote(id)
      return q?.mintUrl === mintUrl ? view(q) : null
    },
    deposit: (amountSat: number) =>
      locked(async () => {
        const ctx = await context(true)
        const amount = limitsApi.checkMintPaymentAmount(ctx.limits, amountSat * 1000)
        if (amount.kind !== 'within-limits')
          throw new NativeMintPaymentAmountError('deposit', amountSat * 1000, amount)
        const nowUnixSeconds = Math.floor(now() / 1000)
        const q = await chain.openOnchainDeposit({ ...ctx, quotes: await list(), nowUnixSeconds })
        if (expired(q)) throw new Error('Expired deposit')
        return { ...view(q), address: address(q), amountSat, limits: ctx.limits }
      }),
    recover: (quoteId: string, counterStart = 0) =>
      locked(async () => {
        if (due(quoteId)) {
          try {
            const args = { ...(await context()), quoteId, counterStart }
            const result = await chain.recoverOnchainDepositByQuoteId(args)
            waits.delete(quoteId)
            if (result.kind === 'key-not-found') {
              const next = counterStart + chain.ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX
              const end = Math.min(next - 1, NUT20_QUOTE_KEY_COUNTER_MAX)
              const hint = next > NUT20_QUOTE_KEY_COUNTER_MAX ? '' : ` Try --counter-start ${next}.`
              throw new OnchainDepositError(
                `No quote key at counters ${counterStart} to ${end}.${hint}`,
              )
            }
            if (result.kind !== 'recovered') return result
            const { quote, ...outcome } = result.outcome
            return { ...outcome, ...view(quote) }
          } catch (error) {
            refuse(quoteId, error)
          }
        }
        return { kind: 'refused', retryAtMs: waits.get(quoteId)!.until }
      }),
    check: () =>
      locked(async () => {
        const all = (await list()).filter((q) => q.mintState === 'known')
        const quotes = all.filter((q) => due(q.quoteId))
        let retry = quotes.length !== all.length
        if (quotes.length)
          for (const result of await chain.checkOnchainDeposits({ ...(await context()), quotes })) {
            if (result.kind === 'error') {
              const q = quotes.find((q) => q.quoteRecordId === result.quoteRecordId)!
              if (chain.isMintRefusal(result.error)) refuse(q.quoteId, result.error)
              retry = true
            } else {
              const q = result.outcome.quote
              waits.delete(q.quoteId)
              retry ||=
                q.mintState === 'known' &&
                (!expired(q) || !!q.activeMintOperation || q.amountPaid !== q.amountIssued)
            }
          }
        return retry
      }),
  }
}
