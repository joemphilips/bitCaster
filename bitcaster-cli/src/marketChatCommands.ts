import type { Command } from 'commander'
import {
  EngineClientError,
  type BitcasterEngineClient,
  type EngineClientOptions,
} from '@bitcaster-market/client-sdk/engineClient'
import {
  createMarketChatDraft,
  MARKET_CHAT_OPERATOR_REQUEST_TIMEOUT_MS,
  MarketChatError,
  MarketChatFollower,
  validateMarketChatText,
  type MarketChatHub,
  type MarketChatRefusal,
  type MarketChatTextProblem,
} from '@bitcaster-market/client-sdk/marketChat'
import { printDryRun } from './dryRunPolicy.ts'

interface MarketChatCommandContext {
  readonly printFailure: (fields: Record<string, unknown>) => void
  readonly isDryRun: () => boolean
  /** The configured engine URL. Throws a usage error when none is configured. */
  readonly engineUrl: () => string
  readonly engineClient: (
    authorization?: EngineClientOptions['authorization'],
  ) => BitcasterEngineClient
  /** Check the engine URL before the selected signer signs a request to it. */
  readonly ensureSignedEngineUrl: () => Promise<void>
  readonly throwValidation: (message: string) => never
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function registerMarketChatCommands(
  market: Command,
  context: MarketChatCommandContext,
): void {
  const chat = market
    .command('chat')
    .description('Read, follow, send, and moderate the chat room of a market.')
  chat
    .command('read <conditionId>')
    .description('Read the newest regular messages, the pins, and the operator subjects.')
    .action(async (conditionId: string) => {
      await printChatResult(context, () => context.engineClient().getMarketChat(conditionId))
    })
  chat
    .command('follow <conditionId>')
    .description('Print the room, then each change, as JSON lines until interrupted.')
    .addHelpText(
      'after',
      '\nEach line has type "message", "hidden" (an operator hid the message), or "pins" (the complete pins). Ctrl-C ends the command with exit code 0.',
    )
    .action(async (conditionId: string) => {
      const engineUrl = context.engineUrl()
      const controller = new AbortController()
      const abort = () => controller.abort()
      process.once('SIGINT', abort)
      process.once('SIGTERM', abort)
      try {
        const { startPublicMarketChatHub } =
          await import('@bitcaster-market/daemon/nativeMarketChat')
        const hub = await startPublicMarketChatHub(engineUrl)
        try {
          await printChatResult(context, () =>
            followMarketChat({
              conditionId,
              client: context.engineClient(),
              hub,
              signal: controller.signal,
              write: (line) => process.stdout.write(line),
            }),
          )
        } finally {
          await hub.stop()
        }
      } finally {
        process.removeListener('SIGINT', abort)
        process.removeListener('SIGTERM', abort)
      }
    })
  chat
    .command('send <conditionId> <text>')
    .description('Send one message, signed with the selected signer. It needs the Score minimum.')
    .option(
      '--client-message-id <uuid>',
      'Retry an earlier send with its client message ID. The engine adds the message once.',
    )
    .action(async (conditionId: string, text: string, options: { clientMessageId?: string }) => {
      const problem = validateMarketChatText(text)
      if (problem !== null) context.throwValidation(TEXT_PROBLEMS[problem.kind])
      if (options.clientMessageId !== undefined && !UUID.test(options.clientMessageId))
        context.throwValidation('--client-message-id must be a UUID.')
      const draft = {
        ...createMarketChatDraft(text),
        ...(options.clientMessageId === undefined
          ? {}
          : { clientMessageId: options.clientMessageId.toLowerCase() }),
      }
      if (context.isDryRun())
        return printDryRun('market.chat.send', {
          conditionId,
          clientMessageId: draft.clientMessageId,
          text,
        })
      const client = await signedClient(context)
      await printChatResult(
        context,
        () => client.sendMarketChatMessage(conditionId, draft),
        draft.clientMessageId,
      )
    })
  chat
    .command('hide <conditionId> <id>')
    .description(
      'Operator only. Hide one message, or with --comment one super chat. A hide is final.',
    )
    .option('--comment', 'Hide the trade comment (super chat) with this comment ID')
    .action(async (conditionId: string, id: string, options: { comment?: boolean }) => {
      const result: Record<string, string> & { action: string } = options.comment
        ? { action: 'hide-comment', conditionId, commentId: id }
        : { action: 'hide', conditionId, messageId: id }
      await moderate(context, result, (client, signal) =>
        options.comment
          ? client.hideMarketComment(conditionId, id, signal)
          : client.hideMarketChatMessage(conditionId, id, signal),
      )
    })
  for (const action of ['pin', 'unpin'] as const) {
    chat
      .command(`${action} <conditionId> <messageId>`)
      .description(`Operator only. ${action === 'pin' ? 'Pin' : 'Unpin'} one message.`)
      .action(async (conditionId: string, messageId: string) => {
        await moderate(context, { action, conditionId, messageId }, (client, signal) =>
          action === 'pin'
            ? client.pinMarketChatMessage(conditionId, messageId, signal)
            : client.unpinMarketChatMessage(conditionId, messageId, signal),
        )
      })
  }
  for (const action of ['mute', 'unmute'] as const) {
    chat
      .command(`${action} <subject>`)
      .description(
        `Operator only. ${action === 'mute' ? 'Refuse' : 'Allow again'} the chat messages of one account subject in every room.`,
      )
      .action(async (subject: string) => {
        await moderate(context, { action, subject }, (client, signal) =>
          client.changeMarketChatMute(subject, action === 'mute', signal),
        )
      })
  }
  chat.addHelpText(
    'after',
    '\nAn operator mutation applies only when its signed second is later than that of the last applied mutation of the same target. Run a second mutation of one target at least one second after the first.',
  )
}

async function signedClient(context: MarketChatCommandContext): Promise<BitcasterEngineClient> {
  await context.ensureSignedEngineUrl()
  const { selectedSignerAuthorization } = await import('@bitcaster-market/daemon/nativeMarketChat')
  return context.engineClient(await selectedSignerAuthorization())
}

async function moderate(
  context: MarketChatCommandContext,
  result: { action: string } & Record<string, string>,
  request: (client: BitcasterEngineClient, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  if (context.isDryRun()) {
    const { action, ...params } = result
    return printDryRun(`market.chat.${action === 'hide-comment' ? 'hide' : action}`, params)
  }
  const client = await signedClient(context)
  await printChatResult(context, async () => {
    // The engine can answer an operator request after the default engine deadline of the CLI.
    await request(client, AbortSignal.timeout(MARKET_CHAT_OPERATOR_REQUEST_TIMEOUT_MS))
    return { ok: true, result }
  })
}

/** Print the result as JSON, or an engine refusal with exit code 1. */
async function printChatResult(
  context: MarketChatCommandContext,
  run: () => Promise<unknown>,
  clientMessageId?: string,
): Promise<void> {
  let result: unknown
  try {
    result = await run()
  } catch (error) {
    const refusal = refusalOutput(error, clientMessageId)
    if (refusal === null) throw error
    context.printFailure(refusal)
    return
  }
  if (result !== undefined) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

// Exhaustive over the SDK refusal kinds: a new kind fails the type check.
const FIXED_REFUSALS: Record<
  Exclude<MarketChatRefusal['kind'], 'score-required' | 'rate-limited' | 'not-found'>,
  string
> = {
  muted:
    'An operator muted the selected signer. The chat refuses its messages. Trading is not affected.',
  'operator-required': 'The selected signer is not an operator subject. Nothing changed.',
  'stale-mutation':
    'The engine refused a stale mutation: the last applied mutation of the same target has the same or a later signed second. Nothing changed. Run the command again in a later second.',
  'pin-limit': 'The room has 8 pins. Unpin a message first.',
  'invalid-request': 'The engine refused the request as not valid. Check the IDs and the text.',
}
const NOT_FOUND: Record<Extract<MarketChatRefusal, { kind: 'not-found' }>['target'], string> = {
  market: 'No market is registered for this condition ID.',
  message: 'The room has no such message.',
  comment: 'The market has no such comment.',
}
const TEXT_PROBLEMS: Record<MarketChatTextProblem['kind'], string> = {
  'too-long': 'A chat message has at most 280 characters.',
  blank: 'A chat message needs a character that is not white space.',
  'control-character': 'A chat message cannot contain a control character, such as a line break.',
}

function refusalOutput(error: unknown, clientMessageId?: string): Record<string, unknown> | null {
  const cause = error instanceof MarketChatError ? error.cause : error
  if (!(cause instanceof EngineClientError)) return null
  const output = { status: cause.status, code: cause.code, clientMessageId }
  const retry = clientMessageId === undefined ? '' : ` with --client-message-id ${clientMessageId}`
  const refusal = error instanceof MarketChatError ? error.refusal : null
  if (refusal?.kind === 'score-required') {
    const { minimumScore, balance } = refusal
    const needed = minimumScore - balance
    const message = `The Participation Score balance ${balance} is below the chat minimum ${minimumScore}. Buy ${needed} Score with "bitcaster-cli score quote ${needed}" and "bitcaster-cli score buy", then send again${retry}.`
    return { ...output, error: message, minimumScore, balance }
  }
  if (refusal?.kind === 'rate-limited' || cause.status === 429) {
    const retryAfterSeconds = cause.retryAfterSeconds ?? null
    const message = `The engine refused the request at a rate limit. Retry after ${retryAfterSeconds ?? 'a few'} seconds${retry}.`
    return { ...output, error: message, retryAfterSeconds }
  }
  if (refusal?.kind === 'not-found') return { ...output, error: NOT_FOUND[refusal.target] }
  if (refusal !== null) return { ...output, error: FIXED_REFUSALS[refusal.kind] }
  if (cause.status === 503 && cause.code === 'market-comments-unavailable')
    return {
      ...output,
      error: 'The comment view is rebuilding after an upgrade. Nothing changed. Retry later.',
    }
  if (cause.status === 401)
    return { ...output, error: 'The engine refused the NIP-98 authentication of the signer.' }
  const detail = cause.detail.length > 0 ? `: ${cause.detail}` : ''
  return { ...output, error: `engine returned HTTP ${cause.status}${detail}` }
}

export interface MarketChatFollowHub extends MarketChatHub {
  /** Resolves when the connection ends and automatic reconnection stops. */
  readonly closed: Promise<Error | undefined>
  onReconnected(callback: () => void): void
}

/**
 * Follow one room until `signal` aborts. Write the room, then each change, as
 * one JSON line: a new message, a hide, or the complete pins after a change.
 */
export async function followMarketChat(options: {
  conditionId: string
  client: Pick<BitcasterEngineClient, 'getMarketChat'>
  hub: MarketChatFollowHub
  signal: AbortSignal
  write: (line: string) => void
}): Promise<void> {
  const { hub, signal } = options
  if (signal.aborted) return
  const emit = (value: unknown) => options.write(`${JSON.stringify(value)}\n`)
  let printed = new Set<string>()
  const hidden = new Set<string>()
  let pinIds: string | null = null
  const follower = new MarketChatFollower({
    conditionId: options.conditionId,
    hub,
    client: options.client,
    onChange: (view) => {
      for (const message of view.messages)
        if (!printed.has(message.messageId)) emit({ type: 'message', message })
      // The view keeps at most the newest 256 messages, so this set stays bounded.
      printed = new Set(view.messages.map((message) => message.messageId))
      for (const messageId of view.hiddenMessageIds) {
        if (hidden.has(messageId)) continue
        hidden.add(messageId)
        emit({ type: 'hidden', messageId })
      }
      const pins = JSON.stringify(view.pins.map((pin) => pin.messageId))
      if (pins === pinIds) return
      pinIds = pins
      emit({ type: 'pins', pins: view.pins })
    },
  })
  const stopped = new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  )
  const failed = new Promise<never>((_, reject) => {
    void hub.closed.then((error) =>
      reject(new Error(`The chat connection closed${error ? `: ${error.message}` : ''}.`)),
    )
    hub.onReconnected(() => void follower.reconnect().catch(reject))
  })
  // An abort during the first join or read ends the command without its result.
  const started = follower.start()
  started.catch(() => {})
  failed.catch(() => {})
  try {
    await Promise.race([started, stopped, failed])
    await Promise.race([stopped, failed])
  } finally {
    if (signal.aborted) await follower.leave().catch(() => {})
  }
}
