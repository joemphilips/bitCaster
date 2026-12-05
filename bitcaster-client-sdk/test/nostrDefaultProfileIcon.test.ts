import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { nostrDefaultProfileIconSvg } from '../src/nostrDefaultProfileIcon.ts'

// SHA-256 of the key starts e0e77a507412b120f6ede61f62295b1a7b. Each of the first 15
// bytes modulo 3 fills one drawn cell, row by row. 0x1a mod 17 selects sky; 0x7b mod 16
// moves the second hue 12 steps further, to lime.
test('one public key gives one exact icon', () => {
  assert.equal(
    nostrDefaultProfileIconSvg('a'.repeat(64)),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 7 7">' +
      '<rect x="-1" y="-1" width="7" height="7" fill="#e0f2fe"/>' +
      '<path fill="#0284c7" d="M2 3h1v1h-1zM2 4h1v1h-1z"/>' +
      '<path fill="#3f6212" d="' +
      'M0 0h1v1h-1zM4 0h1v1h-1zM2 0h1v1h-1z' +
      'M0 1h1v1h-1zM4 1h1v1h-1zM1 1h1v1h-1zM3 1h1v1h-1z' +
      'M1 2h1v1h-1zM3 2h1v1h-1z' +
      'M1 3h1v1h-1zM3 3h1v1h-1z' +
      'M0 4h1v1h-1zM4 4h1v1h-1zM1 4h1v1h-1zM3 4h1v1h-1z"/>' +
      '</svg>',
  )
})

test('10,000 public keys give 10,000 different icons', () => {
  const icons = new Set<string>()
  for (let index = 0; index < 10_000; index++) {
    icons.add(nostrDefaultProfileIconSvg(bytesToHex(sha256(utf8ToBytes(`icon key ${index}`)))))
  }
  assert.equal(icons.size, 10_000)
})

test('only a lowercase hex public key gives an icon', () => {
  for (const key of ['A'.repeat(64), 'a'.repeat(63), `npub1${'q'.repeat(58)}`]) {
    assert.throws(() => nostrDefaultProfileIconSvg(key), /lowercase hex/)
  }
})
