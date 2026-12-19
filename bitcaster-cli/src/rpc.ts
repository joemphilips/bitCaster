import {
  DAEMON_ORDER_SUBMISSION_MEDIA_TYPE,
  DAEMON_ORDER_SUBMISSION_FRAME_BYTES_MAX,
  DAEMON_RUN_LOCK_BUSY_EXIT_CODE,
  ORDER_SUBMISSION_UNCERTAIN_CODE,
  ORDER_SUBMISSION_UNCERTAIN_MESSAGE,
  decodeOrderSubmissionFrame,
  type OrderSubmissionFrame,
} from '@bitcaster-market/daemon/protocol'
import type { DaemonCommand, DaemonResponse } from '@bitcaster-market/daemon/protocol'
import {
  DAEMON_WATCH_FRAME_BYTES_MAX,
  DAEMON_WATCH_MEDIA_TYPE,
  DAEMON_WATCH_REQUEST_BYTES_MAX,
  decodeDaemonWatchFrame,
  validateDaemonWatchCommand,
  type DaemonWatchCommand,
  type DaemonWatchFrame,
} from '@bitcaster-market/daemon/protocol'
import { CommanderError } from 'commander'
import { once } from 'node:events'
import type { Writable } from 'node:stream'
import { awaitAbortable } from '@bitcaster-market/client-sdk/engineClient'
import { UpgradeRequired, readLiveRpcToken, rpcSocketPath } from '@bitcaster-market/daemon/rpcAuth'
import { dataDir, runLockPath } from '@bitcaster-market/daemon/dataDir'
import {
  DAEMON_SETTINGS_MISMATCH_CODE,
  NATIVE_SETTING_DIGEST_HEADER,
  isNativeSettingKey,
  nativeSettingLaunchArguments,
  nativeSettingName,
  nativeSettingOverrideDigests,
  type NativeSettingOverrides,
} from '@bitcaster-market/daemon/nativeConfigLayers'
import { execFile, spawn } from 'node:child_process'
import { closeSync, constants, existsSync, openSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { request, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { ensureDaemonEngineUrlTrusted } from './engineUrlTrust.ts'
import { cliHomeDir } from './paths.ts'

export const DAEMON_STARTUP_TIMEOUT_MS = 60_000
const DAEMON_STARTUP_POLL_MS = 100
const TEST_DAEMON_URL = Symbol.for('bitcaster.test.daemon-url')
const execFileAsync = promisify(execFile)
let rpcTokenPromise: Promise<string | null> | undefined

interface DaemonPidFile {
  pid: number
  startedAt?: string
  daemonMain?: string
  dataDir?: string
}

// Daemon startup resumes unfinished custody work, so a dry run must not start it.
let daemonAutoStartPrevented = false
let daemonLaunchSettings: NativeSettingOverrides = {}

/**
 * The settings of this CLI from its environment and options. A daemon that
 * this CLI starts uses them, and a running daemon refuses a CLI with others.
 */
export function configureDaemonLaunchSettings(overrides: NativeSettingOverrides): void {
  daemonLaunchSettings = overrides
}

export function daemonRunArguments(daemonMain: string): string[] {
  return [
    '--experimental-strip-types',
    daemonMain,
    `--datadir=${dataDir()}`,
    'run',
    ...nativeSettingLaunchArguments(daemonLaunchSettings),
  ]
}

export function daemonLaunchSettingsHeaders(): Record<string, string> {
  return { [NATIVE_SETTING_DIGEST_HEADER]: nativeSettingOverrideDigests(daemonLaunchSettings) }
}

export function preventDaemonAutoStart(): void {
  daemonAutoStartPrevented = true
}

export class DaemonNotReachableError extends Error {
  readonly address: string
  readonly hint: string

  constructor(address: string, options?: { cause?: unknown }) {
    super(`daemon not reachable at ${address}`, options)
    this.name = 'DaemonNotReachableError'
    this.address = address
    this.hint = daemonAutoStartPrevented
      ? "--dry-run does not start bitcaster-daemon. Run 'bitcaster-cli health' to start it, then retry."
      : "Run 'bitcaster daemon init' and verify the selected --datadir."
  }
}

export function daemonUrl(): string {
  const base = daemonBaseUrl()
  return `${base.replace(/\/+$/, '')}/rpc`
}

export function daemonSocketPath(): string | null {
  if (injectedDaemonBaseUrl() !== undefined) return null
  if (process.platform === 'win32') return null
  return rpcSocketPath()
}

export async function callDaemon<T = unknown>(
  command: DaemonCommand,
  options: { signal?: AbortSignal } = {},
): Promise<DaemonResponse<T>> {
  const signal = options.signal
  signal?.throwIfAborted()
  const address = daemonAttemptAddress()
  try {
    return await sendDaemonCommand(command, signal)
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err
    if (!shouldAutoStartDaemon(err)) throwDaemonConnectionError(err, address)
  }
  try {
    signal?.throwIfAborted()
    await startDaemonProcess(signal)
    return await sendDaemonCommand(command, signal)
  } catch (err) {
    if (err instanceof CommanderError) throw err
    if (signal?.aborted) throw signal.reason ?? err
    throwDaemonConnectionError(err, address)
  }
}

/** No reconnect replay is implied. Product watches must refresh their snapshot. */
export async function* watchDaemon(
  command: DaemonWatchCommand,
  options: { signal?: AbortSignal } = {},
): AsyncGenerator<DaemonWatchFrame> {
  const controller = new AbortController()
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, options.signal])
  signal.throwIfAborted()
  const exact = validateDaemonWatchCommand(command)
  const body = JSON.stringify(exact)
  if (Buffer.byteLength(body) > DAEMON_WATCH_REQUEST_BYTES_MAX)
    throw new Error('daemon watch request exceeds byte limit')
  let stream: WatchResponse | undefined
  try {
    try {
      stream = await openDaemonWatch(body, signal)
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error
      if (!shouldAutoStartDaemon(error)) throwDaemonConnectionError(error, daemonAttemptAddress())
      await startDaemonProcess(signal)
      stream = await openDaemonWatch(body, signal)
    }
    yield* readDaemonWatchFrames(stream.chunks)
  } finally {
    controller.abort()
    await stream?.close()
  }
}

export async function writeDaemonWatchFrames(
  frames: AsyncIterable<DaemonWatchFrame>,
  output: Writable = process.stdout,
  options: { signal?: AbortSignal } = {},
): Promise<'complete' | 'error'> {
  const controller = new AbortController()
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, options.signal])
  const close = () => controller.abort()
  output.once('close', close)
  output.once('error', close)
  const iterator = frames[Symbol.asyncIterator]()
  let result: 'complete' | 'error' = 'complete'
  try {
    while (true) {
      signal.throwIfAborted()
      const next = await awaitAbortable(Promise.resolve(iterator.next()), signal)
      if (next.done) return result
      const frame = next.value
      if (output.destroyed) throw new Error('daemon watch output is closed')
      const line = JSON.stringify(frame.type === 'error' ? { ok: false, ...frame } : frame) + '\n'
      if (Buffer.byteLength(line) > DAEMON_WATCH_FRAME_BYTES_MAX)
        throw new Error('daemon watch frame exceeds byte limit')
      if (!output.write(line)) await once(output, 'drain', { signal })
      if (frame.type === 'error') result = 'error'
    }
  } finally {
    const cancelled = signal.aborted
    controller.abort()
    output.removeListener('close', close)
    output.removeListener('error', close)
    try {
      const returned = iterator.return?.()
      if (cancelled) void returned?.catch(() => undefined)
      else await returned
    } catch {
      /* Cleanup errors must not replace the original transport result. */
    }
  }
}

export async function watchDaemonToOutput(
  command: DaemonWatchCommand,
  output: Writable = process.stdout,
  options: { signal?: AbortSignal } = {},
): Promise<'complete' | 'error'> {
  const controller = new AbortController()
  const signal =
    options.signal === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, options.signal])
  const close = () => controller.abort()
  output.once('close', close)
  output.once('error', close)
  try {
    return await writeDaemonWatchFrames(watchDaemon(command, { signal }), output, { signal })
  } finally {
    controller.abort()
    output.removeListener('close', close)
    output.removeListener('error', close)
  }
}

interface WatchResponse {
  chunks: AsyncIterable<Uint8Array>
  close(): Promise<void>
}

async function openDaemonWatch(
  body: string,
  signal: AbortSignal,
  mediaType = DAEMON_WATCH_MEDIA_TYPE,
): Promise<WatchResponse> {
  signal.throwIfAborted()
  const token = await readDaemonRpcToken()
  signal.throwIfAborted()
  const socketPath = daemonSocketPath()
  const headers = {
    'content-type': 'application/json',
    accept: mediaType,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...daemonLaunchSettingsHeaders(),
  }
  if (socketPath !== null)
    return openDaemonWatchOverSocket(body, socketPath, headers, signal, mediaType)
  const response = await fetch(daemonUrl(), { method: 'POST', headers, body, signal })
  if (
    !response.ok ||
    response.headers.get('content-type')?.split(';')[0] !== mediaType ||
    response.body === null
  ) {
    await response.body?.cancel()
    throw new Error('daemon watch response was refused')
  }
  const reader = response.body.getReader()
  return {
    chunks: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = await awaitAbortable(reader.read(), signal)
          if (next.done) return
          yield next.value
        }
      },
    },
    close: async () => {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    },
  }
}

function openDaemonWatchOverSocket(
  body: string,
  socketPath: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  mediaType = DAEMON_WATCH_MEDIA_TYPE,
): Promise<WatchResponse> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        signal,
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      },
      (response) => {
        if (
          response.statusCode !== 200 ||
          response.headers['content-type']?.split(';')[0] !== mediaType
        ) {
          response.destroy()
          req.destroy()
          reject(new Error('daemon watch response was refused'))
          return
        }
        resolve({
          chunks: response,
          close: async () => {
            response.destroy()
            req.destroy()
          },
        })
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

/** Accumulate one bounded byte line, not decoded chunks or an event queue. */
async function* readBoundedDaemonFrames<T>(
  chunks: AsyncIterable<Uint8Array>,
  decode: (value: unknown) => T,
  terminal: (frame: T) => boolean,
  maxBytes: number,
  maxFrames = Number.MAX_SAFE_INTEGER,
  maxTotalBytes = Number.MAX_SAFE_INTEGER,
): AsyncGenerator<T> {
  let frameCount = 0
  let totalBytes = 0
  let line = Buffer.alloc(0)
  let bytes = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const append = (segment: Uint8Array) => {
    const required = bytes + segment.byteLength
    if (required >= maxBytes) throw new Error('daemon watch frame exceeds byte limit')
    if (required > line.byteLength) {
      const grown = Buffer.allocUnsafe(
        Math.min(maxBytes - 1, Math.max(required, line.byteLength * 2, 8192)),
      )
      line.copy(grown, 0, 0, bytes)
      line = grown
    }
    line.set(segment, bytes)
    bytes = required
  }
  try {
    for await (const chunk of chunks) {
      if (!(chunk instanceof Uint8Array)) throw new Error('invalid daemon watch bytes')
      totalBytes += chunk.byteLength
      if (totalBytes > maxTotalBytes) throw new Error('daemon response exceeds total byte limit')
      let start = 0
      let end = chunk.indexOf(10, start)
      while (end !== -1) {
        append(chunk.subarray(start, end))
        let frame: T
        try {
          frame = decode(JSON.parse(decoder.decode(line.subarray(0, bytes))))
        } catch {
          throw new Error('invalid daemon watch frame')
        }
        bytes = 0
        if (++frameCount > maxFrames) throw new Error('daemon response exceeds frame count limit')
        yield frame
        if (terminal(frame)) return
        start = end + 1
        end = chunk.indexOf(10, start)
      }
      append(chunk.subarray(start))
    }
    throw new Error('daemon watch ended without a terminal frame')
  } finally {
    line = Buffer.alloc(0)
  }
}

export function readDaemonWatchFrames(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<DaemonWatchFrame> {
  return readBoundedDaemonFrames(
    chunks,
    decodeDaemonWatchFrame,
    (frame) => frame.type === 'complete' || frame.type === 'error',
    DAEMON_WATCH_FRAME_BYTES_MAX,
  )
}

export function readOrderSubmissionFrames(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<OrderSubmissionFrame> {
  return readBoundedDaemonFrames(
    chunks,
    decodeOrderSubmissionFrame,
    (frame) => frame.type === 'result',
    DAEMON_ORDER_SUBMISSION_FRAME_BYTES_MAX,
    31,
    2 * DAEMON_ORDER_SUBMISSION_FRAME_BYTES_MAX,
  )
}

/** A connection failure never reconnects this mutating request. */
export async function submitOrderWithProgress(
  command: Extract<DaemonCommand, { method: 'order.submit' }>,
  options: {
    signal?: AbortSignal
    onWaiting?: (frame: Extract<OrderSubmissionFrame, { type: 'quotes-refreshing' }>) => void
  } = {},
): Promise<DaemonResponse> {
  const controller = new AbortController()
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal
  const body = JSON.stringify(command)
  if (Buffer.byteLength(body) > DAEMON_WATCH_REQUEST_BYTES_MAX)
    throw new Error('Order request exceeds byte limit')
  let stream: WatchResponse | undefined
  try {
    // Only a read-only health request may trigger daemon startup/reconnection.
    const ready = await callDaemon({ method: 'health' }, { signal })
    if (!ready.ok) throw new Error(ready.error ?? 'Daemon is not ready for order submission')
    signal.throwIfAborted()
    try {
      stream = await openDaemonWatch(body, signal, DAEMON_ORDER_SUBMISSION_MEDIA_TYPE)
      for await (const frame of readOrderSubmissionFrames(stream.chunks)) {
        if (frame.type === 'result') return frame.response
        options.onWaiting?.(frame)
      }
      throw new Error('Missing order submission result')
    } catch {
      if (signal.aborted) throw signal.reason
      // The daemon may have sent the order; its recovery reads it and never sends it again.
      return {
        ok: false,
        code: ORDER_SUBMISSION_UNCERTAIN_CODE,
        error: ORDER_SUBMISSION_UNCERTAIN_MESSAGE,
      }
    }
  } finally {
    controller.abort()
    await stream?.close()
  }
}

export function daemonAttemptAddress(): string {
  return daemonSocketPath() ?? daemonUrl()
}

function daemonBaseUrl(): string {
  return injectedDaemonBaseUrl() ?? defaultDaemonBaseUrl()
}

function defaultDaemonBaseUrl(): string {
  return 'http://127.0.0.1:42871'
}

function injectedDaemonBaseUrl(): string | undefined {
  const value = (globalThis as Record<symbol, unknown>)[TEST_DAEMON_URL]
  return typeof value === 'string' ? value : undefined
}

async function sendDaemonCommand<T = unknown>(
  command: DaemonCommand,
  signal?: AbortSignal,
): Promise<DaemonResponse<T>> {
  signal?.throwIfAborted()
  const token = await readDaemonRpcToken()
  signal?.throwIfAborted()
  return sendAuthenticatedDaemonCommand(command, token, signal)
}

async function sendAuthenticatedDaemonCommand<T = unknown>(
  command: DaemonCommand,
  token: string | null,
  signal?: AbortSignal,
): Promise<DaemonResponse<T>> {
  const socketPath = daemonSocketPath()
  if (socketPath) {
    return sendDaemonCommandOverSocket(command, socketPath, token, signal)
  }
  const response = await fetch(daemonUrl(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...daemonLaunchSettingsHeaders(),
    },
    body: JSON.stringify(command),
    ...(signal === undefined ? {} : { signal }),
  })
  return (await response.json()) as DaemonResponse<T>
}

function readDaemonRpcToken(): Promise<string | null> {
  if (rpcTokenPromise === undefined) {
    const pending = readLiveRpcToken().catch((error: unknown) => {
      if (rpcTokenPromise === pending) rpcTokenPromise = undefined
      throw error
    })
    rpcTokenPromise = pending
  }
  return rpcTokenPromise
}

function sendDaemonCommandOverSocket<T = unknown>(
  command: DaemonCommand,
  socketPath: string,
  token: string | null,
  signal?: AbortSignal,
): Promise<DaemonResponse<T>> {
  signal?.throwIfAborted()
  const body = JSON.stringify(command)
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: '/rpc',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...daemonLaunchSettingsHeaders(),
        },
        ...(signal === undefined ? {} : { signal }),
      },
      (res) => void readDaemonRpcResponse<T>(res).then(resolve, reject),
    )
    req.on('error', reject)
    req.end(body)
  })
}

export function readDaemonRpcResponse<T = unknown>(
  response: IncomingMessage,
): Promise<DaemonResponse<T>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    response.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    response.on('aborted', () => reject(new Error('daemon RPC response was aborted')))
    response.on('error', reject)
    response.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as DaemonResponse<T>)
      } catch (err) {
        reject(err)
      }
    })
  })
}

function shouldAutoStartDaemon(err: unknown): boolean {
  if (daemonAutoStartPrevented) return false
  if (injectedDaemonBaseUrl() !== undefined) return false
  if (!(err instanceof UpgradeRequired) && !isNetworkFailure(err)) return false
  const socketPath = daemonSocketPath()
  return Boolean(socketPath) || daemonBaseUrl() === defaultDaemonBaseUrl()
}

export function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const directCode = (err as { code?: unknown }).code
  const causeObj = (err as { cause?: unknown }).cause
  const causeCode =
    causeObj && typeof causeObj === 'object' ? (causeObj as { code?: unknown }).code : undefined
  const code = directCode ?? causeCode
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENOENT' ||
    code === 'ETIMEDOUT' ||
    code === 'ENETUNREACH' ||
    code === 'EAI_AGAIN' ||
    code === 'UND_ERR_CONNECT_TIMEOUT'
  ) {
    return true
  }
  return err.name === 'TypeError' && /fetch failed|network/i.test(err.message)
}

function throwDaemonConnectionError(err: unknown, address: string): never {
  if (err instanceof DaemonNotReachableError) throw err
  if (isNetworkFailure(err)) {
    throw new DaemonNotReachableError(address, { cause: err })
  }
  throw err
}

export async function startDaemonProcess(signal?: AbortSignal): Promise<void> {
  // The daemon also refuses an untrusted engine URL. This check can ask the user first.
  await ensureDaemonEngineUrlTrusted(daemonLaunchSettings)
  const dir = cliHomeDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const logPath = daemonLogPath()
  const logFd = openSync(
    logPath,
    constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
    0o600,
  )
  const daemonMain = fileURLToPath(import.meta.resolve('@bitcaster-market/daemon'))
  const child = spawn(process.execPath, daemonRunArguments(daemonMain), {
    detached: true,
    env: process.env,
    stdio: ['ignore', logFd, logFd],
  })
  closeSync(logFd)
  const exit = new AbortController()
  child.once('exit', (code, signal) => {
    if (code === DAEMON_RUN_LOCK_BUSY_EXIT_CODE) return
    const status = signal ? `signal ${signal}` : `code ${code}`
    exit.abort(new Error(`bitcaster-daemon exited with ${status} during startup. See ${logPath}`))
  })
  child.once('error', (error) => exit.abort(error))
  child.unref()
  // Keep a detached child stoppable even if the CLI never observes readiness.
  if (child.pid) await writePid(child.pid)
  await waitForDaemon(signal, exit.signal)
  // Either CLI can have written the losing PID last.
  const owner = await readDaemonPidFile(runLockPath())
  if (owner && (await readDaemonPidFile())?.pid !== owner.pid) await writePid(owner.pid)

  async function writePid(pid: number): Promise<void> {
    const startedAt = await readProcessStartTime(pid)
    const identity = { pid, daemonMain, dataDir: dataDir() }
    if (pid !== child.pid && !(await isBitcasterDaemonProcess(identity))) return
    const pidPath = daemonPidPath()
    const tempPidPath = `${pidPath}.${process.pid}.${pid}.tmp`
    await writeFile(
      tempPidPath,
      `${JSON.stringify({
        ...identity,
        ...(startedAt ? { startedAt } : {}),
      })}\n`,
      { mode: 0o600, flag: 'wx' },
    )
    try {
      await rename(tempPidPath, pidPath)
    } catch (error) {
      await rm(tempPidPath, { force: true })
      throw error
    }
  }
}

export function daemonPidPath(): string {
  return join(cliHomeDir(), 'daemon-autostart.pid')
}

export function daemonLogPath(): string {
  return join(cliHomeDir(), 'daemon.log')
}

/**
 * Wait until the daemon answers with the settings of this CLI. A daemon with
 * other environment or option settings is not ready: it can be an older
 * daemon that still holds the socket. The deadline includes the token read:
 * a read that uses up the deadline ends the wait without a request.
 */
export async function waitForDaemon(caller?: AbortSignal, childExit?: AbortSignal): Promise<void> {
  const deadline = Date.now() + DAEMON_STARTUP_TIMEOUT_MS
  const timeout = new AbortController()
  const signal = AbortSignal.any([caller, childExit, timeout.signal].filter((s) => s !== undefined))
  let lastErr: unknown
  const startupError = () =>
    lastErr instanceof Error
      ? lastErr
      : new Error('timed out waiting for bitcaster-daemon to start')
  // Interrupt an in-flight read or health request even if it never returns.
  const timer = setTimeout(() => timeout.abort(startupError()), DAEMON_STARTUP_TIMEOUT_MS)
  try {
    signal.throwIfAborted()
    const token = await awaitAbortable(readStartupToken(signal, deadline), signal)
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      try {
        const response = await sendAuthenticatedDaemonCommand({ method: 'health' }, token, signal)
        if (response.ok || response.code !== DAEMON_SETTINGS_MISMATCH_CODE) return
        const names = (response.settings ?? []).filter(isNativeSettingKey).map(nativeSettingName)
        lastErr = new Error(
          `a bitcaster-daemon with other environment or option settings answers at ${daemonAttemptAddress()}${names.length === 0 ? '' : `: ${names.join(', ')}`}; stop it, then start it with the settings of this command`,
        )
      } catch (err) {
        signal.throwIfAborted()
        lastErr = err
      }
      await sleepWithSignal(
        Math.min(DAEMON_STARTUP_POLL_MS, Math.max(0, deadline - Date.now())),
        signal,
      )
    }
    throw startupError()
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function readStartupToken(signal: AbortSignal, deadline: number): Promise<string | null> {
  let token: string | null | undefined
  while (token === undefined) {
    try {
      token = await readDaemonRpcToken()
    } catch (error) {
      if (!(error instanceof UpgradeRequired) || Date.now() >= deadline) throw error
      const socket = daemonSocketPath()
      do {
        await sleepWithSignal(DAEMON_STARTUP_POLL_MS, signal)
      } while (socket && !existsSync(socket) && Date.now() < deadline)
    }
  }
  return token
}

export async function isCliSpawnedDaemonRunning(): Promise<boolean> {
  const pidFile = await readDaemonPidFile()
  if (!pidFile) return false
  if (!isProcessAlive(pidFile.pid)) return false
  if (!(await pidStartTimeMatches(pidFile))) return false
  return isBitcasterDaemonProcess(pidFile)
}

export async function stopDaemon(): Promise<{ stopped: boolean; message: string }> {
  const pidFile = await readDaemonPidFile()
  if (!pidFile) {
    return { stopped: false, message: 'daemon is not running' }
  }
  if (!isProcessAlive(pidFile.pid)) {
    await removePidFile()
    return { stopped: false, message: 'daemon is not running' }
  }
  if (!(await pidStartTimeMatches(pidFile))) {
    throw new Error(`PID ${pidFile.pid} no longer belongs to bitcaster-daemon (possible PID reuse)`)
  }
  if (!(await isBitcasterDaemonProcess(pidFile))) {
    return { stopped: false, message: 'daemon is not running' }
  }

  try {
    process.kill(pidFile.pid, 'SIGTERM')
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
    if (code === 'ESRCH') {
      await removePidFile()
      return { stopped: false, message: 'daemon is not running' }
    }
    if (code === 'EPERM') {
      throw new Error(`cannot stop daemon pid ${pidFile.pid}: permission denied`)
    }
    throw err
  }
  await waitForProcessExit(pidFile.pid)
  await removePidFile()
  return { stopped: true, message: 'daemon stopped' }
}

export async function restartDaemon(): Promise<void> {
  const address = daemonAttemptAddress()
  // Refuse an untrusted engine URL while the running daemon still runs.
  await ensureDaemonEngineUrlTrusted(daemonLaunchSettings)
  try {
    await stopDaemon()
    await startDaemonProcess()
  } catch (err) {
    throwDaemonConnectionError(err, address)
  }
}

async function readDaemonPidFile(path = daemonPidPath()): Promise<DaemonPidFile | null> {
  let text: string
  try {
    text = (await readFile(path, 'utf8')).trim()
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT') {
      return null
    }
    throw err
  }
  if (!text) return null
  const numericPid = Number(text)
  if (Number.isSafeInteger(numericPid) && numericPid > 0) {
    return { pid: numericPid }
  }
  try {
    const parsed = JSON.parse(text) as {
      pid?: unknown
      startedAt?: unknown
      daemonMain?: unknown
      dataDir?: unknown
    }
    if (Number.isSafeInteger(parsed.pid) && Number(parsed.pid) > 0) {
      return {
        pid: Number(parsed.pid),
        ...(typeof parsed.startedAt === 'string' ? { startedAt: parsed.startedAt } : {}),
        ...(typeof parsed.daemonMain === 'string' ? { daemonMain: parsed.daemonMain } : {}),
        ...(typeof parsed.dataDir === 'string' ? { dataDir: parsed.dataDir } : {}),
      }
    }
  } catch {
    // Fall through to treating an invalid pid file as not running.
  }
  return null
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'EPERM') {
      return true
    }
    return false
  }
}

async function pidStartTimeMatches(pidFile: DaemonPidFile): Promise<boolean> {
  if (!pidFile.startedAt) return true
  const actualStartedAt = await readProcessStartTime(pidFile.pid)
  return actualStartedAt === pidFile.startedAt
}

async function isBitcasterDaemonProcess(pidFile: DaemonPidFile): Promise<boolean> {
  if (pidFile.dataDir !== dataDir()) return false
  const args = await readProcessArguments(pidFile.pid)
  if (!args) return false
  const daemonMainMatches = pidFile.daemonMain ? args.includes(pidFile.daemonMain) : false
  return (
    (daemonMainMatches || args.some((arg) => arg.includes('@bitcaster-market/daemon'))) &&
    args.includes(`--datadir=${pidFile.dataDir}`) &&
    args.includes('run')
  )
}

async function readProcessArguments(pid: number): Promise<string[] | null> {
  if (process.platform === 'linux') {
    try {
      return (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean)
    } catch {
      return null
    }
  }
  try {
    const result = await execFileAsync('ps', ['-p', String(pid), '-o', 'args='])
    return result.stdout.trim().split(/\s+/).filter(Boolean)
  } catch {
    return null
  }
}

async function readProcessStartTime(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      const statText = await readFile(`/proc/${pid}/stat`, 'utf8')
      const closeParen = statText.lastIndexOf(')')
      if (closeParen === -1) return null
      const fieldsFrom3 = statText
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/)
      return fieldsFrom3[19] ?? null
    } catch {
      return null
    }
  }
  try {
    const result = await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='])
    return result.stdout.trim() || null
  } catch {
    return null
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  const timeoutMs = 5_000
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return
    await sleep(100)
  }
  if (isProcessAlive(pid)) {
    throw new Error(`daemon did not exit within ${timeoutMs}ms after SIGTERM`)
  }
}

async function removePidFile(): Promise<void> {
  await rm(daemonPidPath(), { force: true })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return sleep(ms)
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('daemon wait aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}
