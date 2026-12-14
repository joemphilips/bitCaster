import { createRequire } from 'node:module'
import type { EngineAuthorizationRequest } from '@bitcaster-market/client-sdk/engineClient'
import type { MarketChatHub } from '@bitcaster-market/client-sdk/marketChat'
import { signNip98 } from './nostrAuth.ts'
import { readSecrets, readSelectedDaemonSigner } from './secrets.ts'

const require = createRequire(import.meta.url)

/**
 * NIP-98 authorization with the selected signer, for the signed engine requests
 * of the CLI. A disconnected signer signs nothing.
 */
export async function selectedSignerAuthorization(): Promise<
  (request: EngineAuthorizationRequest) => string
> {
  if (!(await readSelectedDaemonSigner()).enabled)
    throw new Error(
      'Signer is disconnected. Connect the saved signer before a signed engine request.',
    )
  const secrets = await readSecrets()
  if (secrets === null) throw new Error('Application signer is not initialized.')
  const identity = { privateKeyHex: secrets.nostrSecretKeyHex }
  return ({ url, method, bodyText, payloadHash }) =>
    signNip98(identity, url, method, bodyText, payloadHash)
}

export interface PublicMarketChatHub extends MarketChatHub {
  /** Resolves when the connection ends and automatic reconnection stops. */
  readonly closed: Promise<Error | undefined>
  onReconnected(callback: () => void): void
  stop(): Promise<void>
}

interface SignalRModule {
  HubConnectionBuilder: new () => HubConnectionBuilderLike
  LogLevel: { Error: number }
}

interface HubConnectionBuilderLike {
  withUrl(url: string): HubConnectionBuilderLike
  withAutomaticReconnect(retryDelays: number[]): HubConnectionBuilderLike
  configureLogging(level: number): HubConnectionBuilderLike
  build(): HubConnectionLike
}

interface HubConnectionLike {
  start(): Promise<void>
  stop(): Promise<void>
  invoke(methodName: string, ...args: unknown[]): Promise<unknown>
  on(methodName: string, handler: (payload: unknown) => void): void
  off(methodName: string, handler: (payload: unknown) => void): void
  onreconnected(callback: () => void): void
  onclose(callback: (error?: Error) => void): void
}

/** An anonymous connection to the public market hub. */
export async function startPublicMarketChatHub(
  engineBaseUrl: string,
): Promise<PublicMarketChatHub> {
  const { HubConnectionBuilder, LogLevel } = require('@microsoft/signalr') as SignalRModule
  const connection = new HubConnectionBuilder()
    .withUrl(`${engineBaseUrl.replace(/\/+$/, '')}/hubs/market`)
    .withAutomaticReconnect([0, 2_000, 5_000, 10_000, 30_000])
    // Lower levels write to standard output, which carries only the JSON lines.
    .configureLogging(LogLevel.Error)
    .build()
  const closed = new Promise<Error | undefined>((resolve) => connection.onclose(resolve))
  await connection.start()
  return {
    invoke: (methodName, ...args) => connection.invoke(methodName, ...args),
    on: (methodName, handler) => connection.on(methodName, handler),
    off: (methodName, handler) => connection.off(methodName, handler),
    onReconnected: (callback) => connection.onreconnected(() => callback()),
    closed,
    stop: () => connection.stop(),
  }
}
