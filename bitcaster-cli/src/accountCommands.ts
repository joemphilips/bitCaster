import type { Command } from 'commander'
import type { BitcasterEngineClient } from '@bitcaster-market/client-sdk/engineClient'
import {
  ACCOUNT_SETTING_NAMES,
  isAccountConditionId,
  isAccountSettingName,
} from '@bitcaster-market/client-sdk/accountData'
import { marketCatalogueIdBatches } from '@bitcaster-market/client-sdk/marketCatalogueBatches'
import { syncContactList } from '@bitcaster-market/client-sdk/nostrContactList'
import { parseNostrPublicKey } from '@bitcaster-market/client-sdk/nostrProfilePage'
import { printDryRun } from './dryRunPolicy.ts'

interface AccountCommandContext {
  readonly isDryRun: () => boolean
  readonly publicEngineClient: () => BitcasterEngineClient
  /** An engine client that signs with the selected signer, after the engine URL checks. */
  readonly signedEngineClient: (purpose: string) => Promise<BitcasterEngineClient>
  /** Prints the result, or prints an engine refusal and sets exit code 1. */
  readonly printEngineResult: <T>(
    call: () => Promise<T>,
    toOutput?: (result: T) => unknown | Promise<unknown>,
  ) => Promise<void>
  readonly throwUsage: (message: string) => never
  readonly throwValidation: (message: string) => never
}

/** The engine bookmarks of the selected signer (ADR-059 decision 1). */
export function registerLikedMarketCommands(market: Command, context: AccountCommandContext): void {
  market
    .command('liked')
    .description('List the engine bookmarks of the signer, newest first, with market metadata.')
    .action(async () => {
      const client = await context.signedEngineClient('market liked')
      await context.printEngineResult(
        () => client.listAccountBookmarks(),
        async (conditionIds) => ({
          conditionIds,
          ...(await likedMarketMetadata(context.publicEngineClient(), conditionIds)),
        }),
      )
    })
  for (const action of ['like', 'unlike'] as const) {
    const liked = action === 'like'
    market
      .command(`${action} <conditionId>`)
      .description(`${liked ? 'Add' : 'Remove'} one engine bookmark of the signer.`)
      .allowExcessArguments(false)
      .action(async (conditionId: string) => {
        if (!isAccountConditionId(conditionId))
          context.throwValidation('Condition ID must be 1 to 128 hexadecimal characters.')
        if (context.isDryRun()) return printDryRun(`market.${action}`, { conditionId })
        const client = await context.signedEngineClient(`market ${action}`)
        await context.printEngineResult(
          () => client.changeAccountBookmark(conditionId, liked),
          () => ({ ok: true, result: { conditionId, liked } }),
        )
      })
  }
}

/** The account settings (ADR-059 decision 8), follows (decision 2) and notices (decision 7) of the selected signer. */
export function registerAccountCommands(program: Command, context: AccountCommandContext): void {
  const account = program
    .command('account')
    .description('Read and change the engine account data of the signer.')
  registerFollowCommands(account, context)
  const settings = account
    .command('settings')
    .description(`Print the account settings: ${ACCOUNT_SETTING_NAMES.join(', ')}.`)
    // A mistyped `set` fails instead of printing the settings.
    .allowExcessArguments(false)
    .action(async () => {
      const client = await context.signedEngineClient('account settings')
      await context.printEngineResult(() => client.getAccountSettings())
    })
  settings
    .command('set <name> <state>')
    .description('Turn one account setting on or off.')
    .allowExcessArguments(false)
    .action(async (name: string, state: string) => {
      if (!isAccountSettingName(name))
        context.throwUsage(`Setting name must be one of: ${ACCOUNT_SETTING_NAMES.join(', ')}.`)
      if (state !== 'on' && state !== 'off') context.throwUsage('State must be on or off.')
      const enabled = state === 'on'
      if (context.isDryRun()) return printDryRun('account.settings.set', { name, enabled })
      const client = await context.signedEngineClient('account settings set')
      await context.printEngineResult(
        () => client.changeAccountSetting(name, enabled),
        () => ({ ok: true, result: { name, enabled } }),
      )
    })
}

function registerFollowCommands(account: Command, context: AccountCommandContext): void {
  account
    .command('follows')
    .description('List the engine copy of the Nostr contacts.')
    .allowExcessArguments(false)
    .action(async () => {
      const client = await context.signedEngineClient('account follows')
      await context.printEngineResult(
        () => client.listAccountFollows(),
        ({ pubkeys }) => ({ pubkeys }),
      )
    })
  for (const action of ['follow', 'unfollow'] as const) {
    const following = action === 'follow'
    account
      .command(`${action} <pubkey>`)
      .description(`${following ? 'Follow' : 'Unfollow'} one account, by npub or hex public key.`)
      .allowExcessArguments(false)
      .action(async (value: string) => {
        const pubkey = parseNostrPublicKey(value)
        if (pubkey === null)
          context.throwValidation('Public key must be an npub or 64 hexadecimal characters.')
        if (context.isDryRun()) return printDryRun(`account.${action}`, { pubkey })
        const client = await context.signedEngineClient(`account ${action}`)
        await context.printEngineResult(
          async () => {
            const { nativeContactSigner } =
              await import('@bitcaster-market/daemon/nativeSignerProfile')
            const { owner, relays, sign, ...io } = await nativeContactSigner()
            return syncContactList(client, owner, relays, io, { key: pubkey, following, sign })
          },
          ({ code }) => ({
            ok: true,
            result: { pubkey, following, ...(code && { engineSyncPending: true, code }) },
          }),
        )
      })
  }
  account
    .command('notices')
    .description(
      'Print the notices of the last 30 days for the bookmarks, follows and settings, newest first.',
    )
    .allowExcessArguments(false)
    .action(async () => {
      const client = await context.signedEngineClient('account notices')
      await context.printEngineResult(
        () => client.getAccountNotices(),
        (notices) => ({ notices }),
      )
    })
}

async function likedMarketMetadata(
  client: BitcasterEngineClient,
  conditionIds: string[],
): Promise<{ markets: unknown[]; metadataStatus: 'available' | 'unavailable' }> {
  const byId = new Map<string, unknown>()
  try {
    // Each batch fits in one catalogue page.
    for (const ids of marketCatalogueIdBatches(conditionIds)) {
      const response = await client.queryMarkets(
        { ids, numeric: 'include', state: 'All', pageSize: ids.length },
        AbortSignal.timeout(5_000),
      )
      // A catalogue entry names its market by the wire field `conditionId`.
      for (const value of response.markets) {
        if (
          value &&
          typeof value === 'object' &&
          'conditionId' in value &&
          typeof value.conditionId === 'string'
        )
          byId.set(value.conditionId, value)
      }
    }
    return {
      markets: conditionIds.flatMap((id) => (byId.has(id) ? [byId.get(id)] : [])),
      metadataStatus: 'available',
    }
  } catch {
    return { markets: [], metadataStatus: 'unavailable' }
  }
}
