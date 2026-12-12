import type { Event } from 'nostr-tools/pure'
import type { components } from './generated/api.ts'
import { MAX_NOSTR_PROFILE_NAME_CHARACTERS, sanitizeNostrDisplayText } from './nostrProfilePage.ts'

const path = '/api/v1/nostr-profiles'
type Profile = components['schemas']['NostrProfile']

/** A relay acknowledgement determines save success, even if this optional update fails. */
export async function pushNostrProfile(event: Event, baseUrl = '') {
  try {
    await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    // The service can still read the published event from relays.
  }
}

export function createPublicNostrProfileCache() {
  type Entry = {
    promise: Promise<Profile | null>
    resolve: (profile: Profile | null) => void
    consumers: number
  }
  const entries = new Map<string, Entry>()
  const queue = new Map<string, Entry>()

  async function request(batch: [string, Entry][]) {
    const keys = batch.map(([key]) => key)
    let profiles: Profile[] = []
    try {
      const response = await fetch(`${path}?pubkeys=${keys.join(',')}`, {
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      if (response.status === 200) {
        const body: components['schemas']['NostrProfilesResponse'] = await response.json()
        if (Array.isArray(body.profiles)) profiles = body.profiles
      }
    } catch {
      // Missing profiles and failed reads both leave the key and icon visible.
    }
    batch.forEach(([key, entry], index) => {
      const profile = profiles[index]
      if (profile?.pubkey === key) {
        profile.name = sanitizeNostrDisplayText(profile.name, MAX_NOSTR_PROFILE_NAME_CHARACTERS, {
          singleLine: true,
        })
        entry.resolve(profile)
      } else entry.resolve(null)
    })
    setTimeout(() => keys.forEach((key) => entries.delete(key)), 60_000)
  }

  function flush() {
    const batch = [...queue]
    queue.clear()
    for (let i = 0; i < batch.length; i += 50) void request(batch.slice(i, i + 50))
  }

  const lease = (key: string, entry: Entry, signal?: AbortSignal) => {
    entry.consumers++
    return new Promise<Profile | null>((resolve) => {
      let complete = false
      const finish = (profile: Profile | null) => {
        if (complete) return
        complete = true
        signal?.removeEventListener('abort', abort)
        entry.consumers--
        if (!entry.consumers && queue.delete(key)) entries.delete(key)
        resolve(profile)
      }
      const abort = () => finish(null)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      void entry.promise.then(finish)
    })
  }
  let timer: ReturnType<typeof setTimeout>
  return {
    read(publicKey: string, signal?: AbortSignal): Promise<Profile | null> {
      if (signal?.aborted || !/^[0-9a-f]{64}$/.test(publicKey)) return Promise.resolve(null)
      const cached = entries.get(publicKey)
      if (cached) return lease(publicKey, cached, signal)
      let resolve!: (profile: Profile | null) => void
      const promise = new Promise<Profile | null>((done) => {
        resolve = done
      })
      const entry = { promise, resolve, consumers: 0 }
      entries.set(publicKey, entry)
      if (!queue.size) {
        clearTimeout(timer)
        timer = setTimeout(flush, 25)
      }
      queue.set(publicKey, entry)
      return lease(publicKey, entry, signal)
    },
  }
}
