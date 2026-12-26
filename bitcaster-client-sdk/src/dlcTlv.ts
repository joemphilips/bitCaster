import { schnorr } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js'

const utf8 = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const MAX_ANNOUNCEMENT_BYTES = 16_384

export interface VerifiedDlcAnnouncement<Descriptor> {
  readonly eventId: string
  readonly oraclePublicKey: string
  readonly noncePoints: readonly string[]
  readonly announcementIdentity: string
  readonly descriptorHex: string
  readonly descriptor: Descriptor
  /** The announced event maturity in Unix seconds. */
  readonly eventMaturityEpoch: number
}

/** Verify the bytes and the signature of an announcement with one kind of descriptor. */
export function verifyDlcAnnouncement<Descriptor>(
  raw: unknown,
  descriptorType: number,
  readDescriptor: (reader: DlcReader) => Descriptor,
): VerifiedDlcAnnouncement<Descriptor> {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_ANNOUNCEMENT_BYTES * 2 ||
    !/^(?:[0-9a-f]{2})+$/.test(raw)
  )
    throw new Error('CTF announcement encoding is invalid')
  const bytes = hexToBytes(raw)
  const outer = new DlcReader(bytes)
  const body = outer.tlv(55332)
  outer.end()
  const signature = body.take(64)
  const pubkey = body.take(32)
  const eventBytes = body.remaining()
  const event = body.tlv(55330)
  body.end()
  const nonces = Array.from({ length: event.uint(2) }, () => event.take(32))
  // Validate curve points even though the announcement signature does not use the nonces.
  for (const point of [pubkey, ...nonces])
    schnorr.utils.lift_x(BigInt(`0x${bytesToHex(point)}`))
  const eventMaturityEpoch = event.uint(4)
  const descriptorReader = event.tlv(descriptorType)
  const descriptorHex = bytesToHex(descriptorReader.remaining())
  const descriptor = readDescriptor(descriptorReader)
  descriptorReader.end()
  const eventId = event.text(4096)
  if (!eventId) throw new Error('CTF event id is empty')
  event.end()
  if (!schnorr.verify(signature, taggedHash('DLC/oracle/announcement/v0', eventBytes), pubkey))
    throw new Error('CTF announcement signature is invalid')
  return Object.freeze({
    eventId,
    oraclePublicKey: bytesToHex(pubkey),
    noncePoints: Object.freeze(nonces.map((nonce) => bytesToHex(nonce))),
    announcementIdentity: bytesToHex(sha256(bytes)),
    descriptorHex,
    descriptor,
    eventMaturityEpoch,
  })
}

export function taggedHash(tag: string, payload: Uint8Array): Uint8Array {
  const hash = sha256(utf8.encode(tag))
  return sha256(concatBytes(hash, hash, payload))
}

export class DlcReader {
  private offset = 0
  private readonly bytes: Uint8Array
  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }
  take(count: number): Uint8Array {
    if (!Number.isSafeInteger(count) || count < 0 || count > this.bytes.length - this.offset)
      throw new Error('CTF announcement is truncated')
    const result = this.bytes.slice(this.offset, this.offset + count)
    this.offset += count
    return result
  }
  uint(count: number): number {
    let value = 0
    for (const byte of this.take(count)) value = value * 256 + byte
    if (!Number.isSafeInteger(value)) throw new Error('CTF integer is oversized')
    return value
  }
  bigSize(): number {
    const tag = this.uint(1)
    if (tag < 253) return tag
    const value = this.uint(tag === 253 ? 2 : tag === 254 ? 4 : 8)
    if (value < (tag === 253 ? 253 : tag === 254 ? 65536 : 4294967296))
      throw new Error('CTF BigSize is not canonical')
    return value
  }
  tlv(type: number): DlcReader {
    if (this.bigSize() !== type) throw new Error('CTF TLV type is invalid')
    return new DlcReader(this.take(this.bigSize()))
  }
  text(limit: number): string {
    const length = this.bigSize()
    if (length > limit) throw new Error('CTF text is oversized')
    return decoder.decode(this.take(length))
  }
  remaining(): Uint8Array {
    return this.bytes.slice(this.offset)
  }
  end(): void {
    if (this.offset !== this.bytes.length) throw new Error('CTF TLV has trailing bytes')
  }
}
