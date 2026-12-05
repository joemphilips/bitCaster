import { sha256 } from '@noble/hashes/sha2.js'
import { hexToBytes } from '@noble/hashes/utils.js'

/**
 * Tailwind 100, 600 and 800 shades of each chromatic hue. The icon draws its own
 * light tile, so it shows on the light and the dark theme. The 600 and 800 cells
 * differ from the tile and from each other in lightness, not only in hue.
 */
const HUES = [
  ['#fee2e2', '#dc2626', '#991b1b'],
  ['#ffedd5', '#ea580c', '#9a3412'],
  ['#fef3c7', '#d97706', '#92400e'],
  ['#fef9c3', '#ca8a04', '#854d0e'],
  ['#ecfccb', '#65a30d', '#3f6212'],
  ['#dcfce7', '#16a34a', '#166534'],
  ['#d1fae5', '#059669', '#065f46'],
  ['#ccfbf1', '#0d9488', '#115e59'],
  ['#cffafe', '#0891b2', '#155e75'],
  ['#e0f2fe', '#0284c7', '#075985'],
  ['#dbeafe', '#2563eb', '#1e40af'],
  ['#e0e7ff', '#4f46e5', '#3730a3'],
  ['#ede9fe', '#7c3aed', '#5b21b6'],
  ['#f3e8ff', '#9333ea', '#6b21a8'],
  ['#fae8ff', '#c026d3', '#86198f'],
  ['#fce7f3', '#db2777', '#9d174d'],
  ['#ffe4e6', '#e11d48', '#9f1239'],
] as const

const GRID = 5
const DRAWN_COLUMNS = 3

/**
 * The default icon of a Nostr public key without a profile picture: a 5 x 5 grid
 * that is mirrored left to right. A SHA-256 hash of the key gives each of the 15
 * drawn cells one of three fills (tile, first color, second color), the first hue,
 * and a different second hue. That is about 2^31 icons, so users stay distinct.
 */
export function nostrDefaultProfileIconSvg(publicKeyHex: string): string {
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) {
    throw new Error('A default profile icon needs a lowercase hex Nostr public key.')
  }
  const hash = sha256(hexToBytes(publicKeyHex))
  const cellCount = GRID * DRAWN_COLUMNS
  const first = HUES[hash[cellCount] % HUES.length]
  const second =
    HUES[(hash[cellCount] + 1 + (hash[cellCount + 1] % (HUES.length - 1))) % HUES.length]
  const paths = ['', '']
  for (let cell = 0; cell < cellCount; cell++) {
    const fill = hash[cell] % 3
    if (fill === 0) continue
    const row = Math.floor(cell / DRAWN_COLUMNS)
    const column = cell % DRAWN_COLUMNS
    const mirror = GRID - 1 - column
    paths[fill - 1] += `M${column} ${row}h1v1h-1z`
    if (mirror !== column) paths[fill - 1] += `M${mirror} ${row}h1v1h-1z`
  }
  const path = (color: string, d: string) => (d ? `<path fill="${color}" d="${d}"/>` : '')
  // The tile extends one cell past the grid, so a round crop removes almost none of the grid.
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 7 7">' +
    `<rect x="-1" y="-1" width="7" height="7" fill="${first[0]}"/>` +
    path(first[1], paths[0]) +
    path(second[2], paths[1]) +
    '</svg>'
  )
}
